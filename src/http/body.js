import { HttpError } from './error.js';

const BODY_TIMEOUT_MS = 15_000;

export async function readBody(req, limit) {
  const encoding = String(req.headers['content-encoding'] ?? 'identity').toLowerCase();
  if (encoding !== 'identity') {
    throw new HttpError(415, 'unsupported_encoding', 'Compressed request bodies are not supported.', {
      headers: { Connection: 'close' },
    });
  }
  const declared = Number(req.headers['content-length'] ?? 0);
  if (Number.isFinite(declared) && declared > limit) {
    throw new HttpError(413, 'body_too_large', 'Request body is too large.', {
      headers: { Connection: 'close' },
    });
  }
  const chunks = [];
  let size = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    req.destroy();
  }, BODY_TIMEOUT_MS);
  timer.unref?.();
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) {
        throw new HttpError(413, 'body_too_large', 'Request body is too large.', {
          headers: { Connection: 'close' },
        });
      }
      chunks.push(chunk);
    }
  } catch (error) {
    if (timedOut) {
      throw new HttpError(408, 'request_timeout', 'The request body was not received in time.', {
        headers: { Connection: 'close' },
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (timedOut) {
    throw new HttpError(408, 'request_timeout', 'The request body was not received in time.', {
      headers: { Connection: 'close' },
    });
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function mediaType(req) {
  return String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
}

export async function readJson(req, limit) {
  const type = mediaType(req);
  if (type !== 'application/json' && !type.endsWith('+json')) {
    throw new HttpError(415, 'unsupported_media_type', 'Send an application/json body.');
  }
  const text = await readBody(req, limit);
  if (text.trim() === '') return {};
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body is not valid JSON.');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'invalid_body', 'Request body must be a JSON object.');
  }
  return value;
}

export async function readForm(req, limit) {
  const contentType = mediaType(req);
  if (contentType !== 'application/x-www-form-urlencoded') {
    throw new HttpError(415, 'unsupported_media_type', 'Expected a form body.');
  }
  const formText = await readBody(req, limit);
  const fields = Object.create(null);
  for (const [name, value] of new URLSearchParams(formText)) {
    if (!(name in fields)) fields[name] = value;
  }
  return fields;
}
