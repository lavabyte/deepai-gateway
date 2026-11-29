export const DEFAULT_ORIGIN = 'https://api.deepai.org';
export const USER_AGENT = 'deepai-gateway/2.0';

export class UpstreamError extends Error {
  constructor(message, code, extra = {}) {
    super(message);
    this.name = 'UpstreamError';
    this.code = code;
    if (Number.isInteger(extra.status)) this.status = extra.status;
    if (Number.isFinite(extra.retryAfterMs) && extra.retryAfterMs > 0) {
      this.retryAfterMs = Math.trunc(extra.retryAfterMs);
    }
  }
}

const CAPACITY = /(?:model is busy|session_busy|server is busy|at capacity|try again in a moment)/i;

export function isCapacityText(message) {
  return typeof message === 'string' && CAPACITY.test(message);
}

export function retryAfterMs(response) {
  const headerValue = response.headers?.get?.('retry-after');
  if (typeof headerValue !== 'string' || headerValue === '') return undefined;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.trunc(seconds * 1000);
  const date = Date.parse(headerValue);
  if (!Number.isFinite(date)) return undefined;
  return Math.max(0, date - Date.now());
}

export async function readTextBounded(response, maxBytes, timeoutMs = 5_000) {
  const reader = response.body?.getReader();
  if (reader === undefined || reader === null) return '';
  const chunks = [];
  let size = 0;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Upstream body read timed out.')), timeoutMs);
  });
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('Upstream body is too large.');
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

async function errorMessage(response) {
  const body = await readTextBounded(response, 8_192).catch(() => '');
  const text = body.slice(0, 4_096);
  try {
    const parsed = JSON.parse(text);
    return String(parsed?.error?.message ?? parsed?.error ?? parsed?.message ?? '').slice(0, 500);
  } catch {
    return text.trim().slice(0, 250);
  }
}

export async function errorFor(response, label, laneVersion) {
  const message = await errorMessage(response);
  const detail = message === '' ? '' : `: ${message}`;
  const status = response.status;
  const after = retryAfterMs(response);
  const extra = { status, retryAfterMs: after };

  if (status === 401 || status === 403) {
    return new UpstreamError(`DeepAI refused the upstream key (HTTP ${status})${detail}`, 'AUTH', extra);
  }
  if (status === 429) {
    return new UpstreamError(`DeepAI rate limited this key (HTTP 429)${detail}`, 'RATE_LIMIT', extra);
  }
  if (status === 503 || (status === 409 && isCapacityText(message))) {
    return new UpstreamError(`DeepAI has no worker for this model right now${detail}`, 'CAPACITY', extra);
  }
  if (status === 409) {
    return new UpstreamError(`DeepAI conflict (HTTP 409)${detail}`, 'RATE_LIMIT', extra);
  }
  if (status === 426) {
    return new UpstreamError(
      `DeepAI retired lane revision ${laneVersion}; the request was refused before the key was read. `
      + 'Set DEEPAI_LANE_VERSION to the revision the current desktop app sends.',
      'LANE_OUTDATED',
      extra,
    );
  }
  return new UpstreamError(`${label} HTTP ${status}${detail}`, 'PROVIDER_ERROR', extra);
}

export function findEventEnd(buffer) {
  const lineBreakIndex = buffer.indexOf('\n\n');
  const windowsBreakIndex = buffer.indexOf('\r\n\r\n');
  if (lineBreakIndex === -1 && windowsBreakIndex === -1) return { index: -1, length: 0 };
  if (windowsBreakIndex === -1 || (lineBreakIndex !== -1 && lineBreakIndex < windowsBreakIndex)) {
    return { index: lineBreakIndex, length: 2 };
  }
  return { index: windowsBreakIndex, length: 4 };
}

const MAX_EVENT_BYTES = 4 * 1024 * 1024;

export async function* readEvents(response, signal, options = {}) {
  const reader = response.body?.getReader?.();
  if (reader === undefined) throw new UpstreamError('DeepAI sent a response with no body.', 'PROVIDER_ERROR');
  const idleMs = Number.isFinite(options.idleMs) ? options.idleMs : 120_000;
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let ended = false;

  const parseBlock = function* parseBlock(eventBlock) {
    const dataLines = [];
    for (const line of eventBlock.split('\n')) {
      if (!line.startsWith('data:')) continue;
      dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (dataLines.length === 0) return;
    const payload = dataLines.join('\n').trim();
    if (payload === '' || payload === '[DONE]') {
      ended = true;
      return;
    }
    try {
      yield JSON.parse(payload);
    } catch {
    }
  };

  try {
    for (;;) {
      const chunk = await readWithIdle(reader, idleMs);
      if (chunk.done) break;
      if (chunk.value.byteLength > MAX_EVENT_BYTES) {
        throw new UpstreamError('DeepAI stream sent an event that is too large.', 'PROVIDER_ERROR');
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      if (buffer.length > MAX_EVENT_BYTES) {
        throw new UpstreamError('DeepAI stream sent an event that is too large.', 'PROVIDER_ERROR');
      }
      for (;;) {
        const { index, length } = findEventEnd(buffer);
        if (index === -1) break;
        const eventBlock = buffer.slice(0, index);
        buffer = buffer.slice(index + length);
        yield* parseBlock(eventBlock);
        if (ended) return;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim() !== '') yield* parseBlock(buffer);
  } catch (error) {
    if (signal?.aborted) throw new UpstreamError('The client closed the request.', 'ABORTED');
    if (error instanceof UpstreamError) throw error;
    throw new UpstreamError(`DeepAI stream failed: ${error?.message ?? error}`, 'TRANSPORT');
  } finally {
    try {
      await reader.cancel();
    } catch {
    }
  }
}

async function readWithIdle(reader, idleMs) {
  let idleTimer;
  const timeoutPromise = new Promise((_, reject) => {
    idleTimer = setTimeout(() => {
      reject(new UpstreamError('DeepAI stopped sending data.', 'IDLE_TIMEOUT'));
    }, idleMs);
    idleTimer.unref?.();
  });
  try {
    return await Promise.race([reader.read(), timeoutPromise]);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    clearTimeout(idleTimer);
  }
}

function tokenCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

export function completionsUsage(raw) {
  if (raw === null || typeof raw !== 'object') return undefined;
  if (!Number.isFinite(raw.prompt_tokens) && !Number.isFinite(raw.completion_tokens)) return undefined;
  const prompt = tokenCount(raw.prompt_tokens);
  const completion = tokenCount(raw.completion_tokens);
  const cacheRead = tokenCount(raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens ?? raw.cached_tokens);
  const cacheWrite = tokenCount(raw.prompt_tokens_details?.cache_write_tokens);
  const reasoning = tokenCount(raw.completion_tokens_details?.reasoning_tokens);
  const input = Math.max(0, prompt - cacheRead - cacheWrite);
  return {
    inputTokens: input,
    outputTokens: completion,
    totalTokens: input + completion + cacheRead + cacheWrite,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: reasoning,
  };
}

export function responsesUsage(raw) {
  if (raw === null || typeof raw !== 'object') return undefined;
  if (!Number.isFinite(raw.input_tokens) && !Number.isFinite(raw.output_tokens)) return undefined;
  const total = tokenCount(raw.input_tokens);
  const output = tokenCount(raw.output_tokens);
  const cacheRead = tokenCount(raw.input_tokens_details?.cached_tokens);
  const cacheWrite = tokenCount(raw.input_tokens_details?.cache_write_tokens);
  const reasoning = tokenCount(raw.output_tokens_details?.reasoning_tokens);
  const input = Math.max(0, total - cacheRead - cacheWrite);
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output + cacheRead + cacheWrite,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: reasoning,
  };
}

export function mapFinishReason(raw) {
  switch (raw) {
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'length':
    case 'max_tokens':
      return 'length';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'stop';
  }
}
