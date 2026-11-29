import { emailAllowed } from '../config.js';
import { stmt, transaction } from '../db.js';
import { clientIp, cookie, expiredCookie, parseCookies, safeEqual } from '../util.js';
import {
  authorizationUrl, consumeAttempt, exchangeCode, newFlowSecrets, newState, redirectUri, storeAttempt,
} from './oauth.js';
import {
  OAUTH_COOKIE, createSession, destroySession, sessionCookieName, sessionFromRequest, publicUser,
} from './session.js';
import { errorJson, json, redirect } from '../http/respond.js';
import { readForm } from '../http/body.js';
import { isCrossOrigin } from '../http/origin.js';
import { RateLimiter } from '../http/limiter.js';

const STATE_TTL_SECONDS = 600;

export function registerAuthRoutes(router, context) {
  const { config, db, logger } = context;
  const limiter = new RateLimiter({
    limit: config.auth.loginAttempts,
    windowMs: config.auth.loginWindowMs,
  });
  const fetchImpl = context.fetchImpl ?? globalThis.fetch;

  const allowAttempt = (req, res, provider) => {
    const ip = clientIp(req, config.trustProxy);
    const result = limiter.hit(`${ip}:${provider}`);
    if (result.allowed) return true;
    res.setHeader('Retry-After', String(result.retryAfter));
    redirect(res, '/?auth_error=rate_limited');
    return false;
  };

  const start = (provider) => async ({ req, res }) => {
    if (!allowAttempt(req, res, provider)) return;
    if (config.auth.providers[provider] !== true) {
      redirect(res, '/?auth_error=provider_unavailable');
      return;
    }
    const withPkce = provider === 'google';
    const { state, hash } = newState();
    const { nonce, verifier, challenge } = newFlowSecrets(withPkce);
    storeAttempt(db, { stateHash: hash, provider, verifier, nonce });
    res.setHeader('Set-Cookie', cookie(OAUTH_COOKIE, state, {
      maxAge: STATE_TTL_SECONDS,
      secure: config.cookieSecure,
      sameSite: config.cookieSecure ? 'None' : 'Lax',
    }));
    redirect(res, authorizationUrl(provider, config, {
      state,
      nonce,
      verifier,
      challenge,
      redirectUri: redirectUri(config, provider),
    }), 302);
  };

  const finish = (provider, params, req, res, appleForm) => {
    const ip = clientIp(req, config.trustProxy);
    const budget = limiter.hit(`${ip}:${provider}:callback`);
    if (!budget.allowed) {
      res.setHeader('Retry-After', String(budget.retryAfter));
      return finishRedirect(res, config, 'rate_limited');
    }
    const state = params.get('state');
    const stateCookie = parseCookies(req.headers.cookie)[OAUTH_COOKIE];
    if (typeof state !== 'string' || typeof stateCookie !== 'string' || !safeEqual(state, stateCookie)) {
      return finishRedirect(res, config, 'state_mismatch');
    }
    const attempt = consumeAttempt(db, state, provider);
    if (attempt === null) return finishRedirect(res, config, 'state_expired');
    if (typeof params.get('error') === 'string') return finishRedirect(res, config, 'access_denied');
    const code = params.get('code');
    if (typeof code !== 'string' || code === '') return finishRedirect(res, config, 'missing_code');

    const profileName = appleForm === true ? appleName(params.get('user')) : null;

    exchangeCode(provider, config, {
      code,
      verifier: attempt.verifier,
      redirectUri: redirectUri(config, provider),
      nonce: attempt.nonce,
      fetchImpl,
    }).then((profile) => {
      if (profileName !== null) profile.name = profileName;
      const existing = stmt(db, 'SELECT * FROM users WHERE provider = ? AND subject = ?')
        .get(provider, profile.subject);
      if (profile.email === '') {
        if (existing === undefined || existing.email === '') {
          return finishRedirect(res, config, 'email_missing');
        }
        profile = {
          ...profile,
          email: existing.email,
          emailVerified: existing.email_verified === 1,
          name: profile.name ?? existing.name,
        };
      }
      if (!emailAllowed(config, profile.email, profile.emailVerified)) {
        logger.warn(`sign-in rejected by the allowlist (${provider})`);
        return finishRedirect(res, config, 'not_allowed');
      }
      const user = upsertUser(db, provider, profile);
      const session = createSession(db, user.id, config.auth.sessionTtlMs);
      res.setHeader('Set-Cookie', [
        sessionCookieValue(config, session.token, config.auth.sessionTtlMs),
        expiredCookie(OAUTH_COOKIE, { secure: config.cookieSecure, sameSite: config.cookieSecure ? 'None' : 'Lax' }),
      ]);
      logger.info(`signed in via ${provider}`);
      redirect(res, '/?signed_in=1');
    }).catch((error) => {
      logger.warn(`sign-in failed (${provider}): ${error.message}`);
      finishRedirect(res, config, 'provider_failed');
    });
  };

  router.get('/auth/google', start('google'));
  router.get('/auth/google/callback', async ({ req, res, url }) => {
    finish('google', url.searchParams, req, res, false);
  });
  router.get('/auth/apple', start('apple'));
  router.post('/auth/apple/callback', async ({ req, res }) => {
    const form = await readForm(req, 64 * 1024);
    finish('apple', new URLSearchParams(form), req, res, true);
  });

  router.get('/api/session', async ({ req, res }) => {
    let session = sessionFromRequest(db, req, Date.now(), sessionCookieName(config.cookieSecure));
    if (session !== null && !emailAllowed(config, session.user.email, session.user.email_verified)) {
      destroySession(db, session.token);
      res.setHeader('Set-Cookie', clearCookieValue(config));
      session = null;
    }
    const allowlist = config.auth.allowedEmails.size > 0 || config.auth.allowedDomains.size > 0;
    json(res, 200, {
      signedIn: session !== null,
      user: session === null ? null : session.user,
      expiresAt: session?.expiresAt ?? null,
      providers: { google: config.auth.providers.google, apple: config.auth.providers.apple },
      openSignups: config.auth.openSignups,
      allowlist,
      upstreamConfigured: config.upstream.keys.length > 0,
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
    res.setHeader('Set-Cookie', clearCookieValue(config));
    json(res, 200, { ok: true });
  });
}

function sessionCookieValue(config, token, ttlMs) {
  const parts = [`${sessionCookieName(config.cookieSecure)}=${encodeURIComponent(token)}`, `Max-Age=${Math.floor(ttlMs / 1000)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (config.cookieSecure) parts.push('Secure');
  return parts.join('; ');
}

function clearCookieValue(config) {
  const parts = [`${sessionCookieName(config.cookieSecure)}=`, 'Max-Age=0', 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (config.cookieSecure) parts.push('Secure');
  if (!config.cookieSecure) return parts.join('; ');
  const legacy = ['dg_session=', 'Max-Age=0', 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Secure'];
  return [parts.join('; '), legacy.join('; ')];
}

function finishRedirect(res, config, reason) {
  res.setHeader('Set-Cookie', expiredCookie(OAUTH_COOKIE, {
    secure: config.cookieSecure,
    sameSite: config.cookieSecure ? 'None' : 'Lax',
  }));
  redirect(res, `/?auth_error=${reason}`);
}

function appleName(raw) {
  if (typeof raw !== 'string' || raw === '') return null;
  try {
    const parsed = JSON.parse(raw);
    const first = typeof parsed?.name?.firstName === 'string' ? parsed.name.firstName.trim() : '';
    const last = typeof parsed?.name?.lastName === 'string' ? parsed.name.lastName.trim() : '';
    const name = `${first} ${last}`.trim();
    return name === '' ? null : name.slice(0, 120);
  } catch {
    return null;
  }
}

function upsertUser(db, provider, profile) {
  const now = Date.now();
  return transaction(db, () => {
    const existing = stmt(db, 'SELECT * FROM users WHERE provider = ? AND subject = ?').get(provider, profile.subject);
    if (existing !== undefined) {
      const email = profile.email === '' ? existing.email : profile.email;
      const emailVerified = profile.email === '' ? existing.email_verified : (profile.emailVerified ? 1 : 0);
      const name = profile.name ?? existing.name;
      stmt(db, 'UPDATE users SET email = ?, email_verified = ?, name = ?, last_seen_at = ? WHERE id = ?')
        .run(email, emailVerified, name, now, existing.id);
      return { ...existing, email, email_verified: emailVerified, name };
    }
    if (profile.email === '') throw new Error('Cannot create an account without an e-mail address.');
    const result = stmt(db, 'INSERT INTO users (provider, subject, email, email_verified, name, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(provider, profile.subject, profile.email, profile.emailVerified ? 1 : 0, profile.name, now, now);
    return { id: Number(result.lastInsertRowid), email: profile.email, name: profile.name, provider };
  });
}
