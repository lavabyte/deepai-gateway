import { stmt } from '../db.js';
import { codeHeaders, noteCheckIn } from './identity.js';
import { readTextBounded } from './wire.js';

export function saveUpstreamAccount(db, userId, account) {
  const now = Date.now();
  stmt(db, `UPDATE users SET upstream_key = ?, is_pro = ?, last_seen_at = ? WHERE id = ?`)
    .run(account.apiKey, account.isPro === true ? 1 : 0, now, userId);
  saveAllowance(db, userId, account.allowance, account.issue);
}

export function saveAllowance(db, userId, allowance, issue = null) {
  stmt(db, `UPDATE users SET balance = ?, granted = ?, refresh_at = ?, checked_at = ?, metering = ?
    WHERE id = ?`).run(
    allowance?.balance ?? null,
    allowance?.granted ?? null,
    allowance?.refreshAt ?? null,
    Date.now(),
    issue,
    userId,
  );
}

export function newestUpstreamKey(db) {
  return stmt(db, `SELECT upstream_key FROM users
    WHERE upstream_key IS NOT NULL AND upstream_key != ''
    ORDER BY last_seen_at DESC LIMIT 1`).get()?.upstream_key ?? undefined;
}

export function upstreamKeyFor(db, userId) {
  return stmt(db, `SELECT upstream_key FROM users WHERE id = ? AND upstream_key IS NOT NULL
    AND upstream_key != ''`).get(userId)?.upstream_key ?? undefined;
}

export function allowanceFromPayload(payload) {
  if (payload === null || typeof payload !== 'object') return null;
  return {
    enabled: payload.enabled !== false,
    balance: typeof payload.balance === 'string' ? payload.balance : null,
    granted: typeof payload.granted === 'string' ? payload.granted : null,
    refreshAt: typeof payload.refresh_at === 'string' ? payload.refresh_at : null,
  };
}

export async function readAllowance(fetchImpl, upstream, apiKey) {
  let response;
  try {
    response = await fetchImpl(`${upstream.origin}/deepai_code/theos`, {
      headers: codeHeaders(upstream.laneVersion, { 'Api-Key': apiKey }),
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
  } catch (error) {
    return { ok: false, code: 'unreachable', error: String(error?.message ?? error) };
  }
  const text = await readTextBounded(response, 64 * 1024).catch(() => '');
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  noteCheckIn(payload);
  if (response.status === 426) {
    return { ok: false, code: 'lane-outdated', error: 'the lane revision is retired' };
  }
  if (response.status === 401 || response.status === 403) {
    const code = typeof payload?.error?.code === 'string' ? payload.error.code : '';
    if (code === 'social_login_required') {
      return { ok: false, code: 'social-login-required', error: 'DeepAI Code requires a Google or Apple account' };
    }
    if (code === 'machine_required') {
      return { ok: false, code: 'machine-required', error: 'DeepAI requires a machine identity' };
    }
    return { ok: false, code: 'rejected', error: 'the key was rejected by DeepAI' };
  }
  if (!response.ok) return { ok: false, code: 'http', error: `DeepAI answered HTTP ${response.status}` };
  return { ok: true, allowance: allowanceFromPayload(payload) };
}

export async function refreshAccount(db, fetchImpl, upstream, userId, apiKey) {
  const key = apiKey ?? upstreamKeyFor(db, userId);
  if (key === undefined) return { ok: false, code: 'no-key' };
  const result = await readAllowance(fetchImpl, upstream, key);
  if (result.ok) {
    saveAllowance(db, userId, result.allowance, null);
    return result;
  }
  saveAllowance(db, userId, null, result.code);
  return result;
}
