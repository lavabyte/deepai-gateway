import { randomToken, sha256 } from '../util.js';
import { stmt } from '../db.js';
import { requestCookie } from '../http/cookie.js';

export const SESSION_COOKIE = 'dg_session';
export const SECURE_SESSION_COOKIE = '__Host-dg_session';

export function sessionCookieName(secure) {
  return secure === true ? SECURE_SESSION_COOKIE : SESSION_COOKIE;
}

export function publicUser(row) {
  return {
    id: row.id,
    email: row.email,
    provider: row.provider,
    created_at: row.created_at,
    last_seen_at: row.last_seen_at,
    isPro: row.is_pro === 1,
    hasUpstreamKey: typeof row.upstream_key === 'string' && row.upstream_key !== '',
    balance: row.balance ?? null,
    granted: row.granted ?? null,
    refreshAt: row.refresh_at ?? null,
    checkedAt: row.checked_at === null || row.checked_at === undefined ? null : Number(row.checked_at),
    accessIssue: row.metering ?? null,
  };
}

export function createSession(db, userId, ttlMs, now = Date.now()) {
  const token = randomToken(32);
  const tokenHash = sha256(token);
  const expiresAt = now + ttlMs;
  stmt(db, `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?)`).run(tokenHash, userId, now, expiresAt, now);
  stmt(db, `DELETE FROM sessions WHERE user_id = ? AND token_hash NOT IN (
    SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 10)
  `).run(userId, userId);
  return { token, expiresAt };
}

export function resolveSession(db, token, now = Date.now()) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
  const tokenHash = sha256(token);
  const row = stmt(db, `SELECT u.*, s.expires_at AS session_expires_at, s.last_seen_at AS session_last_seen
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?`).get(tokenHash);
  if (row === undefined) return null;
  if (Number(row.session_expires_at) <= now) {
    stmt(db, 'DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  if (now - Number(row.session_last_seen) > 3_600_000) {
    stmt(db, 'UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(now, tokenHash);
  }
  return { user: publicUser(row), expiresAt: Number(row.session_expires_at), tokenHash, token };
}

export function destroySession(db, token) {
  if (typeof token !== 'string' || token === '') return;
  stmt(db, 'DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

export function sessionFromRequest(db, req, now = Date.now(), cookieName = SESSION_COOKIE) {
  const token = requestCookie(req, cookieName);
  if (token === undefined) return null;
  return resolveSession(db, token, now);
}
