import { readJson } from '../http/body.js';
import { json, sseStart, write } from '../http/respond.js';
import { RateLimiter } from '../http/limiter.js';
import { isPlainObject, newId } from '../util.js';
import { ApiError, apiError, anthropicErrorBody, describeFailure } from './errors.js';
import {
  MAX_BUFFERED_OUTPUT, authenticateKey, estimateOutputTokens, estimatePromptTokens,
  recordUsage, resolveModel, validateAnthropicBody,
} from './shared.js';

export function registerAnthropicRoutes(router, context) {
  const { config, db, logger, catalog, upstream, gate } = context;
  const bodyGate = context.bodyGate ?? gate;
  const limiter = context.limiter ?? (config.limits.requestsPerMinute > 0
    ? new RateLimiter({ limit: config.limits.requestsPerMinute, windowMs: 60_000 })
    : null);

  router.post('/v1/messages', async ({ req, res }) => {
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
    let aborter = null;
    let streamed = false;
    try {
      auth = authenticateKey(req, db, config, 'anthropic');
      if (limiter !== null) {
        const result = limiter.hit(auth.row.id);
        if (!result.allowed) {
          throw apiError(429, 'rate_limit_exceeded', 'Too many requests for this API key.', {
            type: 'rate_limit_error',
            retryAfter: result.retryAfter,
          });
        }
      }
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
      input = validateAnthropicBody(body);
      model = await resolveModel(catalog, input.model, auth.row);
      const converted = toOpenAIRequest(input);
      promptTokens = estimatePromptTokens(converted.messages, converted.tools);
      release = gate.tryAcquire();
      if (release === null) {
        req.resume();
        throw apiError(503, 'gateway_busy', 'The gateway is at capacity. Try again shortly.', { retryAfter: 2 });
      }
      aborter = abortOnClose(res);
      streamed = input.stream;

      const events = upstream.stream({
        model,
        messages: converted.messages,
        tools: converted.tools,
        toolChoice: converted.toolChoice,
        maxTokens: input.maxTokens,
        temperature: input.temperature,
        topP: input.topP,
        stop: input.stop,
        signal: aborter.signal,
        sessionId: newId('req_'),
        apiKey: auth.user.upstream_key,
      });
      const first = await events.next();
      if (first.done || first.value.type !== 'open') throw new Error('The upstream stream did not open.');
      opened = true;

      if (input.stream) {
        sseStart(res);
        const id = `msg_${newId('')}`;
        const send = (event, payload) => write(res, `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
        await send('message_start', {
          type: 'message_start',
          message: {
            id,
            type: 'message',
            role: 'assistant',
            model: model.id,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        });

        let index = -1;
        let open = null;
        let finishReason = 'stop';
        const openBlock = async (block) => {
          index += 1;
          open = block.type;
          await send('content_block_start', { type: 'content_block_start', index, content_block: block });
        };
        const closeBlock = async () => {
          if (open === null) return;
          await send('content_block_stop', { type: 'content_block_stop', index });
          open = null;
        };

        for await (const event of events) {
          if (event.type === 'text') {
            if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
            outputChars += event.text.length;
            if (open !== 'text') {
              await closeBlock();
              await openBlock({ type: 'text', text: '' });
            }
            await send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: event.text } });
          } else if (event.type === 'reasoning') {
            outputChars += event.text.length;
          } else if (event.type === 'tool-start') {
            if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
            outputChars += (event.arguments ?? '').length;
            await closeBlock();
            await openBlock({ type: 'tool_use', id: event.id, name: event.name, input: {} });
            if (typeof event.arguments === 'string' && event.arguments !== '') {
              await send('content_block_delta', {
                type: 'content_block_delta',
                index,
                delta: { type: 'input_json_delta', partial_json: event.arguments },
              });
            }
          } else if (event.type === 'tool-arguments') {
            outputChars += event.delta.length;
            await send('content_block_delta', {
              type: 'content_block_delta',
              index,
              delta: { type: 'input_json_delta', partial_json: event.delta },
            });
          } else if (event.type === 'usage') {
            usage = event.usage;
          } else if (event.type === 'finish') {
            finishReason = event.reason;
          }
        }
        if (open === null) await openBlock({ type: 'text', text: '' });
        await closeBlock();
        const stopReason = anthropicStopReason(finishReason, finishReason === 'tool_calls');
        await send('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: anthropicUsage(usage),
        });
        await send('message_stop', { type: 'message_stop' });
        if (!res.writableEnded && !res.destroyed) res.end();
        succeeded = true;
        return;
      }

      let text = '';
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
          text = appendOutput(text, event.text);
        } else if (event.type === 'reasoning') {
          outputChars += event.text.length;
        } else if (event.type === 'tool-start') {
          if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
          const call = { id: event.id, name: event.name, args: '' };
          call.args = appendOutput('', event.arguments ?? '');
          calls.push(call);
          byId.set(event.id, call);
        } else if (event.type === 'tool-arguments') {
          const call = byId.get(event.id);
          if (call !== undefined) call.args = appendOutput(call.args, event.delta);
        } else if (event.type === 'usage') {
          usage = event.usage;
        } else if (event.type === 'finish') {
          finishReason = event.reason;
        }
      }
      const content = [];
      if (text !== '') content.push({ type: 'text', text });
      for (const call of calls) {
        content.push({
          type: 'tool_use',
          id: call.id,
          name: call.name,
          input: parseToolInput(call.args),
        });
      }
      if (content.length === 0) content.push({ type: 'text', text: '' });
      json(res, 200, {
        id: `msg_${newId('')}`,
        type: 'message',
        role: 'assistant',
        model: model.id,
        content,
        stop_reason: anthropicStopReason(finishReason, calls.length > 0),
        stop_sequence: null,
        usage: anthropicUsage(usage),
      });
      succeeded = true;
    } catch (error) {
      const failure = anthropicFailure(describeFailure(error));
      errorCode = failure.code;
      status = failure.status;
      if (failure.status === 499) {
        if (!res.destroyed && !res.writableEnded) res.end();
      } else if (res.headersSent) {
        if (!res.destroyed && !res.writableEnded) {
          await write(res, `event: error\ndata: ${JSON.stringify(anthropicErrorBody(failure))}\n\n`);
          res.end();
        }
      } else {
        const headers = { ...(failure.headers ?? {}) };
        if (failure.retryAfter) headers['Retry-After'] = String(failure.retryAfter);
        json(res, failure.status, anthropicErrorBody(failure), Object.keys(headers).length === 0 ? undefined : headers);
      }
      if (!(error instanceof ApiError) && failure.status !== 499) {
        logger.warn(`messages request failed (${failure.code}): ${error?.message ?? error}`);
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
      if (auth !== undefined) {
        recordUsage(db, logger, {
          userId: auth.user.id,
          keyId: auth.row.id,
          keyName: auth.row.name,
          endpoint: 'messages',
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
  });
}

function anthropicFailure(failure) {
  if (failure.status === 503 && (failure.code === 'model_busy' || failure.code === 'gateway_busy')) {
    return { ...failure, status: 529 };
  }
  return failure;
}

export function toOpenAIRequest(input) {
  const messages = [];
  if (input.system !== '') messages.push({ role: 'system', content: input.system });
  for (const message of input.messages) {
    if (!isPlainObject(message) || (message.role !== 'user' && message.role !== 'assistant')) {
      throw apiError(400, 'invalid_request', 'Anthropic messages must have role `user` or `assistant`.', { param: 'messages' });
    }
    if (typeof message.content === 'string') {
      messages.push({ role: message.role, content: message.content });
      continue;
    }
    if (!Array.isArray(message.content)) {
      throw apiError(400, 'invalid_request', 'Message content must be a string or an array of blocks.', { param: 'messages' });
    }
    const text = [];
    const toolCalls = [];
    const toolResults = [];
    for (const block of message.content) {
      if (!isPlainObject(block)) throw apiError(400, 'invalid_request', 'Content blocks must be objects.', { param: 'messages' });
      if (block.type === 'text') {
        if (typeof block.text !== 'string') throw apiError(400, 'invalid_request', 'A text block needs a string `text`.', { param: 'messages' });
        text.push(block.text);
      } else if (block.type === 'tool_use' && message.role === 'assistant') {
        toolCalls.push({
          id: typeof block.id === 'string' ? block.id.slice(0, 200) : '',
          type: 'function',
          function: {
            name: typeof block.name === 'string' ? block.name.slice(0, 64) : '',
            arguments: JSON.stringify(block.input ?? {}),
          },
        });
      } else if (block.type === 'tool_result' && message.role === 'user') {
        toolResults.push({
          role: 'tool',
          tool_call_id: typeof block.tool_use_id === 'string' ? block.tool_use_id : '',
          content: toolResultText(block.content),
        });
      } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        continue;
      } else if (block.type === 'image' || block.type === 'document') {
        throw apiError(400, 'unsupported_content', `Content block \`${block.type}\` is not supported by this gateway.`, { param: 'messages' });
      } else {
        throw apiError(400, 'invalid_request', `Unsupported content block \`${String(block.type)}\`.`, { param: 'messages' });
      }
    }
    if (message.role === 'assistant') {
      const assistant = { role: 'assistant', content: text.join('') === '' && toolCalls.length > 0 ? null : text.join('') };
      if (toolCalls.length > 0) assistant.tool_calls = toolCalls;
      messages.push(assistant);
    } else {
      for (const result of toolResults) messages.push(result);
      if (text.length > 0 || toolResults.length === 0) messages.push({ role: 'user', content: text.join('') });
    }
  }
  const tools = input.tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.input_schema },
  }));
  let toolChoice;
  if (input.toolChoice !== null) {
    if (input.toolChoice.type === 'auto') toolChoice = 'auto';
    else if (input.toolChoice.type === 'any') toolChoice = 'required';
    else if (input.toolChoice.type === 'tool') toolChoice = { type: 'function', function: { name: input.toolChoice.name } };
  }
  return { messages, tools, toolChoice };
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => {
    if (typeof part === 'string') return part;
    if (isPlainObject(part) && part.type === 'text' && typeof part.text === 'string') return part.text;
    if (isPlainObject(part) && part.type === 'image') {
      throw apiError(400, 'unsupported_content', 'Images in tool results are not supported by this gateway.', { param: 'messages' });
    }
    return '';
  }).join('');
}

function parseToolInput(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return {};
  try {
    const value = JSON.parse(raw);
    return isPlainObject(value) ? value : { value };
  } catch {
    return {};
  }
}

function anthropicStopReason(reason, hasTools) {
  if (hasTools) return 'tool_use';
  if (reason === 'length') return 'max_tokens';
  if (reason === 'content_filter') return 'refusal';
  return 'end_turn';
}

function anthropicUsage(usage) {
  return {
    input_tokens: usage?.inputTokens ?? 0,
    output_tokens: usage?.outputTokens ?? 0,
    cache_creation_input_tokens: usage?.cacheWriteTokens ?? 0,
    cache_read_input_tokens: usage?.cacheReadTokens ?? 0,
  };
}

function abortOnClose(res) {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  if (res.destroyed || res.writableEnded) controller.abort();
  else res.once('close', onClose);
  return { signal: controller.signal, cleanup: () => res.off('close', onClose) };
}
