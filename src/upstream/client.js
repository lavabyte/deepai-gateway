import { sleep } from '../util.js';
import { openAIToResponsesInput, openAIToResponsesTools } from '../openai.js';
import {
  DEFAULT_ORIGIN, USER_AGENT, UpstreamError, completionsUsage, errorFor, isCapacityText, mapFinishReason,
  readEvents, readTextBounded, responsesUsage,
} from './wire.js';
import { codeHeaders, noteCheckIn, noteRelay } from './identity.js';

const MAX_TOOL_CALLS = 64;
const MAX_TOOL_ARGUMENT_CHARS = 2_000_000;

function appendArguments(call, piece) {
  if (piece === '') return;
  if (call.args.length + piece.length > MAX_TOOL_ARGUMENT_CHARS) {
    throw new UpstreamError('The upstream returned an oversized tool call.', 'PROVIDER_ERROR');
  }
  call.args += piece;
}

function toolCall(calls, key) {
  let call = calls.get(key);
  if (call === undefined) {
    if (calls.size >= MAX_TOOL_CALLS) {
      throw new UpstreamError('The upstream returned too many tool calls.', 'PROVIDER_ERROR');
    }
    call = { id: '', name: '', args: '', started: false };
    calls.set(key, call);
  }
  return call;
}

function reasoningOf(delta) {
  for (const field of ['reasoning_content', 'reasoning', 'reasoning_text']) {
    const value = delta?.[field];
    if (typeof value === 'string' && value !== '') return value;
  }
  return '';
}

function sessionHeaders(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return {};
  return { session_id: sessionId, 'x-client-request-id': sessionId, 'x-session-affinity': sessionId };
}

export function completionBody(params) {
  const body = {
    model: params.model.id,
    messages: params.messages,
    stream: true,
    stream_options: { include_usage: true },
    store: false,
  };
  if (Array.isArray(params.tools) && params.tools.length > 0) {
    body.tools = params.tools;
    body.tool_choice = params.toolChoice ?? 'auto';
  }
  if (Number.isFinite(params.maxTokens) && params.maxTokens > 0) body.max_completion_tokens = Math.trunc(params.maxTokens);
  if (Number.isFinite(params.temperature)) body.temperature = params.temperature;
  if (Number.isFinite(params.topP)) body.top_p = params.topP;
  if (Array.isArray(params.stop) && params.stop.length > 0) body.stop = params.stop;
  if (typeof params.reasoningEffort === 'string' && params.reasoningEffort !== '') {
    body.reasoning_effort = params.reasoningEffort;
    body.thinking = { type: params.reasoningEffort === 'none' ? 'disabled' : 'enabled' };
  }
  return body;
}

function responsesToolChoice(choice) {
  if (choice === undefined || choice === null) return undefined;
  if (typeof choice === 'string') return choice;
  if (choice.type === 'function') return { type: 'function', name: choice.function.name };
  return undefined;
}

export function responsesBody(params) {
  const body = {
    model: params.model.id,
    input: openAIToResponsesInput(params.messages),
    stream: true,
    store: false,
  };
  if (Number.isFinite(params.maxTokens) && params.maxTokens > 0) body.max_output_tokens = Math.trunc(params.maxTokens);
  if (Number.isFinite(params.temperature)) body.temperature = params.temperature;
  if (Number.isFinite(params.topP)) body.top_p = params.topP;
  const tools = openAIToResponsesTools(params.tools);
  if (tools.length > 0) {
    body.tools = tools;
    body.tool_choice = responsesToolChoice(params.toolChoice) ?? 'auto';
  }
  if (params.reasoningEffort === 'none') {
    body.reasoning = { effort: 'none' };
  } else if (typeof params.reasoningEffort === 'string' && params.reasoningEffort !== '') {
    body.reasoning = { effort: params.reasoningEffort, summary: 'auto' };
    body.include = ['reasoning.encrypted_content'];
  }
  return body;
}

export class KeyPool {
  constructor(keys) {
    const seen = new Set();
    this.entries = [];
    for (const key of Array.isArray(keys) ? keys : []) {
      if (typeof key !== 'string' || key === '' || seen.has(key)) continue;
      seen.add(key);
      this.entries.push({ key, cooldownUntil: 0, inflight: 0, lastUsed: 0 });
    }
  }

  get size() {
    return this.entries.length;
  }

  acquire(exclude = new Set()) {
    const now = Date.now();
    const candidates = this.entries.filter((entry) => entry.cooldownUntil <= now && !exclude.has(entry));
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.inflight - b.inflight || a.lastUsed - b.lastUsed);
    const entry = candidates[0];
    entry.inflight += 1;
    entry.lastUsed = now;
    return {
      entry,
      release: () => {
        entry.inflight = Math.max(0, entry.inflight - 1);
      },
    };
  }

  peek() {
    const now = Date.now();
    const ready = this.entries.find((entry) => entry.cooldownUntil <= now);
    return ready?.key ?? this.entries[0]?.key ?? null;
  }

  cooldown(entry, ms) {
    entry.cooldownUntil = Date.now() + Math.max(1_000, ms);
  }
}

export class UpstreamClient {
  constructor({ config, logger, fetchImpl }) {
    this.config = config;
    this.logger = logger;
    this.fetchImpl = fetchImpl ?? globalThis.fetch;
    this.origin = config.upstream.origin ?? DEFAULT_ORIGIN;
    this.laneVersion = config.upstream.laneVersion;
    this.timeoutMs = config.upstream.timeoutMs;
    this.idleTimeoutMs = config.upstream.idleTimeoutMs;
    this.pool = new KeyPool(config.upstream.keys);
    this.checkInPending = null;
  }

  get configured() {
    return this.pool.size > 0;
  }

  get keys() {
    return this.pool.entries.map((entry) => entry.key);
  }

  async *stream(params) {
    const accountKey = typeof params.apiKey === 'string' && params.apiKey !== '' ? params.apiKey : null;
    const pool = accountKey === null ? this.pool : new KeyPool([accountKey]);
    if (pool.size === 0) {
      throw new UpstreamError('No upstream DeepAI key is configured.', 'NO_KEY');
    }
    const maxAttempts = pool.size + 2;
    const excluded = new Set();
    let lastError = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const handle = pool.acquire(excluded);
      if (handle === null) break;
      const local = new AbortController();
      const signal = params.signal === undefined
        ? local.signal
        : AbortSignal.any([params.signal, local.signal]);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        local.abort();
      }, this.timeoutMs);
      timer.unref?.();

      let response;
      try {
        const body = params.model.api === 'openai-responses' ? responsesBody(params) : completionBody(params);
        response = await this.fetchImpl(this.url(params.model), {
          method: 'POST',
          headers: this.headers(handle.entry.key, params.sessionId),
          body: JSON.stringify(body),
          signal,
          redirect: 'error',
        });
      } catch (error) {
        clearTimeout(timer);
        handle.release();
        if (params.signal?.aborted) throw new UpstreamError('The client closed the request.', 'ABORTED');
        lastError = timedOut
          ? new UpstreamError('DeepAI did not answer in time.', 'TIMEOUT')
          : new UpstreamError(`DeepAI request failed: ${error?.message ?? error}`, 'TRANSPORT');
        excluded.add(handle.entry);
        continue;
      }
      clearTimeout(timer);

      if (!response.ok) {
        const mapped = await errorFor(response, 'DeepAI Code', this.laneVersion);
        handle.release();
        if (mapped.code === 'AUTH') {
          pool.cooldown(handle.entry, 10 * 60_000);
          excluded.add(handle.entry);
          lastError = mapped;
          continue;
        }
        if (mapped.code === 'RATE_LIMIT') {
          pool.cooldown(handle.entry, Math.min(60_000, mapped.retryAfterMs ?? 30_000));
          excluded.add(handle.entry);
          lastError = mapped;
          continue;
        }
        if (mapped.code === 'CAPACITY') {
          lastError = mapped;
          try {
            await sleep(mapped.retryAfterMs ?? 750 * (attempt + 1), params.signal);
          } catch {
            throw new UpstreamError('The client closed the request.', 'ABORTED');
          }
          continue;
        }
        throw mapped;
      }

      noteRelay();
      let complete = false;
      try {
        yield { type: 'open' };
        if (params.model.api === 'openai-responses') {
          yield* this.responsesEvents(response, signal);
        } else {
          yield* this.chatEvents(response, signal);
        }
        complete = true;
      } finally {
        handle.release();
        if (!complete) local.abort();
      }
      return;
    }
    throw lastError ?? new UpstreamError('No upstream DeepAI key is available.', 'NO_KEY');
  }

  url(model) {
    const path = model.api === 'openai-responses' ? '/deepai_code/responses' : '/deepai_code/chat/completions';
    return `${this.origin}${path}`;
  }

  headers(apiKey, sessionId) {
    return {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'user-agent': USER_AGENT,
      ...codeHeaders(this.laneVersion),
      ...sessionHeaders(sessionId),
      'Api-Key': apiKey,
    };
  }

  async *chatEvents(response, signal) {
    const calls = new Map();
    let reason = 'stop';
    let usage;
    let synthetic = 0;

    for await (const event of readEvents(response, signal, { idleMs: this.idleTimeoutMs })) {
      if (event?.error) {
        const message = String(event.error?.message ?? event.error);
        throw new UpstreamError(
          `DeepAI Code error: ${message}`,
          isCapacityText(message) ? 'CAPACITY' : 'PROVIDER_ERROR',
          Number.isInteger(event.error?.status) ? { status: event.error.status } : {},
        );
      }
      if (event?.usage !== null && typeof event?.usage === 'object') {
        usage = completionsUsage(event.usage) ?? usage;
      }
      const choice = Array.isArray(event?.choices) ? event.choices[0] : undefined;
      if (choice === undefined) continue;
      const delta = choice.delta ?? {};
      if (typeof delta.content === 'string' && delta.content !== '') {
        yield { type: 'text', text: delta.content };
      }
      const reasoning = reasoningOf(delta);
      if (reasoning !== '') yield { type: 'reasoning', text: reasoning };

      for (const part of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        const index = Number.isInteger(part?.index) ? part.index : 0;
        const call = toolCall(calls, index);
        if (typeof part?.id === 'string' && part.id !== '') call.id = part.id.slice(0, 200);
        if (typeof part?.function?.name === 'string' && part.function.name !== '') call.name = part.function.name.slice(0, 200);
        const piece = typeof part?.function?.arguments === 'string' ? part.function.arguments : '';
        appendArguments(call, piece);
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

  async *responsesEvents(response, signal) {
    const calls = new Map();
    let usage;
    let status = 'completed';
    let incomplete;
    let synthetic = 0;

    const keyOf = (event) => (typeof event?.item_id === 'string' && event.item_id !== ''
      ? event.item_id
      : String(event?.output_index ?? 0));
    const startCall = (call) => {
      call.started = true;
      return { type: 'tool-start', id: call.id, name: call.name, arguments: call.args };
    };

    for await (const event of readEvents(response, signal, { idleMs: this.idleTimeoutMs })) {
      const type = event?.type;
      if (type === 'error') {
        throw new UpstreamError(`DeepAI Code error: ${String(event?.message ?? event?.error?.message ?? 'unknown')}`, 'PROVIDER_ERROR');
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
        const call = toolCall(calls, key);
        call.id = typeof item.call_id === 'string' && item.call_id !== '' ? item.call_id.slice(0, 200) : call.id;
        call.name = typeof item.name === 'string' && item.name !== '' ? item.name.slice(0, 200) : call.name;
        if (typeof item.arguments === 'string' && item.arguments !== '') {
          if (item.arguments.length > MAX_TOOL_ARGUMENT_CHARS) {
            throw new UpstreamError('The upstream returned an oversized tool call.', 'PROVIDER_ERROR');
          }
          call.args = item.arguments;
        }
        continue;
      }
      if (type === 'response.output_text.delta') {
        if (typeof event.delta === 'string' && event.delta !== '') yield { type: 'text', text: event.delta };
        continue;
      }
      if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
        if (typeof event.delta === 'string' && event.delta !== '') yield { type: 'reasoning', text: event.delta };
        continue;
      }
      if (type === 'response.function_call_arguments.delta') {
        const key = keyOf(event);
        const call = toolCall(calls, key);
        const delta = typeof event.delta === 'string' ? event.delta : '';
        appendArguments(call, delta);
        if (!call.started && call.id !== '') yield startCall(call);
        else if (call.started && delta !== '') yield { type: 'tool-arguments', id: call.id, delta };
        continue;
      }
      if (type === 'response.function_call_arguments.done' || type === 'response.output_item.done') {
        const item = event?.item;
        if (type === 'response.output_item.done' && item?.type !== 'function_call') continue;
        const key = type === 'response.output_item.done' && typeof item.id === 'string' && item.id !== ''
          ? item.id
          : keyOf(event);
        const call = toolCall(calls, key);
        if (item !== undefined) {
          call.id = typeof item.call_id === 'string' && item.call_id !== '' ? item.call_id.slice(0, 200) : call.id;
          call.name = typeof item.name === 'string' && item.name !== '' ? item.name.slice(0, 200) : call.name;
        }
        const full = type === 'response.function_call_arguments.done'
          ? (typeof event.arguments === 'string' ? event.arguments : '')
          : (typeof item?.arguments === 'string' ? item.arguments : '');
        if (full.length > MAX_TOOL_ARGUMENT_CHARS) {
          throw new UpstreamError('The upstream returned an oversized tool call.', 'PROVIDER_ERROR');
        }
        const missing = full.startsWith(call.args) ? full.slice(call.args.length) : '';
        call.args = full;
        if (!call.started && call.id !== '') yield startCall(call);
        else if (call.started && missing !== '') yield { type: 'tool-arguments', id: call.id, delta: missing };
        continue;
      }
      if (type === 'response.completed' || type === 'response.incomplete') {
        const result = event?.response ?? {};
        status = typeof result.status === 'string' ? result.status : type === 'response.incomplete' ? 'incomplete' : 'completed';
        incomplete = result.incomplete_details ?? undefined;
        usage = responsesUsage(result.usage) ?? usage;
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

  async checkIn() {
    if (this.checkInPending !== null) return this.checkInPending;
    this.checkInPending = this.performCheckIn().finally(() => {
      this.checkInPending = null;
    });
    return this.checkInPending;
  }

  async performCheckIn() {
    const apiKey = this.pool.peek();
    if (apiKey === null) return { ok: false, reason: 'no-key', seconds: 0 };
    let response;
    try {
      response = await this.fetchImpl(`${this.origin}/deepai_code/theos`, {
        headers: {
          accept: 'application/json',
          'user-agent': USER_AGENT,
          ...codeHeaders(this.laneVersion),
          'Api-Key': apiKey,
        },
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      });
    } catch {
      return { ok: false, reason: 'unreachable', seconds: 0 };
    }
    const text = await readTextBounded(response, 64 * 1024, 10_000).catch(() => '');
    let body;
    try { body = JSON.parse(text); } catch { body = undefined; }
    noteCheckIn(body);
    const seconds = typeof body?.check_in?.seconds === 'number' && body.check_in.seconds > 0
      ? Math.trunc(body.check_in.seconds)
      : 0;
    if (response.status === 401 || response.status === 403) {
      const code = typeof body?.error?.code === 'string' ? body.error.code : '';
      if (code === 'machine_required') return { ok: false, reason: 'machine-required', seconds };
      if (code === 'social_login_required') return { ok: false, reason: 'social-login-required', seconds };
      return { ok: false, reason: 'rejected', seconds };
    }
    if (response.status === 426) return { ok: false, reason: 'lane-outdated', seconds };
    if (response.status === 429) return { ok: false, reason: 'rate-limited', seconds };
    if (!response.ok) return { ok: false, reason: 'http', seconds };
    return { ok: true, seconds };
  }
}
