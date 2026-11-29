import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export function base64url(buffer) {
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

export function safeEqual(left, right) {
  const leftDigest = createHash('sha256').update(String(left), 'utf8').digest();
  const rightDigest = createHash('sha256').update(String(right), 'utf8').digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function parseCookies(header) {
  const cookies = Object.create(null);
  if (typeof header !== 'string' || header === '') return cookies;
  for (const cookiePart of header.split(';')) {
    const separatorIndex = cookiePart.indexOf('=');
    if (separatorIndex < 0) continue;
    const name = cookiePart.slice(0, separatorIndex).trim();
    if (name === '') continue;
    const value = cookiePart.slice(separatorIndex + 1).trim();
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

export function cookie(name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.trunc(options.maxAge)}`);
  parts.push(`Path=${options.path ?? '/'}`);
  if (options.httpOnly !== false) parts.push('HttpOnly');
  if (options.secure === true) parts.push('Secure');
  parts.push(`SameSite=${options.sameSite ?? 'Lax'}`);
  return parts.join('; ');
}

export function expiredCookie(name, options = {}) {
  return cookie(name, '', { ...options, maxAge: 0 });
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
