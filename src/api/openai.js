import { readJson } from '../http/body.js';
import { json, sseStart, write } from '../http/respond.js';
import { RateLimiter } from '../http/limiter.js';
import { newId } from '../util.js';
import { keyAllowsModel } from '../keys.js';
import { chunk, completion, openAIUsage, openAIFinish } from '../openai.js';
import { publicModel } from '../upstream/catalog.js';
import { ApiError, apiError, describeFailure, openAIErrorBody } from './errors.js';
import {
  MAX_BUFFERED_OUTPUT, authenticateKey, estimateOutputTokens, estimatePromptTokens,
  recordUsage, resolveModel, validateOpenAIBody,
} from './shared.js';

export function registerOpenAIRoutes(router, context) {
  const { config, db, logger, catalog, upstream, gate } = context;
  const bodyGate = context.bodyGate ?? gate;
  const limiter = context.limiter ?? (config.limits.requestsPerMinute > 0
    ? new RateLimiter({ limit: config.limits.requestsPerMinute, windowMs: 60_000 })
    : null);

  const admit = (req, dialect) => {
    const auth = authenticateKey(req, db, config, dialect);
    if (limiter !== null) {
      const result = limiter.hit(auth.row.id);
      if (!result.allowed) {
        throw apiError(429, 'rate_limit_exceeded', 'Too many requests for this API key.', {
          type: 'rate_limit_error',
          retryAfter: result.retryAfter,
        });
      }
    }
    return auth;
  };

  router.get('/v1/models', async ({ req, res }) => {
    try {
      const auth = admit(req, 'openai');
      let models;
      try {
        models = await catalog.ensure();
      } catch {
        throw apiError(503, 'catalog_unavailable', 'The model catalog is unavailable.');
      }
      const visible = models.filter((model) => keyAllowsModel(auth.row, model.id));
      if (wantsAnthropic(req)) {
        const data = visible.map((model) => ({
          type: 'model',
          id: model.id,
          display_name: model.premier === false ? `${model.name} Free` : model.name,
          created_at: new Date(catalog.fetchedAt).toISOString(),
          context_window: model.contextWindow,
        }));
        json(res, 200, {
          data,
          has_more: false,
          first_id: data[0]?.id ?? null,
          last_id: data[data.length - 1]?.id ?? null,
        });
        return;
      }
      json(res, 200, {
        object: 'list',
        data: visible.map((model) => publicModel(model, catalog.fetchedAt)),
      });
    } catch (error) {
      sendError(req, res, logger, error, wantsAnthropic(req) ? 'anthropic' : 'openai');
    }
  });

  router.get('/v1/models/:id', async ({ req, res, params }) => {
    try {
      const auth = admit(req, 'openai');
      let models;
      try {
        models = await catalog.ensure();
      } catch {
        throw apiError(503, 'catalog_unavailable', 'The model catalog is unavailable.');
      }
      const model = models.find((candidate) => candidate.id === params.id);
      if (model === undefined || !keyAllowsModel(auth.row, model.id)) {
        throw apiError(404, 'model_not_found', `The model \`${params.id}\` does not exist.`, { param: 'model' });
      }
      if (wantsAnthropic(req)) {
        json(res, 200, {
          type: 'model',
          id: model.id,
          display_name: model.premier === false ? `${model.name} Free` : model.name,
          created_at: new Date(catalog.fetchedAt).toISOString(),
          context_window: model.contextWindow,
        });
        return;
      }
      json(res, 200, publicModel(model, catalog.fetchedAt));
    } catch (error) {
      sendError(req, res, logger, error, wantsAnthropic(req) ? 'anthropic' : 'openai');
    }
  });

  router.post('/v1/chat/completions', async ({ req, res }) => {
    await chatCompletion({ req, res, config, db, logger, catalog, upstream, gate, bodyGate, admit });
  });
}

function wantsAnthropic(req) {
  const version = req.headers['anthropic-version'];
  return typeof version === 'string' && version.trim() !== '';
}

function sendError(req, res, logger, error, dialect = 'openai') {
  const failure = describeFailure(error);
  if (failure.status === 499) {
    if (!res.destroyed && !res.writableEnded) res.end();
    return;
  }
  if (error instanceof Error && !(error instanceof ApiError)) {
    logger.warn(`API request failed (${failure.code}): ${error.message}`);
  }
  if (res.headersSent) {
    if (!res.destroyed && !res.writableEnded) res.end();
    return;
  }
  const headers = { ...(failure.headers ?? {}) };
  if (failure.retryAfter) headers['Retry-After'] = String(failure.retryAfter);
  const extra = Object.keys(headers).length === 0 ? undefined : headers;
  if (dialect === 'openai') {
    json(res, failure.status, openAIErrorBody(failure), extra);
  } else {
    json(res, failure.status, {
      type: 'error',
      error: {
        type: failure.status === 401 ? 'authentication_error' : failure.status === 429 ? 'rate_limit_error' : 'api_error',
        message: failure.message,
      },
    }, extra);
  }
}

async function chatCompletion({ req, res, config, db, logger, catalog, upstream, gate, bodyGate, admit }) {
  let auth;
  let model;
  let input;
  let bodyRelease = null;
  let release = null;
  const startedAt = Date.now();
  let firstTokenMs = null;
  let usage;
  let promptTokens = null;
  let outputChars = 0;
  let opened = false;
  let succeeded = false;
  let errorCode = null;
  let status = 200;
  let streamed = false;
  let aborter = null;
  try {
    auth = admit(req, 'openai');
    bodyRelease = bodyGate.tryAcquire();
    if (bodyRelease === null) {
      req.resume();
      throw apiError(503, 'gateway_busy', 'The gateway is at capacity. Try again shortly.', { retryAfter: 2 });
    }
    let body;
    try {
      body = await readJson(req, config.bodyLimitBytes);
    } finally {
      bodyRelease();
      bodyRelease = null;
    }
    input = validateOpenAIBody(body);
    model = await resolveModel(catalog, input.model, auth.row);
    promptTokens = estimatePromptTokens(input.messages, input.tools);
    release = gate.tryAcquire();
    if (release === null) {
      req.resume();
      throw apiError(503, 'gateway_busy', 'The gateway is at capacity. Try again shortly.', { retryAfter: 2 });
    }
    aborter = abortOnClose(res);
    streamed = input.stream;

    const events = upstream.stream({
      model,
      messages: input.messages,
      tools: input.tools,
      toolChoice: input.toolChoice,
      maxTokens: input.maxTokens,
      temperature: input.temperature,
      topP: input.topP,
      stop: input.stop,
      reasoningEffort: input.reasoningEffort,
      signal: aborter.signal,
      sessionId: newId('req_'),
      apiKey: auth.user.upstream_key,
    });

    const first = await events.next();
    if (first.done || first.value.type !== 'open') {
      throw new Error('The upstream stream did not open.');
    }
    opened = true;

    if (input.stream) {
      sseStart(res);
      const id = `chatcmpl-${newId('')}`;
      const created = Math.floor(startedAt / 1000);
      const send = (payload) => write(res, `data: ${JSON.stringify(payload)}\n\n`);
      await send(chunk({ id, model: model.id, created, delta: { role: 'assistant' } }));
      const indexes = new Map();
      let nextIndex = 0;
      let finishReason = 'stop';
      for await (const event of events) {
        if (event.type === 'text') {
          if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
          outputChars += event.text.length;
          await send(chunk({ id, model: model.id, created, delta: { content: event.text } }));
        } else if (event.type === 'reasoning') {
          if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
          outputChars += event.text.length;
          await send(chunk({ id, model: model.id, created, delta: { reasoning_content: event.text } }));
        } else if (event.type === 'tool-start') {
          if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
          outputChars += (event.arguments ?? '').length;
          const index = nextIndex;
          nextIndex += 1;
          indexes.set(event.id, index);
          await send(chunk({
            id,
            model: model.id,
            created,
            delta: {
              tool_calls: [{
                index,
                id: event.id,
                type: 'function',
                function: { name: event.name, arguments: event.arguments ?? '' },
              }],
            },
          }));
        } else if (event.type === 'tool-arguments') {
          const index = indexes.get(event.id) ?? 0;
          outputChars += event.delta.length;
          await send(chunk({
            id,
            model: model.id,
            created,
            delta: { tool_calls: [{ index, function: { arguments: event.delta } }] },
          }));
        } else if (event.type === 'usage') {
          usage = event.usage;
        } else if (event.type === 'finish') {
          finishReason = openAIFinish(event.reason);
        }
      }
      await send(chunk({ id, model: model.id, created, delta: {}, finishReason }));
      if (input.includeUsage && usage !== undefined) {
        await send({ id, object: 'chat.completion.chunk', created, model: model.id, choices: [], usage: openAIUsage(usage) });
      }
      await write(res, 'data: [DONE]\n\n');
      if (!res.writableEnded && !res.destroyed) res.end();
      succeeded = true;
      return;
    }

    let content = '';
    let reasoning = '';
    let buffered = 0;
    let finishReason = 'stop';
    const calls = [];
    const byId = new Map();
    const appendOutput = (current, piece) => {
      buffered += piece.length;
      outputChars += piece.length;
      if (buffered > MAX_BUFFERED_OUTPUT) {
        throw apiError(502, 'upstream_response_too_large', 'The upstream response is too large to buffer.');
      }
      return current + piece;
    };
    for await (const event of events) {
      if (event.type === 'text') {
        if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
        content = appendOutput(content, event.text);
      } else if (event.type === 'reasoning') {
        if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
        reasoning = appendOutput(reasoning, event.text);
      } else if (event.type === 'tool-start') {
        if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
        const call = { id: event.id, type: 'function', function: { name: event.name, arguments: '' } };
        call.function.arguments = appendOutput('', event.arguments ?? '');
        calls.push(call);
        byId.set(event.id, call);
      } else if (event.type === 'tool-arguments') {
        const call = byId.get(event.id);
        if (call !== undefined) call.function.arguments = appendOutput(call.function.arguments, event.delta);
      } else if (event.type === 'usage') {
        usage = event.usage;
      } else if (event.type === 'finish') {
        finishReason = openAIFinish(event.reason);
      }
    }
    const message = { role: 'assistant', content: content === '' && calls.length > 0 ? null : content };
    if (reasoning !== '') message.reasoning_content = reasoning;
    if (calls.length > 0) message.tool_calls = calls;
    json(res, 200, completion({
      id: `chatcmpl-${newId('')}`,
      model: model.id,
      created: Math.floor(startedAt / 1000),
      message,
      finishReason,
      usage: usage === undefined ? undefined : openAIUsage(usage),
    }));
    succeeded = true;
  } catch (error) {
    const failure = describeFailure(error);
    errorCode = failure.code;
    status = failure.status;
    if (failure.status === 499) {
      if (!res.destroyed && !res.writableEnded) res.end();
    } else if (res.headersSent) {
      if (!res.destroyed && !res.writableEnded) {
        await write(res, `data: ${JSON.stringify(openAIErrorBody(failure))}\n\n`);
        await write(res, 'data: [DONE]\n\n');
        res.end();
      }
    } else {
      const headers = { ...(failure.headers ?? {}) };
      if (failure.retryAfter) headers['Retry-After'] = String(failure.retryAfter);
      json(res, failure.status, openAIErrorBody(failure), Object.keys(headers).length === 0 ? undefined : headers);
    }
    if (!(error instanceof ApiError) && failure.status !== 499) {
      logger.warn(`chat completion failed (${failure.code}): ${error?.message ?? error}`);
    }
  } finally {
    aborter?.cleanup();
    bodyRelease?.();
    release?.();
    let billable = usage;
    if (billable === undefined && promptTokens !== null && (opened || status === 499)) {
      const outputTokens = estimateOutputTokens(outputChars);
      billable = {
        inputTokens: promptTokens,
        outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: promptTokens + outputTokens,
      };
    }
    if (auth !== undefined) recordUsage(db, logger, {
      userId: auth?.user.id ?? 0,
      keyId: auth?.row.id ?? null,
      keyName: auth?.row.name ?? '',
      endpoint: 'chat.completions',
      model: input?.model ?? '',
      streamed,
      status: succeeded ? 200 : status,
      ok: succeeded,
      errorCode,
      usage: billable,
      durationMs: Date.now() - startedAt,
      firstTokenMs,
    });
  }
}

function abortOnClose(res) {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  if (res.destroyed || res.writableEnded) controller.abort();
  else res.once('close', onClose);
  return {
    signal: controller.signal,
    cleanup: () => res.off('close', onClose),
  };
}
