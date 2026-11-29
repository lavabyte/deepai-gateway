import { randomBytes } from 'node:crypto';
import { accountAllowed } from '../config.js';
import { stmt, transaction } from '../db.js';
import { clientIp, sha256 } from '../util.js';
import {
  createSession, destroySession, publicUser, sessionCookieName, sessionFromRequest,
} from './session.js';
import { errorJson, json, redirect } from '../http/respond.js';
import { readJson } from '../http/body.js';
import { requestCookie } from '../http/cookie.js';
import { isCrossOrigin } from '../http/origin.js';
import { RateLimiter } from '../http/limiter.js';
import { codeHeaders, noteCheckIn } from '../upstream/identity.js';
import { readTextBounded } from '../upstream/wire.js';
import { allowanceFromPayload, saveUpstreamAccount } from '../upstream/account.js';

const FLOW_TTL_MS = 5 * 60_000;
const MAX_FLOWS = 64;
const CALLBACK_PORT = 8787;
const CALLBACK_PATH = '/callback';
const MAX_FLOWS_PER_ADDRESS = 8;
const LOGIN_COOKIE = 'dg_login';
const MAX_CALLBACK_LENGTH = 8192;
const RETRYABLE_CONNECT_CODES = new Set([
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

export function registerAuthRoutes(router, context) {
  const { config, db, logger } = context;
  const fetchImpl = context.fetchImpl ?? globalThis.fetch;
  const onSignIn = context.onSignIn ?? (() => {});
  const flows = new Map();
  const limiter = new RateLimiter({
    limit: config.auth.loginAttempts,
    windowMs: config.auth.loginWindowMs,
  });

  const startFlow = (req) => {
    const now = Date.now();
    for (const [state, flow] of flows) {
      if (flow.expiresAt <= now) flows.delete(state);
    }
    const address = clientIp(req, config.trustProxy);
    const existingState = requestCookie(req, loginCookieName(config));
    if (existingState !== undefined) {
      const existingFlow = flows.get(existingState);
      if (existingFlow !== undefined && existingFlow.expiresAt > now && existingFlow.address === address) {
        return {
          url: existingFlow.url,
          callbackUrl: existingFlow.callbackUrl,
          expiresAt: existingFlow.expiresAt,
          state: existingState,
        };
      }
    }
    const addressStates = [];
    for (const [state, flow] of flows) {
      if (flow.address === address) addressStates.push(state);
    }
    if (addressStates.length >= MAX_FLOWS_PER_ADDRESS) flows.delete(addressStates[0]);
    if (flows.size >= MAX_FLOWS) {
      const oldestState = flows.keys().next().value;
      if (oldestState !== undefined) flows.delete(oldestState);
    }
    const port = advertisedCallbackPort(Number(req.socket?.localPort) || config.port);
    const state = randomBytes(32).toString('hex');
    const expiresAt = now + FLOW_TTL_MS;
    const url = new URL('/deepai_code/desktop_auth/', config.upstream.origin);
    url.searchParams.set('state', state);
    url.searchParams.set('port', String(port));
    const callbackUrl = loopbackCallbackUrl(port);
    flows.set(state, {
      expiresAt,
      address,
      url: url.toString(),
      callbackUrl,
    });
    return {
      url: url.toString(),
      callbackUrl,
      expiresAt,
      state,
    };
  };

  const consumeFlow = (state) => {
    if (typeof state !== 'string' || state.length < 32 || state.length > 128) return null;
    const flow = flows.get(state);
    if (flow === undefined) return null;
    flows.delete(state);
    return flow.expiresAt > Date.now() ? flow : null;
  };

  const allowAttempt = (req, res, asJson) => {
    const result = limiter.hit(clientIp(req, config.trustProxy));
    if (result.allowed) return true;
    res.setHeader('Retry-After', String(result.retryAfter));
    if (asJson) {
      errorJson(res, 429, 'rate_limited', 'Too many sign-in attempts. Try again later.');
    } else {
      redirect(res, '/?auth_error=rate_limited');
    }
    return false;
  };

  const redeem = async (rawInput, loginState, address) => {
    const parsed = parseCallbackInput(rawInput);
    if (parsed === null) return { ok: false, code: 'invalid_callback', status: 400 };
    if (loginState !== undefined && loginState !== parsed.state) {
      return { ok: false, code: 'expired', status: 400 };
    }
    const pending = flows.get(parsed.state);
    if (pending === undefined || pending.expiresAt <= Date.now()) {
      return { ok: false, code: 'expired', status: 400 };
    }
    if (loginState !== undefined && pending.address !== address) {
      return { ok: false, code: 'expired', status: 400 };
    }
    if (consumeFlow(parsed.state) === null) return { ok: false, code: 'expired', status: 400 };
    let exchange;
    try {
      exchange = await exchangeCode(fetchImpl, config.upstream.origin, parsed.code);
    } catch (error) {
      logger.warn(`DeepAI sign-in exchange failed: ${error.message}`);
      return { ok: false, code: 'exchange_failed', status: 502 };
    }
    const username = cleanUsername(exchange.username) || usernameForKey(exchange.apiKey);
    if (!accountAllowed(config, username)) {
      logger.warn('DeepAI sign-in rejected by the account allowlist');
      return { ok: false, code: 'not_allowed', status: 403 };
    }
    const socialStatus = await socialLoginStatus(fetchImpl, config, exchange.apiKey);
    if (socialStatus.status === 'required') {
      logger.warn('DeepAI sign-in requires a social account');
      return { ok: false, code: 'social_login_required', status: 403 };
    }
    if (socialStatus.status === 'unavailable') {
      logger.warn('DeepAI sign-in could not read the account allowance; signing in anyway');
    }
    const user = upsertUser(db, username, {
      apiKey: exchange.apiKey,
      isPro: exchange.isPro,
      allowance: socialStatus.allowance,
      issue: socialStatus.status === 'unavailable' ? 'unreachable' : null,
    });
    const session = createSession(db, user.id, config.auth.sessionTtlMs);
    onSignIn({ user, apiKey: exchange.apiKey });
    return { ok: true, user, session };
  };

  const start = async ({ req, res, url }) => {
    const asJson = wantsJson(req, url);
    if (!allowAttempt(req, res, asJson)) return;
    const flow = startFlow(req);
    res.setHeader('Set-Cookie', loginCookieValue(config, flow.state));
    if (asJson) {
      json(res, 200, {
        ok: true,
        url: flow.url,
        callbackUrl: flow.callbackUrl,
        expiresAt: flow.expiresAt,
      });
      return;
    }
    redirect(res, flow.url, 302);
  };

  const callback = async ({ req, res, url }) => {
    if (!allowAttempt(req, res, false)) return;
    const loginCookie = loginCookieName(config);
    const result = await redeem(
      `?${url.searchParams.toString()}`,
      requestCookie(req, loginCookie) ?? '',
      clientIp(req, config.trustProxy),
    );
    if (!result.ok) {
      res.setHeader('Set-Cookie', clearCookieValue(config, loginCookie));
      redirect(res, `/?auth_error=${result.code}`);
      return;
    }
    res.setHeader('Set-Cookie', [
      sessionCookieValue(config, result.session.token, config.auth.sessionTtlMs),
      clearCookieValue(config, loginCookie),
    ]);
    logger.info('signed in with DeepAI');
    redirect(res, '/?signed_in=1');
  };

  const complete = async ({ req, res }) => {
    if (isCrossOrigin(req, config)) {
      errorJson(res, 403, 'cross_origin', 'Cross-origin requests are not accepted.');
      return;
    }
    if (!allowAttempt(req, res, true)) return;
    const loginCookie = loginCookieName(config);
    const body = await readJson(req, 16 * 1024);
    const result = await redeem(typeof body.url === 'string' ? body.url : '');
    if (!result.ok) {
      res.setHeader('Set-Cookie', clearCookieValue(config, loginCookie));
      errorJson(res, result.status, result.code, signInMessage(result.code));
      return;
    }
    res.setHeader('Set-Cookie', [
      sessionCookieValue(config, result.session.token, config.auth.sessionTtlMs),
      clearCookieValue(config, loginCookie),
    ]);
    logger.info('signed in with a pasted DeepAI callback');
    json(res, 200, { ok: true, user: publicUser(result.user) });
  };

  router.get('/login', start);
  router.get('/callback', callback);
  router.post('/api/login/complete', complete);

  router.get('/api/session', async ({ req, res }) => {
    let session = sessionFromRequest(db, req, Date.now(), sessionCookieName(config.cookieSecure));
    if (session !== null && !accountAllowed(config, session.user.email)) {
      destroySession(db, session.token);
      res.setHeader('Set-Cookie', clearSessionCookieValue(config));
      session = null;
    }
    json(res, 200, {
      signedIn: session !== null,
      user: session === null ? null : session.user,
      expiresAt: session?.expiresAt ?? null,
      callbackUrl: loopbackCallbackUrl(advertisedCallbackPort(Number(req.socket?.localPort) || config.port)),
      allowlist: config.auth.allowedAccounts.size > 0 || config.auth.allowedDomains.size > 0,
      upstreamConfigured: config.upstream.keys.length > 0 || session?.user.hasUpstreamKey === true,
      baseUrl: config.publicUrl,
      version: config.version,
    });
  });

  router.post('/auth/logout', async ({ req, res }) => {
    if (isCrossOrigin(req, config)) {
      errorJson(res, 403, 'cross_origin', 'Cross-origin requests are not accepted.');
      return;
    }
    const session = sessionFromRequest(db, req, Date.now(), sessionCookieName(config.cookieSecure));
    if (session !== null) destroySession(db, session.token);
    res.setHeader('Set-Cookie', clearSessionCookieValue(config));
    json(res, 200, { ok: true });
  });
}

export function parseCallbackInput(rawInput) {
  if (typeof rawInput !== 'string') return null;
  const text = rawInput.trim().replace(/^[<'"]+|[>'"]+$/g, '').trim();
  if (text === '' || text.length > MAX_CALLBACK_LENGTH) return null;
  if (!/[?&](code|state)=/.test(text)) return null;
  let params;
  try {
    params = new URL(text, 'http://127.0.0.1').searchParams;
  } catch {
    return null;
  }
  const code = params.get('code');
  const state = params.get('state');
  if (typeof code !== 'string' || code === '' || code.length > 4096) return null;
  if (typeof state !== 'string' || state === '') return null;
  return { code, state };
}

export function advertisedCallbackPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : CALLBACK_PORT;
}

export function loopbackCallbackUrl(port) {
  return `http://127.0.0.1:${advertisedCallbackPort(port)}${CALLBACK_PATH}`;
}

async function exchangeCode(fetchImpl, origin, code) {
  const deadline = AbortSignal.timeout(20_000);
  const send = () => fetchImpl(`${origin}/deepai_code/desktop_auth/exchange/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
    redirect: 'error',
    signal: deadline,
  });
  let response;
  try {
    response = await send();
  } catch (error) {
    if (deadline.aborted || !failedBeforeSending(error?.cause)) throw error;
    response = await send();
  }
  if (!response.ok) {
    const failure = new Error(`DeepAI sign-in exchange answered HTTP ${response.status}`);
    failure.status = response.status;
    throw failure;
  }
  const text = await readTextBounded(response, 64 * 1024);
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  if (payload === null || typeof payload !== 'object'
    || typeof payload.api_key !== 'string' || payload.api_key.length > 4096
    || payload.api_key === '' || /[\r\n]/.test(payload.api_key)) {
    throw new Error('DeepAI sign-in returned an invalid account');
  }
  return {
    apiKey: payload.api_key,
    username: typeof payload.username === 'string' ? payload.username : '',
    isPro: payload.is_pro === true,
  };
}

function failedBeforeSending(cause) {
  if (cause instanceof AggregateError) {
    return cause.errors.length > 0 && cause.errors.every(failedBeforeSending);
  }
  if (cause === null || typeof cause !== 'object' || !('code' in cause)) return false;
  if (cause.code === 'ETIMEDOUT') return cause.syscall === 'connect';
  return RETRYABLE_CONNECT_CODES.has(String(cause.code));
}

async function socialLoginStatus(fetchImpl, config, apiKey) {
  try {
    const response = await fetchImpl(`${config.upstream.origin}/deepai_code/theos`, {
      headers: codeHeaders(config.upstream.laneVersion, { 'Api-Key': apiKey }),
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
    const text = await readTextBounded(response, 64 * 1024).catch(() => '');
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      return { status: 'unavailable', allowance: null };
    }
    noteCheckIn(payload);
    if (payload.error !== undefined && payload.error !== null) {
      return payload.error.code === 'social_login_required'
        ? { status: 'required', allowance: null }
        : { status: 'unavailable', allowance: null };
    }
    return response.ok
      ? { status: 'allowed', allowance: allowanceFromPayload(payload) }
      : { status: 'unavailable', allowance: null };
  } catch {
    return { status: 'unavailable', allowance: null };
  }
}

function cleanUsername(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 320);
}

function usernameForKey(apiKey) {
  return `key-${sha256(apiKey).slice(0, 16)}`;
}

function upsertUser(db, username, account) {
  const now = Date.now();
  const user = transaction(db, () => {
    const existing = stmt(db, 'SELECT * FROM users WHERE provider = ? AND subject = ?').get('deepai', username);
    if (existing !== undefined) {
      stmt(db, 'UPDATE users SET email = ?, last_seen_at = ? WHERE id = ?')
        .run(username, now, existing.id);
      return { ...existing, email: username, last_seen_at: now };
    }
    const result = stmt(db, `INSERT INTO users
      (provider, subject, email, created_at, last_seen_at)
      VALUES ('deepai', ?, ?, ?, ?)`).run(username, username, now, now);
    return {
      id: Number(result.lastInsertRowid),
      provider: 'deepai',
      subject: username,
      email: username,
      created_at: now,
      last_seen_at: now,
    };
  });
  saveUpstreamAccount(db, user.id, account);
  return {
    ...user,
    upstream_key: account.apiKey,
    is_pro: account.isPro === true ? 1 : 0,
    balance: account.allowance?.balance ?? null,
    granted: account.allowance?.granted ?? null,
    refresh_at: account.allowance?.refreshAt ?? null,
    checked_at: Date.now(),
    metering: account.issue ?? null,
  };
}

function wantsJson(req, url) {
  if (url.searchParams.get('json') === '1') return true;
  return String(req.headers.accept ?? '').includes('application/json');
}

function cookieValue(name, value, maxAgeSeconds, secure) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Max-Age=${maxAgeSeconds}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function sessionCookieValue(config, token, ttlMs) {
  return cookieValue(sessionCookieName(config.cookieSecure), token, Math.floor(ttlMs / 1000), config.cookieSecure);
}

function loginCookieName(config) {
  return config.cookieSecure ? `__Host-${LOGIN_COOKIE}` : LOGIN_COOKIE;
}

function loginCookieValue(config, state) {
  return cookieValue(loginCookieName(config), state, Math.floor(FLOW_TTL_MS / 1000), config.cookieSecure);
}

function clearCookieValue(config, name) {
  return cookieValue(name, '', 0, config.cookieSecure);
}

function clearSessionCookieValue(config) {
  const primary = clearCookieValue(config, sessionCookieName(config.cookieSecure));
  if (!config.cookieSecure) return primary;
  return [primary, clearCookieValue(config, 'dg_session')];
}

function signInMessage(code) {
  if (code === 'social_login_required') return 'Use the Google or Apple button on DeepAI to create a social account, then try again.';
  if (code === 'not_allowed') return 'This account is not allowed on this gateway.';
  if (code === 'expired') return 'The sign-in expired or was already used. Start again.';
  if (code === 'invalid_callback') return 'Paste the full callback address, including code and state.';
  if (code === 'rate_limited') return 'Too many sign-in attempts. Try again later.';
  return 'DeepAI could not complete the sign-in. Try again.';
}
