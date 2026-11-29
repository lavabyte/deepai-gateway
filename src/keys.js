import { newId, randomToken, sha256 } from './util.js';
import { stmt } from './db.js';

const KEY_PREFIX = 'sk-';
export const WINDOWS = Object.freeze(['hour', 'day', 'month', 'total', 'unlimited']);

const WINDOW_MS = Object.freeze({
  hour: 3_600_000,
  day: 86_400_000,
  month: 30 * 86_400_000,
});

export function newKey() {
  const plaintext = `${KEY_PREFIX}${randomToken(24)}`;
  return {
    plaintext,
    hash: hashKey(plaintext),
    prefix: plaintext.slice(0, 11),
  };
}

export function hashKey(plaintext) {
  return sha256(plaintext);
}

export function windowStart(window, now = Date.now()) {
  if (window === 'total' || window === 'unlimited') return null;
  return now - (WINDOW_MS[window] ?? 0);
}

export function allowedModels(row) {
  if (row.models_restricted !== 1) return null;
  try {
    const value = JSON.parse(row.allowed_models);
    return Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function keyAllowsModel(row, modelId) {
  const models = allowedModels(row);
  if (models === null) return true;
  return models.includes(modelId);
}

export function keyStatus(row, now = Date.now()) {
  if (row.expires_at !== null && row.expires_at !== undefined && row.expires_at <= now) return 'expired';
  return 'active';
}

export function keyUsage(db, row, now = Date.now()) {
  const since = windowStart(row.limit_window, now);
  const result = since === null
    ? stmt(db, 'SELECT COUNT(*) AS requests, COALESCE(SUM(total_tokens), 0) AS tokens FROM usage WHERE key_id = ?').get(row.id)
    : stmt(db, 'SELECT COUNT(*) AS requests, COALESCE(SUM(total_tokens), 0) AS tokens FROM usage WHERE key_id = ? AND created_at >= ?').get(row.id, since);
  return {
    requests: Number(result?.requests ?? 0),
    tokens: Number(result?.tokens ?? 0),
    since,
  };
}

export function keyLimitState(db, row, now = Date.now()) {
  const usage = keyUsage(db, row, now);
  const requests = row.limit_requests === null ? null : Number(row.limit_requests);
  const tokens = row.limit_tokens === null ? null : Number(row.limit_tokens);
  const requestPct = requests === null || requests === 0 ? 0 : Math.min(100, (usage.requests / requests) * 100);
  const tokenPct = tokens === null || tokens === 0 ? 0 : Math.min(100, (usage.tokens / tokens) * 100);
  return {
    window: row.limit_window,
    requests,
    tokens,
    usedRequests: usage.requests,
    usedTokens: usage.tokens,
    requestPct,
    tokenPct,
    blocked: (requests !== null && requests > 0 && usage.requests >= requests)
      || (tokens !== null && tokens > 0 && usage.tokens >= tokens),
  };
}

export function publicKey(row, limitState, now = Date.now()) {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    expires_at: row.expires_at,
    status: keyStatus(row, now),
    limit_window: row.limit_window,
    limit_requests: row.limit_requests,
    limit_tokens: row.limit_tokens,
    models_restricted: row.models_restricted === 1,
    allowed_models: allowedModels(row) ?? [],
    usage: {
      requests: limitState.usedRequests,
      tokens: limitState.usedTokens,
      request_pct: limitState.requestPct,
      token_pct: limitState.tokenPct,
      window: limitState.window,
    },
    blocked: limitState.blocked,
  };
}

export function insertKey(db, input) {
  const { plaintext, hash, prefix } = newKey();
  const row = {
    id: newId('key_'),
    user_id: input.userId,
    name: input.name,
    prefix,
    key_hash: hash,
    created_at: Date.now(),
    last_used_at: null,
    expires_at: input.expiresAt,
    limit_window: input.limitWindow,
    limit_requests: input.limitRequests,
    limit_tokens: input.limitTokens,
    models_restricted: input.models === null ? 0 : 1,
    allowed_models: JSON.stringify(input.models ?? []),
  };
  stmt(db, `INSERT INTO api_keys
    (id, user_id, name, prefix, key_hash, created_at, last_used_at, expires_at,
     limit_window, limit_requests, limit_tokens, models_restricted, allowed_models)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.id, row.user_id, row.name, row.prefix, row.key_hash, row.created_at, row.last_used_at,
    row.expires_at, row.limit_window, row.limit_requests, row.limit_tokens,
    row.models_restricted, row.allowed_models,
  );
  return { row, plaintext };
}

export function keyCount(db, userId) {
  return Number(stmt(db, 'SELECT COUNT(*) AS count FROM api_keys WHERE user_id = ?').get(userId)?.count ?? 0);
}
