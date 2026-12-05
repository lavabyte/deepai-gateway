/**
 * Anthropic-compatible surface: `/v1/messages`.
 *
 * Anthropic clients send a different dialect from OpenAI's: a required `max_tokens`, a
 * `system` field beside `messages`, `tool_use` / `tool_result` content blocks and a
 * `tool_choice` object. This module accepts that dialect, converts it to the body the
 * upstream OpenAI-shaped endpoint takes, and converts the answer back - streaming or not.
 *
 * It is deliberately a translation layer, not a second implementation: the key lookup,
 * catalog, upstream stream and usage accounting are the ones `/v1/chat/completions`
 * already uses.
 *
 * @module deepai-gateway/api/anthropic
 */

import { randomUUID } from 'node:crypto';
import express from 'express';
import { CatalogUnavailable, ensureCatalog, findModel } from '../deepai/catalog.js';
import { streamChatCompletion, streamResponsesCompletion } from '../deepai/client.js';
import { UpstreamError } from '../deepai/wire.js';
import { allowsModel, hashKey, isUsable, overLimit } from '../keys.js';
import { keyFromRequest, reserveCompletion } from '../middleware/auth.js';
import { stopSequences } from '../openai.js';
import { readAccount, touchAccount } from '../store.js';
import { REQUEST_BODY_LIMIT } from '../limits.js';
import { keyUsage, record } from '../usage.js';

const MAX_MESSAGES = 400;
const MAX_TOOLS = 128;
const MAX_TOOL_CALLS = 64;
const MAX_TOKENS = 131_072;
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

class ApiError extends Error {
  constructor(status, type, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.type = type;
  }
}

/** Resolve the caller's gateway key and the DeepAI account that pays for it. */
function authorize(req, statements, db) {
  const presented = keyFromRequest(req);
  if (presented === undefined || !presented.startsWith('sk-')) {
    throw new ApiError(401, 'authentication_error', 'Missing API key. Pass it as "x-api-key" or "Authorization: Bearer sk-...".');
  }
  const row = statements.selectKey.get(hashKey(presented));
  if (row === undefined) throw new ApiError(401, 'authentication_error', 'Unknown API key.');
  if (!isUsable(row)) {
    throw new ApiError(401, 'authentication_error', `This API key is ${row.revoked_at ? 'revoked' : 'expired'}.`);
  }
  const used = keyUsage(db, row.id, row.limit_window);
  if (overLimit(row, used)) {
    throw new ApiError(429, 'rate_limit_error', `This API key reached its ${row.limit_window} limit.`);
  }
  const account = readAccount(db, row.owner_username ?? '');
  if (account === undefined) {
    throw new ApiError(503, 'api_error', 'The DeepAI account that owns this API key is not signed in.');
  }
  statements.touchKey.run(Date.now(), row.id);
  touchAccount(db, row.owner_username ?? '');
  return { row, account };
}

/** The Anthropic-shaped error body. */
function failure(error) {
  if (error instanceof ApiError) return { status: error.status, body: error.type, message: error.message };
  if (error instanceof CatalogUnavailable) {
    return { status: 503, body: 'api_error', message: `${error.message}. The model list cannot be read, so the request cannot be routed.` };
  }
  if (error instanceof UpstreamError) {
    switch (error.code) {
      case 'AUTH': return { status: 502, body: 'api_error', message: 'The gateway could not authenticate with DeepAI.' };
      case 'RATE_LIMIT': return { status: 429, body: 'rate_limit_error', message: 'DeepAI is rate limiting this gateway. Try again shortly.' };
      case 'CAPACITY': return { status: 529, body: 'overloaded_error', message: 'The model is busy right now. Try again in a moment.' };
      case 'TIMEOUT':
      case 'IDLE_TIMEOUT': return { status: 504, body: 'api_error', message: 'DeepAI did not answer in time.' };
      case 'ABORTED': return { status: 499, body: 'api_error', message: 'The client closed the request.' };
      case 'TRANSPORT': return { status: 502, body: 'api_error', message: 'The gateway could not reach DeepAI.' };
      case 'NO_KEY': return { status: 503, body: 'api_error', message: 'This gateway has no DeepAI credentials configured.' };
      default: return { status: 502, body: 'api_error', message: 'DeepAI returned an error.' };
    }
  }
  return { status: 500, body: 'api_error', message: 'The gateway hit an unexpected error.' };
}

function sendFailure(res, error) {
  if (res.headersSent) {
    if (!res.writableEnded && !res.destroyed) {
      const detail = failure(error);
      res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: detail.body, message: detail.message } })}\n\n`);
      res.end();
    }
    return;
  }
  const detail = failure(error);
  res.status(detail.status).json({ type: 'error', error: { type: detail.body, message: detail.message } });
}

function requireString(value, name, max) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    throw new ApiError(400, 'invalid_request_error', `\`${name}\` must be a non-empty string.`);
  }
  return value.trim();
}

function optionalNumber(value, name, min, max) {
  if (value === undefined || value === null) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new ApiError(400, 'invalid_request_error', `\`${name}\` must be a number between ${min} and ${max}.`);
  }
  return parsed;
}

function optionalBoolean(value, name) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new ApiError(400, 'invalid_request_error', `\`${name}\` must be a boolean.`);
  return value;
}

function tokenLimit(value) {
  if (value === undefined || value === null) {
    throw new ApiError(400, 'invalid_request_error', '`max_tokens` is required.');
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_TOKENS) {
    throw new ApiError(400, 'invalid_request_error', `\`max_tokens\` must be an integer between 1 and ${MAX_TOKENS}.`);
  }
  return parsed;
}

function textOfBlocks(value, name) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) throw new ApiError(400, 'invalid_request_error', `\`${name}\` must be a string or an array of text blocks.`);
  const parts = [];
  for (const block of value) {
    if (typeof block === 'string') { parts.push(block); continue; }
    if (block === null || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') {
      if (block !== null && typeof block === 'object' && (block.type === 'image' || block.type === 'document')) {
        throw new ApiError(400, 'unsupported_content', 'Anthropic image and document blocks are not supported on this surface.');
      }
      throw new ApiError(400, 'invalid_request_error', `Every block in \`${name}\` must be text.`);
    }
    parts.push(block.text);
  }
  return parts.join('\n');
}

function normalizeSystem(system) {
  if (system === undefined || system === null) return '';
  return textOfBlocks(system, 'system');
}

function normalizeAnthropicTools(tools) {
  if (tools === undefined || tools === null) return [];
  if (!Array.isArray(tools) || tools.length > MAX_TOOLS) {
    throw new ApiError(400, 'invalid_request_error', `\`tools\` must be an array of at most ${MAX_TOOLS} entries.`);
  }
  return tools.map((tool) => {
    if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string') {
      throw new ApiError(400, 'invalid_request_error', 'Every tool needs a name and an input_schema.');
    }
    const name = requireString(tool.name, 'tools[].name', 64);
    if (!TOOL_NAME.test(name)) throw new ApiError(400, 'invalid_request_error', 'Tool names may contain letters, digits, underscores and hyphens only.');
    const parameters = tool.input_schema !== null && typeof tool.input_schema === 'object' && !Array.isArray(tool.input_schema)
      ? tool.input_schema
      : { type: 'object', properties: {} };
    const definition = { name, parameters };
    if (typeof tool.description === 'string') definition.description = tool.description.slice(0, 4_000);
    return { type: 'function', function: definition };
  });
}

function normalizeToolChoice(value, hasTools) {
  if (value === undefined || value === null) return undefined;
  if (!hasTools) throw new ApiError(400, 'invalid_request_error', '`tool_choice` needs at least one tool.');
  if (typeof value === 'string') {
    if (value === 'auto' || value === 'none' || value === 'required') return value;
    throw new ApiError(400, 'invalid_request_error', 'Unsupported `tool_choice`.');
  }
  if (typeof value !== 'object') throw new ApiError(400, 'invalid_request_error', 'Unsupported `tool_choice`.');
  if (value.type === 'auto') return 'auto';
  if (value.type === 'any') return 'required';
  if (value.type === 'none') return 'none';
  if (value.type === 'tool') {
    const name = requireString(value.name, 'tool_choice.name', 64);
    if (!TOOL_NAME.test(name)) throw new ApiError(400, 'invalid_request_error', 'Invalid tool name in `tool_choice`.');
    return { type: 'function', function: { name } };
  }
  throw new ApiError(400, 'invalid_request_error', 'Unsupported `tool_choice`.');
}

/**
 * Map Anthropic's thinking budget onto the gateway's reasoning levels.
 *
 * Anthropic spells extended thinking as `{ type: "enabled", budget_tokens }`, while the
 * upstream takes a level. The budget is a ceiling, not a promise, so the mapping is coarse:
 * the smallest budgets get `low`, the middle `medium`, and anything above 8k gets `high`.
 * `disabled` is the only spelling that means off. An absent field is left undefined so the
 * upstream keeps its own default instead of the gateway choosing one for it.
 *
 * @param {unknown} value - the request's `thinking` field.
 * @returns {'none'|'low'|'medium'|'high'|undefined}
 */
function effortOfThinking(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  if (value.type === 'disabled') return 'none';
  if (value.type !== 'enabled') return undefined;
  const budget = Number(value.budget_tokens);
  if (!Number.isFinite(budget) || budget <= 0) return 'high';
  if (budget < 2_048) return 'low';
  if (budget <= 8_192) return 'medium';
  return 'high';
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES) {
    throw new ApiError(400, 'invalid_request_error', `\`messages\` must contain between 1 and ${MAX_MESSAGES} entries.`);
  }
  const normalized = [];
  for (const message of messages) {
    if (message === null || typeof message !== 'object') throw new ApiError(400, 'invalid_request_error', 'Every message must be an object.');
    if (message.role !== 'user' && message.role !== 'assistant') {
      throw new ApiError(400, 'invalid_request_error', 'Anthropic messages must have role "user" or "assistant".');
    }
    const content = message.content;
    if (typeof content === 'string') { normalized.push({ role: message.role, content }); continue; }
    if (!Array.isArray(content)) throw new ApiError(400, 'invalid_request_error', 'Message content must be a string or an array of blocks.');
    const text = [];
    const thinking = [];
    const calls = [];
    const results = [];
    for (const block of content) {
      if (block === null || typeof block !== 'object') throw new ApiError(400, 'invalid_request_error', 'Content blocks must be objects.');
      if (block.type === 'text') {
        if (typeof block.text !== 'string') throw new ApiError(400, 'invalid_request_error', 'A text block needs a string `text`.');
        text.push(block.text);
      } else if (block.type === 'thinking') {
        if (message.role !== 'assistant') throw new ApiError(400, 'invalid_request_error', '`thinking` is only allowed in an assistant message.');
        if (typeof block.thinking !== 'string') throw new ApiError(400, 'invalid_request_error', 'A thinking block needs a string `thinking`.');
        if (block.thinking !== '') thinking.push(block.thinking);
      } else if (block.type === 'redacted_thinking') {
        // Opaque by design; there is no text to replay, and the upstream does not need it.
        if (message.role !== 'assistant') throw new ApiError(400, 'invalid_request_error', '`redacted_thinking` is only allowed in an assistant message.');
      } else if (block.type === 'tool_use') {
        if (message.role !== 'assistant') throw new ApiError(400, 'invalid_request_error', '`tool_use` is only allowed in an assistant message.');
        const name = requireString(block.name, 'tool_use.name', 64);
        if (!TOOL_NAME.test(name)) throw new ApiError(400, 'invalid_request_error', 'A tool call has an invalid name.');
        calls.push({
          id: typeof block.id === 'string' && block.id !== '' ? block.id : `call_${randomUUID()}`,
          type: 'function',
          function: { name, arguments: JSON.stringify(block.input !== null && typeof block.input === 'object' ? block.input : {}) },
        });
      } else if (block.type === 'tool_result') {
        if (message.role !== 'user') throw new ApiError(400, 'invalid_request_error', '`tool_result` is only allowed in a user message.');
        const id = requireString(block.tool_use_id, 'tool_result.tool_use_id', 200);
        results.push({ role: 'tool', tool_call_id: id, content: textOfBlocks(block.content, 'tool_result.content') });
      } else if (block.type === 'image' || block.type === 'document') {
        throw new ApiError(400, 'unsupported_content', 'Anthropic image and document blocks are not supported on this surface.');
      } else {
        throw new ApiError(400, 'unsupported_content', `Content type \`${String(block.type)}\` is not supported.`);
      }
    }
    if (message.role === 'assistant') {
      const assistant = { role: 'assistant', content: text.join('') };
      if (thinking.length > 0) assistant.reasoning_content = thinking.join('');
      if (calls.length > 0) assistant.tool_calls = calls.slice(0, MAX_TOOL_CALLS);
      normalized.push(assistant);
    } else if (results.length > 0) {
      normalized.push(...results);
      if (text.length > 0) normalized.push({ role: 'user', content: text.join('') });
    } else {
      normalized.push({ role: 'user', content: text.join('') });
    }
  }
  return normalized;
}

function validateBody(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'invalid_request_error', 'The request body must be a JSON object.');
  }
  const model = requireString(body.model, 'model', 200);
  const maxTokens = tokenLimit(body.max_tokens);
  const messages = normalizeMessages(body.messages);
  const system = normalizeSystem(body.system);
  const tools = normalizeAnthropicTools(body.tools);
  const toolChoice = normalizeToolChoice(body.tool_choice, tools.length > 0);
  const temperature = optionalNumber(body.temperature, 'temperature', 0, 2);
  const topP = optionalNumber(body.top_p, 'top_p', 0, 1);
  const stream = optionalBoolean(body.stream, 'stream') ?? false;
  // Anthropic calls them `stop_sequences`, OpenAI calls them `stop`; the normalization
  // (string or array, at most four, blanks dropped) is the one the OpenAI surface uses.
  const stop = stopSequences(body.stop_sequences);
  const reasoningEffort = effortOfThinking(body.thinking);
  return { model, maxTokens, messages, system, tools, toolChoice, temperature, topP, stream, stop, reasoningEffort };
}

function openAIMessages(input) {
  const messages = input.system === '' ? [] : [{ role: 'system', content: input.system }];
  return [...messages, ...input.messages];
}

function estimatePromptTokens(messages) {
  return Math.max(1, Math.ceil(JSON.stringify(messages).length / 4));
}

function estimateOutputTokens(characters) {
  return Math.max(0, Math.ceil(characters / 4));
}

function anthropicStopReason(finish, hasTools) {
  if (hasTools) return 'tool_use';
  if (finish === 'length') return 'max_tokens';
  if (finish === 'content_filter') return 'refusal';
  return 'end_turn';
}

function anthropicUsage(usage, promptTokens, outputChars) {
  return {
    input_tokens: usage?.inputTokens ?? promptTokens ?? 0,
    output_tokens: usage?.outputTokens ?? estimateOutputTokens(outputChars),
    cache_creation_input_tokens: usage?.cacheWriteTokens ?? 0,
    cache_read_input_tokens: usage?.cacheReadTokens ?? 0,
  };
}

function parseToolInput(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return {};
  try {
    const value = JSON.parse(raw);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : { value };
  } catch {
    return {};
  }
}

async function openStream(create, signal) {
  for (let attempt = 1; ; attempt += 1) {
    const source = create(signal);
    try {
      const first = await source.next();
      if (first.done || first.value.type !== 'open') throw new Error('The upstream stream did not open.');
      return source;
    } catch (error) {
      if (error instanceof UpstreamError && error.code === 'CAPACITY' && attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        continue;
      }
      throw error;
    }
  }
}

function closeOnAbort(res) {
  const controller = new AbortController();
  const onClose = () => { if (!res.writableEnded) controller.abort(); };
  if (res.destroyed || res.writableEnded) controller.abort();
  else res.once('close', onClose);
  return { signal: controller.signal, cleanup: () => res.off('close', onClose) };
}

/** Mount the Anthropic surface on a fresh router. */
export function anthropicRouter(db, options = {}) {
  const router = express.Router();
  const log = options.log ?? ((message) => console.log(`[deepai-gateway] ${message}`));
  // Prepared once per router: the lookup and the touch run on every request, and
  // re-compiling them there is the same cost the OpenAI middleware avoids.
  const statements = {
    selectKey: db.prepare('SELECT * FROM api_keys WHERE key_hash = ?'),
    touchKey: db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?'),
  };
  const jsonBody = express.json({ limit: REQUEST_BODY_LIMIT });

  /*
   * Resolve the key before the body is read. The parser is a separate step after this
   * one, so an anonymous or revoked caller cannot make the gateway buffer a body it has
   * already decided not to serve.
   */
  const requireKey = (req, res, next) => {
    try {
      req.gatewayAuth = authorize(req, statements, db);
    } catch (error) {
      log(`messages authorization failed: ${error?.message ?? error}`);
      return sendFailure(res, error);
    }
    if (reserveCompletion(db, res, req.gatewayAuth.row) === undefined) return;
    return next();
  };

  router.post('/messages', requireKey, jsonBody, async (req, res) => {
    const startedAt = Date.now();
    const auth = req.gatewayAuth;

    let input;
    let model;
    let usage;
    let promptTokens = null;
    let outputChars = 0;
    let status = 200;
    let streamed = false;
    let aborter = null;
    let failureCode = null;
    try {
      input = validateBody(req.body);
      streamed = input.stream;
      let models;
      try {
        models = await ensureCatalog(AbortSignal.timeout(10_000), auth.account.apiKey);
      } catch (error) {
        throw error;
      }
      model = findModel(models, input.model);
      if (model === undefined) {
        throw new ApiError(404, 'not_found_error', `The model \`${input.model}\` does not exist.`);
      }
      if (!allowsModel(auth.row, model.id, model)) {
        throw new ApiError(403, 'permission_error', `This API key may not use \`${model.id}\`.`);
      }
      const messages = openAIMessages(input);
      promptTokens = estimatePromptTokens(messages);
      const usesResponses = model.api === 'openai-responses';
      const params = {
        apiKey: auth.account.apiKey,
        model: model.id,
        messages,
        tools: input.tools,
        toolChoice: input.toolChoice,
        maxTokens: input.maxTokens,
        temperature: input.temperature,
        topP: input.topP,
        stop: input.stop,
        reasoningEffort: input.reasoningEffort,
        // No Anthropic session exists here; a fresh key keeps each call standalone upstream.
        sessionId: `req_${randomUUID()}`,
      };
      aborter = closeOnAbort(res);
      const create = (signal) => (usesResponses ? streamResponsesCompletion({ ...params, signal }) : streamChatCompletion({ ...params, signal }));
      const events = await openStream(create, aborter.signal);

      if (streamed) {
        res.status(200);
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache, no-transform');
        res.setHeader('connection', 'keep-alive');
        res.setHeader('x-accel-buffering', 'no');
        res.flushHeaders?.();
        const id = `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
        /*
         * Writes are serialized, and a full socket is waited on rather than ignored.
         *
         * `res.write` buffers whatever the kernel would not accept, so a caller that stops
         * reading a fast model grows this process's memory by the length of the answer it
         * never reads. The stream waits for `drain` before the next event.
         */
        let tail = Promise.resolve();
        const send = (event, payload) => {
          tail = tail.then(async () => {
            if (res.writableEnded || res.destroyed) return;
            const accepted = res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
            if (accepted) return;
            await new Promise((resolve) => {
              const done = () => {
                res.off('drain', done);
                res.off('close', done);
                resolve();
              };
              res.once('drain', done);
              res.once('close', done);
            });
          });
          return tail;
        };
        await send('message_start', {
          type: 'message_start',
          message: { id, type: 'message', role: 'assistant', model: model.id, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: promptTokens, output_tokens: 0 } },
        });
        let index = -1;
        let open = null;
        let finish = 'stop';
        let sawTool = false;
        const startBlock = (block) => { index += 1; open = block.type; send('content_block_start', { type: 'content_block_start', index, content_block: block }); };
        const closeBlock = () => { if (open === null) return; send('content_block_stop', { type: 'content_block_stop', index }); open = null; };
        for await (const event of events) {
          if (event.type === 'text') {
            outputChars += event.text.length;
            if (open !== 'text') { closeBlock(); startBlock({ type: 'text', text: '' }); }
            send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: event.text } });
          } else if (event.type === 'reasoning') {
            outputChars += event.text.length;
            /*
             * Anthropic puts thinking before text. The upstream emits it in the same order,
             * so a late reasoning delta after text or a tool block is dropped rather than
             * opening a block in a position the client cannot accept.
             */
            if (index < 0) {
              startBlock({ type: 'thinking', thinking: '', signature: '' });
              send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: event.text } });
            } else if (open === 'thinking') {
              send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: event.text } });
            }
          } else if (event.type === 'tool-start') {
            outputChars += (event.arguments ?? '').length;
            sawTool = true;
            closeBlock();
            startBlock({ type: 'tool_use', id: event.id, name: event.name, input: {} });
            if (typeof event.arguments === 'string' && event.arguments !== '') {
              send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: event.arguments } });
            }
          } else if (event.type === 'tool-arguments') {
            outputChars += event.delta.length;
            send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: event.delta } });
          } else if (event.type === 'usage') {
            usage = event.usage;
          } else if (event.type === 'finish') {
            finish = event.reason ?? 'stop';
          }
        }
        closeBlock();
        send('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: anthropicStopReason(finish, sawTool), stop_sequence: null },
          usage: anthropicUsage(usage, promptTokens, outputChars),
        });
        await send('message_stop', { type: 'message_stop' });
        res.end();
        return;
      }

      let text = '';
      let reasoning = '';
      let finish = 'stop';
      const calls = [];
      const byId = new Map();
      for await (const event of events) {
        if (event.type === 'text') {
          outputChars += event.text.length;
          text += event.text;
        } else if (event.type === 'reasoning') {
          outputChars += event.text.length;
          reasoning += event.text;
        } else if (event.type === 'tool-start') {
          const call = { id: event.id, name: event.name, args: event.arguments ?? '' };
          outputChars += call.args.length;
          calls.push(call);
          byId.set(call.id, call);
        } else if (event.type === 'tool-arguments') {
          const call = byId.get(event.id);
          if (call !== undefined) { call.args += event.delta; outputChars += event.delta.length; }
        } else if (event.type === 'usage') {
          usage = event.usage;
        } else if (event.type === 'finish') {
          finish = event.reason ?? 'stop';
        }
      }
      const content = [];
      if (reasoning !== '') content.push({ type: 'thinking', thinking: reasoning, signature: '' });
      if (text !== '') content.push({ type: 'text', text });
      for (const call of calls) content.push({ type: 'tool_use', id: call.id, name: call.name, input: parseToolInput(call.args) });
      if (content.length === 0) content.push({ type: 'text', text: '' });
      res.status(200).json({
        id: `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        type: 'message',
        role: 'assistant',
        model: model.id,
        content,
        stop_reason: anthropicStopReason(finish, calls.length > 0),
        stop_sequence: null,
        usage: anthropicUsage(usage, promptTokens, outputChars),
      });
    } catch (error) {
      status = failure(error).status;
      failureCode = error?.code ?? error?.type ?? 'gateway_error';
      if (!(error instanceof ApiError) && error?.code !== 'ABORTED') {
        log(`messages request failed (${failureCode}): ${error?.message ?? error}`);
      }
      if (!res.headersSent) sendFailure(res, error);
      else if (!res.writableEnded) {
        const detail = failure(error);
        res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: detail.body, message: detail.message } })}\n\n`);
        res.end();
      }
    } finally {
      aborter?.cleanup();
      if (status !== 499) {
        record(db, {
          keyId: auth.row.id,
          keyName: auth.row.name,
          owner: auth.row.owner_username ?? '',
          model: model?.id ?? input?.model ?? '',
          requestedModel: input?.model ?? '',
          endpoint: 'messages',
          status,
          ok: status === 200,
          inputTokens: usage?.inputTokens ?? promptTokens ?? 0,
          outputTokens: usage?.outputTokens ?? estimateOutputTokens(outputChars),
          cacheReadTokens: usage?.cacheReadTokens ?? 0,
          cacheWriteTokens: usage?.cacheWriteTokens ?? 0,
          reasoningTokens: usage?.reasoningTokens ?? 0,
          totalTokens: usage?.totalTokens ?? (promptTokens ?? 0) + estimateOutputTokens(outputChars),
          durationMs: Date.now() - startedAt,
          firstTokenMs: null,
          streamed,
          errorCode: failureCode,
        });
      }
    }
  });

  return router;
}
