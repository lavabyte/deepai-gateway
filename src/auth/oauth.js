import { createHash, createPublicKey, sign, verify as verifySignature } from 'node:crypto';
import { sha256, safeEqual, randomToken } from '../util.js';
import { stmt } from '../db.js';

const GOOGLE = Object.freeze({
  authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  jwksUrl: 'https://www.googleapis.com/oauth2/v3/certs',
  issuers: ['https://accounts.google.com', 'accounts.google.com'],
  scope: 'openid email profile',
});

const APPLE = Object.freeze({
  authorizeUrl: 'https://appleid.apple.com/auth/authorize',
  tokenUrl: 'https://appleid.apple.com/auth/token',
  jwksUrl: 'https://appleid.apple.com/auth/keys',
  issuers: ['https://appleid.apple.com'],
  scope: 'name email',
});

const PROVIDERS = Object.freeze({ google: GOOGLE, apple: APPLE });
const PROVIDER_NAMES = Object.freeze(['google', 'apple']);
export { PROVIDER_NAMES };

const JWKS_TTL_MS = 60 * 60_000;
const HTTP_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 128 * 1024;
const CLOCK_SKEW_SECONDS = 60;

const jwksCache = new Map();

export function authorizationUrl(provider, config, flow) {
  const spec = PROVIDERS[provider];
  const params = new URLSearchParams({
    client_id: provider === 'google' ? config.auth.google.clientId : config.auth.apple.clientId,
    redirect_uri: flow.redirectUri,
    response_type: 'code',
    scope: spec.scope,
    state: flow.state,
    nonce: flow.nonce,
  });
  if (provider === 'google') {
    params.set('code_challenge', flow.challenge);
    params.set('code_challenge_method', 'S256');
    params.set('prompt', 'select_account');
  } else {
    params.set('response_mode', 'form_post');
  }
  return `${spec.authorizeUrl}?${params.toString()}`;
}

export function redirectUri(config, provider) {
  return `${config.publicUrl}/auth/${provider}/callback`;
}

export async function exchangeCode(provider, config, input) {
  const spec = PROVIDERS[provider];
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const body = new URLSearchParams({
    code: input.code,
    grant_type: 'authorization_code',
    redirect_uri: input.redirectUri,
  });
  if (provider === 'google') {
    body.set('client_id', config.auth.google.clientId);
    body.set('client_secret', config.auth.google.clientSecret);
    body.set('code_verifier', input.verifier ?? '');
  } else {
    body.set('client_id', config.auth.apple.clientId);
    body.set('client_secret', appleClientSecret(config.auth.apple));
  }

  const response = await fetchImpl(spec.tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'User-Agent': 'deepai-gateway/2.0',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    redirect: 'error',
  });
  const text = await responseText(response, MAX_RESPONSE_BYTES, 'OAuth token response');
  let tokens;
  try {
    tokens = JSON.parse(text);
  } catch {
    throw new Error(`OAuth token endpoint returned ${response.status} without JSON.`);
  }
  if (!response.ok || typeof tokens.id_token !== 'string') {
    const reason = typeof tokens.error === 'string' ? tokens.error : `HTTP ${response.status}`;
    throw new Error(`OAuth code exchange failed: ${reason}`);
  }

  const profile = await verifyIdToken(tokens.id_token, {
    jwksUrl: spec.jwksUrl,
    issuers: spec.issuers,
    audience: provider === 'google' ? config.auth.google.clientId : config.auth.apple.clientId,
    nonce: input.nonce,
    allowMissingEmail: provider === 'apple',
    fetchImpl,
  });
  return profile;
}

export async function verifyIdToken(token, options) {
  const compact = String(token);
  if (compact.length > 16 * 1024) throw new Error('ID token is too large.');
  const parts = compact.split('.');
  if (parts.length !== 3) throw new Error('ID token is not a compact JWT.');
  const header = decodeJson(parts[0]);
  const payload = decodeJson(parts[1]);
  if (header.alg !== 'RS256') throw new Error('ID token uses an unsupported algorithm.');
  if (typeof header.kid !== 'string' || header.kid === '') throw new Error('ID token has no key id.');

  const key = await signingKey(options.jwksUrl, header.kid, options.fetchImpl ?? globalThis.fetch);
  const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
  const signature = Buffer.from(parts[2], 'base64url');
  if (!verifySignature('RSA-SHA256', signed, key, signature)) {
    throw new Error('ID token signature does not verify.');
  }

  const now = Math.floor(Date.now() / 1000);
  const expiry = Number(payload.exp);
  const issued = Number(payload.iat);
  if (!Number.isFinite(expiry) || expiry + CLOCK_SKEW_SECONDS < now) throw new Error('ID token has expired.');
  if (!Number.isFinite(issued) || issued > now + CLOCK_SKEW_SECONDS) throw new Error('ID token was issued in the future.');
  if (!options.issuers.includes(payload.iss)) throw new Error('ID token issuer is not trusted.');
  if (!audienceMatches(payload.aud, options.audience)) throw new Error('ID token audience does not match.');
  if (typeof payload.nonce !== 'string' || !safeEqual(payload.nonce, options.nonce)) {
    throw new Error('ID token nonce does not match.');
  }

  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  const emailVerified = payload.email_verified === true || payload.email_verified === 'true';
  if (email === '' && options.allowMissingEmail !== true) throw new Error('ID token carries no e-mail address.');
  if (typeof payload.sub !== 'string' || payload.sub === '') throw new Error('ID token carries no subject.');

  return {
    subject: payload.sub,
    email,
    emailVerified,
    name: typeof payload.name === 'string' && payload.name.trim() !== '' ? payload.name.trim().slice(0, 120) : null,
  };
}

function audienceMatches(audience, expected) {
  if (typeof audience === 'string') return audience === expected;
  if (Array.isArray(audience)) return audience.includes(expected);
  return false;
}

function decodeJson(segment) {
  try {
    const value = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    if (value === null || typeof value !== 'object') throw new Error('not an object');
    return value;
  } catch {
    throw new Error('ID token contains malformed JSON.');
  }
}

async function signingKey(jwksUrl, kid, fetchImpl) {
  const cached = jwksCache.get(jwksUrl);
  const now = Date.now();
  if (cached !== undefined && cached.expiresAt > now && cached.keys.has(kid)) {
    return cached.keys.get(kid);
  }
  const fresh = await fetchJwks(jwksUrl, fetchImpl);
  const found = fresh.keys.get(kid);
  if (found === undefined) throw new Error('ID token was signed with an unknown key.');
  jwksCache.set(jwksUrl, fresh);
  return found;
}

async function responseText(response, maxBytes, label) {
  const reader = response.body?.getReader();
  if (reader === undefined || reader === null) return '';
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`${label} is too large.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

async function fetchJwks(jwksUrl, fetchImpl) {
  const response = await fetchImpl(jwksUrl, {
    headers: { Accept: 'application/json', 'User-Agent': 'deepai-gateway/2.0' },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Could not fetch OAuth keys (HTTP ${response.status}).`);
  const text = await responseText(response, MAX_RESPONSE_BYTES, 'OAuth key set');
  const document = JSON.parse(text);
  const keys = new Map();
  for (const jwk of Array.isArray(document.keys) ? document.keys : []) {
    if (jwk?.kty !== 'RSA' || typeof jwk.kid !== 'string') continue;
    keys.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
  }
  if (keys.size === 0) throw new Error('OAuth key set contains no RSA keys.');
  return { keys, expiresAt: Date.now() + JWKS_TTL_MS };
}

export function appleClientSecret(apple, nowSeconds = Math.floor(Date.now() / 1000)) {
  const header = { alg: 'ES256', kid: apple.keyId, typ: 'JWT' };
  const payload = {
    iss: apple.teamId,
    iat: nowSeconds,
    exp: nowSeconds + 3600,
    aud: 'https://appleid.apple.com',
    sub: apple.clientId,
  };
  const input = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
  const signature = sign('sha256', Buffer.from(input), { key: apple.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${signature.toString('base64url')}`;
}

export function newState() {
  const state = randomToken(32);
  return { state, hash: sha256(state) };
}

export function newFlowSecrets(withPkce) {
  const nonce = randomToken(32);
  if (!withPkce) return { nonce, verifier: null, challenge: null };
  const verifier = randomToken(48);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { nonce, verifier, challenge };
}

export function storeAttempt(db, { stateHash, provider, verifier, nonce }, now = Date.now()) {
  stmt(db, 'DELETE FROM oauth_state WHERE created_at <= ?').run(now - 600_000);
  stmt(db, 'INSERT INTO oauth_state (state_hash, provider, verifier, nonce, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(stateHash, provider, verifier, nonce, now);
}

export function consumeAttempt(db, state, provider, now = Date.now()) {
  if (typeof state !== 'string' || state.length < 20 || state.length > 200) return null;
  const hash = sha256(state);
  const row = stmt(db, 'SELECT provider, verifier, nonce, created_at FROM oauth_state WHERE state_hash = ?').get(hash);
  if (row === undefined) return null;
  stmt(db, 'DELETE FROM oauth_state WHERE state_hash = ?').run(hash);
  if (Number(row.created_at) <= now - 600_000) return null;
  if (row.provider !== provider) return null;
  return { verifier: row.verifier, nonce: row.nonce };
}
