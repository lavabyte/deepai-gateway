/**
 * Upstream DeepAI Code client.
 *
 * Two transports, one normalized event stream:
 *
 * - `streamChatCompletion` - `POST /deepai_code/chat/completions`, the OpenAI
 *   dialect the desktop app uses for most models;
 * - `streamResponsesCompletion` - `POST /deepai_code/responses`, used by models
 *   that declare `api: "openai-responses"`.
 *
 * Both yield `{type}` events: `open`, `text`, `reasoning`, `tool-start`,
 * `tool-arguments`, `usage`, `finish`. `open` means the upstream accepted the
 * request - its headers are in, the model has not spoken yet.
 *
 * @module deepai-gateway/deepai/client
 */

import { openAIToResponsesInput, openAIToResponsesTools } from '../openai.js';
import { UPSTREAM_TIMEOUT_MS } from '../limits.js';
import {
  API_ORIGIN,
  UpstreamError,
  completionsUsage,
  errorFor,
  isCapacityText,
  mapFinishReason,
  readEvents,
  requestHeaders,
  responsesUsage,
} from './wire.js';

/**
 * The visible reasoning text of one delta.
 *
 * DeepSeek's OpenAI dialect has two shapes. The plain fields are what a client normally sees;
 * `reasoning_details` is the structured form the official app also stores for replay, as an
 * array of `{ text }` or `{ summary }` parts. Both carry the model's thinking, and a gateway
 * that reads only the plain fields drops the structured one without a word.
 *
 * Plain fields win when both are present: DeepAI sends `reasoning_details` as replay metadata
 * alongside the same text in `reasoning_content`, and concatenating both would duplicate the
 * thinking in the answer. Encrypted details carry no readable text and are skipped.
 *
 * @param {object|undefined} delta - one streamed `choices[].delta`.
 * @returns {string} the text to relay, or an empty string.
 */
function reasoningOf(delta) {
  for (const field of ['reasoning_content', 'reasoning', 'reasoning_text']) {
    const value = delta?.[field];
    if (typeof value === 'string' && value !== '') return value;
  }
  if (!Array.isArray(delta?.reasoning_details)) return '';
  let text = '';
  for (const part of delta.reasoning_details) {
    if (part === null || typeof part !== 'object') continue;
    if (typeof part.text === 'string' && part.text !== '') text += part.text;
    else if (typeof part.summary === 'string' && part.summary !== '') text += part.summary;
  }
  return text;
}

/**
 * The body one chat completion posts to `/deepai_code/chat/completions`, exactly as sent.
 *
 * Exported so the request handler can measure the bytes this request will put on the wire
 * before it sends anything: the response to an oversized body is a normal 200 from whatever
 * part of it DeepAI kept, which cannot be detected afterwards. Building the body once, here,
 * is what keeps the measurement and the transmission from being two different objects.
 *
 * @param {object} params
 * @param {string} params.model
 * @param {Array<object>} params.messages - OpenAI messages.
 * @param {Array<object>} [params.tools]
 * @param {number} [params.maxTokens]
 * @param {number} [params.temperature]
 * @param {number} [params.topP]
 * @param {string[]} [params.stop]
 * @param {string} [params.reasoningEffort]
 * @returns {object} the JSON value to serialize; the body is complete with no further editing.
 */
export function completionBody(params) {
  const body = {
    model: params.model,
    messages: params.messages,
    stream: true,
    stream_options: { include_usage: true },
    store: false,
  };
  if (Array.isArray(params.tools) && params.tools.length > 0) {
    body.tools = params.tools;
    body.tool_choice = 'auto';
  }
  if (Number.isFinite(params.maxTokens) && params.maxTokens > 0) {
    body.max_completion_tokens = Math.trunc(params.maxTokens);
  }
  if (Number.isFinite(params.temperature)) body.temperature = params.temperature;
  if (Number.isFinite(params.topP)) body.top_p = params.topP;
  if (Array.isArray(params.stop) && params.stop.length > 0) body.stop = params.stop;
  /*
   * What DeepAI is sent for a reasoning level, taken from the app itself.
   *
   * DeepAI is an OpenAI-format provider there, with `thinkingLevelMap: { off: "none" }` and
   * `supportsReasoningEffort` true, so the app's OpenAI branch is what applies:
   *
   *   if (options?.reasoningEffort) {
   *     params.reasoning_effort = model.thinkingLevelMap?.[options.reasoningEffort] ?? options.reasoningEffort;
   *   } else if (model.reasoning) {
   *     const offValue = model.thinkingLevelMap?.off;      // "none"
   *     if (typeof offValue === "string") params.reasoning_effort = offValue;
   *   }
   *
   * So "off" is `reasoning_effort: "none"`, and there is no `thinking` object at all. An
   * earlier revision here sent `thinking: { type: "disabled" }` as well; that is the
   * *deepseek* branch of the same file, does not apply to this provider, and was measured
   * not to change DeepAI's answer. The effort field is the whole request.
   */
  if (typeof params.reasoningEffort === 'string' && params.reasoningEffort !== '') {
    body.reasoning_effort = params.reasoningEffort;
  }
  return body;
}

/**
 * One streamed chat completion.
 *
 * @param {object} params - see {@link completionBody}, plus `apiKey`, `sessionId` and `signal`.
 * @yields {{type: string}}
 */
/**
 * The signal one attempt runs under: the caller's, plus a deadline of its own.
 *
 * The deadline covers the request from its headers to its last event, not just the connect,
 * so an upstream that accepts and then stalls is ended too. `AbortSignal.any` keeps the
 * caller's abort authoritative - a browser that closes is still recognised at once - while
 * the timeout fires on its own.
 *
 * @param {AbortSignal|undefined} signal
 * @returns {AbortSignal}
 */
function attemptSignal(signal) {
  const deadline = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
  return signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
}

/** Whether an abort came from our own deadline rather than from the caller. */
function expired(signal) {
  return signal?.aborted === true && signal.reason?.name === 'TimeoutError';
}

export async function* streamChatCompletion(params) {
  const body = completionBody(params);
  const signal = attemptSignal(params.signal);

  /*
   * The outgoing body, when a deployment asks to see it.
   *
   * A field the provider silently ignores and a field this gateway never sends look
   * identical from the answer, and the reasoning effort is exactly such a case. This logs the
   * reasoning-related keys only - not the prompt, not the key - so the question "did we send
   * it" can be answered from the log without exposing a conversation.
   */
  if (process.env.LOG_UPSTREAM_REASONING === '1') {
    console.log('[deepai-gateway] upstream reasoning: '
      + JSON.stringify({ model: body.model, thinking: body.thinking ?? null,
        reasoning_effort: body.reasoning_effort ?? null, reasoning: body.reasoning ?? null }));
  }

  let response;
  try {
    response = await fetch(`${API_ORIGIN}/deepai_code/chat/completions`, {
      method: 'POST',
      headers: requestHeaders({ apiKey: params.apiKey, sessionId: params.sessionId }),
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (expired(signal)) throw new UpstreamError('DeepAI did not answer in time.', 'TIMEOUT');
    if (params.signal?.aborted) throw new UpstreamError('request aborted', 'ABORTED');
    throw new UpstreamError(`DeepAI request failed: ${error?.message ?? error}`, 'TRANSPORT');
  }

  if (!response.ok) throw await errorFor(response, 'DeepAI Code');

  /*
   * The request is accepted: the upstream answered with its headers, which for a streamed
   * completion is well before its first token. Reported so the caller can open its own
   * stream now instead of on a token the model may take seconds to produce.
   */
  yield { type: 'open' };

  const calls = new Map();
  let reason = 'stop';
  let usage;
  let synthetic = 0;

  for await (const chunk of readEvents(response, signal)) {
    if (chunk?.error) {
      /*
       * A refusal can also arrive inside a stream this gateway already accepted, as an
       * `error` object instead of a status. When it is DeepAI saying it is busy, it is the
       * same condition and gets the same treatment - the handler retries it as long as
       * nothing has been forwarded yet.
       */
      const message = String(chunk.error?.message ?? chunk.error);
      throw new UpstreamError(
        `DeepAI Code error: ${message}`,
        isCapacityText(message) ? 'CAPACITY' : 'PROVIDER_ERROR',
        Number.isInteger(chunk.error?.status) ? { status: chunk.error.status } : {},
      );
    }
    if (chunk?.usage !== null && typeof chunk?.usage === 'object') {
      usage = completionsUsage(chunk.usage) ?? usage;
    }

    const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : undefined;
    if (choice === undefined) continue;
    const delta = choice.delta ?? {};

    if (typeof delta.content === 'string' && delta.content !== '') {
      yield { type: 'text', text: delta.content };
    }
    const reasoning = reasoningOf(delta);
    if (reasoning !== '') yield { type: 'reasoning', text: reasoning };

    for (const part of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const index = Number.isInteger(part?.index) ? part.index : 0;
      const call = calls.get(index) ?? { id: '', name: '', args: '', started: false };
      if (typeof part?.id === 'string' && part.id !== '') call.id = part.id;
      if (typeof part?.function?.name === 'string' && part.function.name !== '') {
        call.name = part.function.name;
      }
      const piece = typeof part?.function?.arguments === 'string' ? part.function.arguments : '';
      call.args += piece;
      calls.set(index, call);

      if (!call.started) {
        if (call.id === '') continue;
        call.started = true;
        yield { type: 'tool-start', id: call.id, name: call.name, arguments: call.args };
        continue;
      }
      if (piece !== '') yield { type: 'tool-arguments', id: call.id, delta: piece };
    }

    if (typeof choice.finish_reason === 'string') reason = mapFinishReason(choice.finish_reason);
  }

  for (const [index, call] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
    if (call.started) continue;
    synthetic += 1;
    call.id = call.id === '' ? `deepai_call_${index}_${synthetic}` : call.id;
    yield { type: 'tool-start', id: call.id, name: call.name, arguments: call.args };
  }

  if (usage !== undefined) yield { type: 'usage', usage };
  yield { type: 'finish', reason: calls.size > 0 ? 'tool_calls' : reason };
}

/**
 * The body one Responses call posts to `/deepai_code/responses`, exactly as sent.
 *
 * A separate builder from {@link completionBody} because the two transports reshape the same
 * messages differently - `openAIToResponsesInput` drops what the Responses dialect cannot
 * carry, and flattens tool wrappers - so the two bodies are not the same size and the handler
 * has to measure the one it is about to send. This route has no stop-sequence field.
 *
 * @param {object} params - same shape as {@link completionBody}, where `messages` are
 *   harness-style blocks rather than OpenAI messages.
 * @returns {object} the JSON value to serialize; the body is complete with no further editing.
 */
export function responsesBody(params) {
  const body = {
    model: params.model,
    input: openAIToResponsesInput(params.messages),
    stream: true,
    store: false,
  };
  if (Number.isFinite(params.maxTokens) && params.maxTokens > 0) {
    body.max_output_tokens = Math.trunc(params.maxTokens);
  }
  if (Number.isFinite(params.temperature)) body.temperature = params.temperature;
  if (Number.isFinite(params.topP)) body.top_p = params.topP;
  const tools = openAIToResponsesTools(params.tools);
  if (tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }
  /*
   * `none` stays a level on the Responses wire - it is a switch in that dialect - and the
   * summary is not requested for it, because there is nothing to summarise.
   */
  if (params.reasoningEffort === 'none') {
    body.reasoning = { effort: 'none' };
  } else if (typeof params.reasoningEffort === 'string' && params.reasoningEffort !== '') {
    body.reasoning = { effort: params.reasoningEffort, summary: 'auto' };
    body.include = ['reasoning.encrypted_content'];
  }
  return body;
}

/**
 * One streamed Responses call. This route has no stop-sequence field.
 *
 * @param {object} params - see {@link responsesBody}, plus `apiKey`, `sessionId` and `signal`.
 * @yields {{type: string}}
 */
export async function* streamResponsesCompletion(params) {
  const body = responsesBody(params);
  const signal = attemptSignal(params.signal);

  if (process.env.LOG_UPSTREAM_REASONING === '1') {
    console.log('[deepai-gateway] upstream reasoning: '
      + JSON.stringify({ model: body.model, reasoning: body.reasoning ?? null }));
  }

  let response;
  try {
    response = await fetch(`${API_ORIGIN}/deepai_code/responses`, {
      method: 'POST',
      headers: requestHeaders({ apiKey: params.apiKey, sessionId: params.sessionId }),
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (expired(signal)) throw new UpstreamError('DeepAI did not answer in time.', 'TIMEOUT');
    if (params.signal?.aborted) throw new UpstreamError('request aborted', 'ABORTED');
    throw new UpstreamError(`DeepAI request failed: ${error?.message ?? error}`, 'TRANSPORT');
  }

  if (!response.ok) throw await errorFor(response, 'DeepAI Code');

  // Same as the completions transport: accepted means the stream may open now.
  yield { type: 'open' };

  const calls = new Map();
  let usage;
  let status = 'completed';
  let incomplete;
  let synthetic = 0;

  const keyOf = (event) =>
    typeof event?.item_id === 'string' && event.item_id !== ''
      ? event.item_id
      : String(event?.output_index ?? 0);

  const startCall = (call) => {
    call.started = true;
    return { type: 'tool-start', id: call.id, name: call.name, arguments: call.args };
  };

  for await (const event of readEvents(response, signal)) {
    const type = event?.type;
    if (type === 'error') {
      throw new UpstreamError(
        `DeepAI Code error: ${String(event?.message ?? event?.error?.message ?? 'unknown')}`,
        'PROVIDER_ERROR',
      );
    }
    if (type === 'response.failed') {
      throw new UpstreamError(
        `DeepAI Code error: ${String(event?.response?.error?.message ?? 'request failed')}`,
        'PROVIDER_ERROR',
      );
    }

    if (type === 'response.output_item.added' && event?.item?.type === 'function_call') {
      const item = event.item;
      const key = typeof item.id === 'string' && item.id !== '' ? item.id : keyOf(event);
      const call = calls.get(key) ?? { id: '', name: '', args: '', started: false };
      call.id = typeof item.call_id === 'string' && item.call_id !== '' ? item.call_id : call.id;
      call.name = typeof item.name === 'string' && item.name !== '' ? item.name : call.name;
      if (typeof item.arguments === 'string' && item.arguments !== '') call.args = item.arguments;
      calls.set(key, call);
      continue;
    }

    if (type === 'response.output_text.delta' && typeof event.delta === 'string') {
      if (event.delta !== '') yield { type: 'text', text: event.delta };
      continue;
    }

    if (
      (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') &&
      typeof event.delta === 'string'
    ) {
      if (event.delta !== '') yield { type: 'reasoning', text: event.delta };
      continue;
    }

    if (type === 'response.function_call_arguments.delta') {
      const key = keyOf(event);
      const call = calls.get(key) ?? { id: '', name: '', args: '', started: false };
      const delta = typeof event.delta === 'string' ? event.delta : '';
      call.args += delta;
      calls.set(key, call);
      if (!call.started && call.id !== '') yield startCall(call);
      else if (call.started && delta !== '') yield { type: 'tool-arguments', id: call.id, delta };
      continue;
    }

    if (type === 'response.function_call_arguments.done') {
      const key = keyOf(event);
      const call = calls.get(key) ?? { id: '', name: '', args: '', started: false };
      // `arguments` here is the complete argument string, and the deltas that
      // preceded it are a prefix of it - so only the unseen suffix is forwarded,
      // which is what keeps a client's accumulated JSON valid.
      const full = typeof event.arguments === 'string' ? event.arguments : '';
      const extendsPrefix = full.startsWith(call.args);
      const missing = extendsPrefix ? full.slice(call.args.length) : '';
      call.args = full;
      calls.set(key, call);
      if (!call.started && call.id !== '') yield startCall(call);
      else if (call.started && missing !== '') yield { type: 'tool-arguments', id: call.id, delta: missing };
      continue;
    }

    if (type === 'response.output_item.done' && event?.item?.type === 'function_call') {
      const item = event.item;
      const key = typeof item.id === 'string' && item.id !== '' ? item.id : keyOf(event);
      const call = calls.get(key) ?? { id: '', name: '', args: '', started: false };
      call.id = typeof item.call_id === 'string' && item.call_id !== '' ? item.call_id : call.id;
      call.name = typeof item.name === 'string' && item.name !== '' ? item.name : call.name;
      // Same contract as the `arguments.done` branch above: the item carries the
      // complete argument string, so only its unseen suffix is forwarded. An item
      // that contradicts the deltas replaces them rather than appending garbage.
      const full = typeof item.arguments === 'string' ? item.arguments : '';
      const extendsPrefix = full.startsWith(call.args);
      const missing = extendsPrefix ? full.slice(call.args.length) : '';
      call.args = full;
      calls.set(key, call);
      if (!call.started && call.id !== '') yield startCall(call);
      else if (call.started && missing !== '') yield { type: 'tool-arguments', id: call.id, delta: missing };
      continue;
    }

    if (type === 'response.completed' || type === 'response.incomplete') {
      const result = event?.response ?? {};
      status = typeof result.status === 'string'
        ? result.status
        : type === 'response.incomplete' ? 'incomplete' : 'completed';
      incomplete = result.incomplete_details ?? undefined;
      usage = responsesUsage(result.usage) ?? usage;
      continue;
    }
  }

  for (const [key, call] of calls) {
    if (call.started) continue;
    synthetic += 1;
    call.id = call.id === '' ? `deepai_call_${String(key).replace(/\W/g, '')}_${synthetic}` : call.id;
    yield startCall(call);
  }

  let reason = 'stop';
  if (calls.size > 0) reason = 'tool_calls';
  else if (status === 'incomplete' && incomplete?.reason === 'max_output_tokens') reason = 'length';

  if (usage !== undefined) yield { type: 'usage', usage };
  yield { type: 'finish', reason };
}
