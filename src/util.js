import { createHash, randomBytes } from 'node:crypto';

function base64url(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

export function randomToken(bytes = 32) {
  return base64url(randomBytes(bytes));
}

export function newId(prefix) {
  return `${prefix}${base64url(randomBytes(9))}`;
}

export function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function integerInRange(value, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function clientIp(req, trustProxy) {
  if (trustProxy === true) {
    const forwarded = req.headers['x-forwarded-for'];
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    if (typeof first === 'string' && first !== '') {
      const hops = first.split(',');
      const address = hops[hops.length - 1].trim();
      if (address !== '' && address.length <= 64) return address;
    }
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
