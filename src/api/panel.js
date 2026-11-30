import { readJson } from '../http/body.js';
import { errorJson, json } from '../http/respond.js';
import { stmt, transaction } from '../db.js';
import { insertKey, keyCount, newKey, WINDOWS } from '../keys.js';
import { integerInRange, isPlainObject } from '../util.js';
import { displayName, publicModel } from '../upstream/catalog.js';
import { ApiError, apiError } from './errors.js';
import { assertSameOrigin, panelKey, requireSession } from './shared.js';
import { estimateUsageUsd } from '../pricing.js';
import { refreshAccount } from '../upstream/account.js';
import { sessionCookieName, sessionFromRequest } from '../auth/session.js';

const RANGES = Object.freeze({
  '1d': { bucketMs: 3_600_000, buckets: 24 },
  '7d': { bucketMs: 86_400_000, buckets: 7 },
  '30d': { bucketMs: 86_400_000, buckets: 30 },
  '90d': { bucketMs: 86_400_000, buckets: 90 },
});

export function registerPanelRoutes(router, context) {
  const { config, db, logger, catalog, upstream } = context;
  const fetchImpl = context.fetchImpl ?? globalThis.fetch;

  const wrap = (handler) => async (ctx) => {
    try {
      const session = requireSession(ctx.req, db, config);
      await handler({ ...ctx, session });
    } catch (error) {
      sendPanelError(ctx.res, logger, error);
    }
  };

  const withOptionalSession = (handler) => async (ctx) => {
    try {
      let session = null;
      try {
        session = sessionFromRequest(db, ctx.req, Date.now(), sessionCookieName(config.cookieSecure));
      } catch {
        session = null;
      }
      await handler({ ...ctx, session });
    } catch (error) {
      sendPanelError(ctx.res, logger, error);
    }
  };

  router.get('/api/panel/summary', wrap(async ({ req, res, url, session }) => {
    const rangeName = url.searchParams.get('range') ?? '7d';
    const range = Object.hasOwn(RANGES, rangeName) ? RANGES[rangeName] : RANGES['7d'];
    json(res, 200, summary(db, catalog, config, upstream, session.user, range, session.expiresAt));
  }));

  router.post('/api/panel/account/refresh', wrap(async ({ req, res, session }) => {
    assertSameOrigin(req, config);
    const result = await refreshAccount(db, fetchImpl, config.upstream, session.user.id);
    if (!result.ok) {
      const status = result.code === 'no-key' ? 400 : 502;
      throw apiError(status, result.code ?? 'refresh_failed', result.error ?? 'The balance could not be read.');
    }
    json(res, 200, { allowance: result.allowance });
  }));

  router.post('/api/panel/account/forget', wrap(async ({ req, res, session }) => {
    assertSameOrigin(req, config);
    transaction(db, () => {
      stmt(db, 'DELETE FROM api_keys WHERE user_id = ?').run(session.user.id);
      stmt(db, 'DELETE FROM sessions WHERE user_id = ?').run(session.user.id);
      stmt(db, 'DELETE FROM users WHERE id = ?').run(session.user.id);
    });
    res.setHeader('Set-Cookie', clearSessionCookie(config));
    json(res, 200, { ok: true });
  }));

  router.get('/api/panel/keys', wrap(async ({ res, session }) => {
    if (catalog.snapshot() === null) {
      try {
        await catalog.warm();
      } catch {
      }
    }
    json(res, 200, keyList(db, catalog, config, session.user));
  }));

  router.get('/api/panel/models', withOptionalSession(async ({ res, session }) => {
    let models;
    try {
      models = catalog.snapshot() === null ? await catalog.warm() : await catalog.ensure();
    } catch (error) {
      if (error?.code === 'no_upstream_key') {
        if (session !== null) {
          logger.warn('model catalogue has no DeepAI key for a signed-in session');
          throw apiError(503, 'catalog_signin_required', 'This session has no DeepAI key stored. Sign in again to load models.');
        }
        throw apiError(503, 'catalog_not_ready', 'Models load after the first DeepAI sign-in.');
      }
      throw apiError(503, 'catalog_unavailable', 'The model catalog is unavailable.');
    }
    json(res, 200, {
      models: models.map((model) => publicModel(model, catalog.fetchedAt)),
      usage: session === null ? null : monthlyModelUsage(db, session.user.id),
      fetched_at: catalog.fetchedAt,
      base_url: config.publicUrl,
      reasoning_levels: ['none', 'low', 'medium', 'high'],
    });
  }));

  router.post('/api/panel/keys', wrap(async ({ req, res, session }) => {
    assertSameOrigin(req, config);
    const body = await readJson(req, 64 * 1024);
    const created = createKey(db, catalog, config, session.user, body);
    json(res, 201, { key: panelKey(db, created.row), secret: created.plaintext });
  }));

  router.patch('/api/panel/keys/:id', wrap(async ({ req, res, params, session }) => {
    assertSameOrigin(req, config);
    const body = await readJson(req, 64 * 1024);
    const row = updateKey(db, catalog, session.user, params.id, body);
    json(res, 200, { key: panelKey(db, row) });
  }));

  router.delete('/api/panel/keys/:id', wrap(async ({ req, res, params, session }) => {
    assertSameOrigin(req, config);
    const result = stmt(db, 'DELETE FROM api_keys WHERE id = ? AND user_id = ?').run(params.id, session.user.id);
    if (Number(result.changes) === 0) throw apiError(404, 'not_found', 'That API key does not exist.');
    json(res, 200, { ok: true });
  }));

  router.post('/api/panel/keys/:id/rotate', wrap(async ({ req, res, params, session }) => {
    assertSameOrigin(req, config);
    const row = ownKey(db, session.user.id, params.id);
    const replacement = newKey();
    stmt(db, `UPDATE api_keys SET key_hash = ?, prefix = ?, created_at = ?, last_used_at = NULL
      WHERE id = ? AND user_id = ?`).run(replacement.hash, replacement.prefix, Date.now(), row.id, session.user.id);
    const fresh = ownKey(db, session.user.id, row.id);
    json(res, 200, { key: panelKey(db, fresh), secret: replacement.plaintext });
  }));
}

function clearSessionCookie(config) {
  const name = config.cookieSecure ? '__Host-dg_session' : 'dg_session';
  const parts = [`${name}=`, 'Max-Age=0', 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (config.cookieSecure) parts.push('Secure');
  return parts.join('; ');
}

function sendPanelError(response, logger, error) {
  if (response.headersSent || response.writableEnded) {
    if (!response.destroyed) response.end();
    return;
  }
  if (error instanceof ApiError) {
    errorJson(response, error.status, error.code, error.message);
    return;
  }
  if (error?.name === 'HttpError') {
    errorJson(response, error.status, error.code, error.message);
    return;
  }
  const status = Number(error?.status);
  if (Number.isInteger(status) && status >= 400 && status < 600) {
    errorJson(response, status, error.code ?? 'request_failed', error.message);
    return;
  }
  logger?.warn(`panel request failed: ${error?.message ?? error}`);
  errorJson(response, 500, 'internal_error', 'The dashboard hit an unexpected error.');
}

function summary(db, catalog, config, upstream, user, range, sessionExpiresAt = null) {
  const now = Date.now();
  const since = Math.floor(now / range.bucketMs) * range.bucketMs - (range.buckets - 1) * range.bucketMs;
  const totals = stmt(db, `SELECT COUNT(*) AS requests,
    COALESCE(SUM(ok), 0) AS ok,
    COALESCE(SUM(input_tokens), 0) AS input_tokens,
    COALESCE(SUM(output_tokens), 0) AS output_tokens,
    COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
    COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
    COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
    COALESCE(SUM(total_tokens), 0) AS total_tokens,
    COALESCE(SUM(duration_ms), 0) AS duration_ms,
    COALESCE(SUM(CASE WHEN first_token_ms IS NOT NULL THEN first_token_ms ELSE 0 END), 0) AS first_sum,
    COALESCE(SUM(CASE WHEN first_token_ms IS NOT NULL THEN 1 ELSE 0 END), 0) AS first_count
    FROM usage WHERE user_id = ? AND created_at >= ?`).get(user.id, since);
  const requests = Number(totals?.requests ?? 0);
  const successfulRequests = Number(totals?.ok ?? 0);
  const firstTokenSamples = Number(totals?.first_count ?? 0);

  const bucketRows = stmt(db, `SELECT CAST(created_at / ? AS INTEGER) * ? AS bucket,
    COUNT(*) AS requests, COALESCE(SUM(ok), 0) AS ok, COALESCE(SUM(total_tokens), 0) AS tokens
    FROM usage WHERE user_id = ? AND created_at >= ? GROUP BY bucket ORDER BY bucket`).all(range.bucketMs, range.bucketMs, user.id, since);
  const rowsByBucket = new Map(bucketRows.map((row) => [Number(row.bucket), row]));
  const series = [];
  for (let index = 0; index < range.buckets; index += 1) {
    const bucket = Math.floor(now / range.bucketMs) * range.bucketMs - (range.buckets - 1 - index) * range.bucketMs;
    const row = rowsByBucket.get(bucket);
    const requestCount = Number(row?.requests ?? 0);
    const successfulCount = Number(row?.ok ?? 0);
    series.push({
      t: bucket,
      requests: requestCount,
      ok: successfulCount,
      failed: requestCount - successfulCount,
      tokens: Number(row?.tokens ?? 0),
    });
  }

  const modelRows = stmt(db, `SELECT model, COUNT(*) AS requests, COALESCE(SUM(ok), 0) AS ok,
    COALESCE(SUM(total_tokens), 0) AS tokens,
    COALESCE(SUM(input_tokens), 0) AS input_tokens,
    COALESCE(SUM(output_tokens), 0) AS output_tokens,
    COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
    COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens FROM usage
    WHERE user_id = ? AND created_at >= ? GROUP BY model ORDER BY requests DESC`)
    .all(user.id, since);
  const models = modelRows.map((row) => ({
    model: row.model,
    requests: Number(row.requests),
    ok: Number(row.ok),
    tokens: Number(row.tokens),
    share: requests === 0 ? 0 : Number(row.requests) / requests,
    estimated_usd: estimateUsageUsd(row),
  }));
  const estimatedUsd = models.reduce((total, model) => total + (model.estimated_usd ?? 0), 0);
  models.splice(15);

  const recent = stmt(db, `SELECT id, endpoint, model, status, ok, streamed, total_tokens,
    duration_ms, first_token_ms, created_at, key_name, error_code FROM usage
    WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 12`).all(user.id).map((row) => ({
    id: row.id,
    endpoint: row.endpoint,
    model: row.model,
    status: Number(row.status),
    ok: row.ok === 1,
    streamed: row.streamed === 1,
    tokens: Number(row.total_tokens),
    duration_ms: Number(row.duration_ms),
    first_token_ms: row.first_token_ms === null ? null : Number(row.first_token_ms),
    created_at: Number(row.created_at),
    key_name: row.key_name,
    error_code: row.error_code,
  }));

  const keyStats = stmt(db, `SELECT COUNT(*) AS count,
    COALESCE(SUM(CASE WHEN expires_at IS NULL OR expires_at > ? THEN 1 ELSE 0 END), 0) AS active
    FROM api_keys WHERE user_id = ?`).get(now, user.id);

  let catalogModelCount = 0;
  try {
    catalogModelCount = catalog.snapshot().length;
  } catch {
    catalogModelCount = 0;
  }

  return {
    account: {
      ...user,
      session_expires_at: sessionExpiresAt,
      key_quota: { used: Number(keyStats?.count ?? 0), max: config.limits.maxKeys },
    },
    range: RANGES['1d'] === range ? '1d' : RANGES['7d'] === range ? '7d' : RANGES['30d'] === range ? '30d' : '90d',
    since,
    totals: {
      requests,
      ok: successfulRequests,
      failed: requests - successfulRequests,
      success_rate: requests === 0 ? 0 : (successfulRequests / requests) * 100,
      input_tokens: Number(totals?.input_tokens ?? 0),
      output_tokens: Number(totals?.output_tokens ?? 0),
      cache_read_tokens: Number(totals?.cache_read_tokens ?? 0),
      cache_write_tokens: Number(totals?.cache_write_tokens ?? 0),
      reasoning_tokens: Number(totals?.reasoning_tokens ?? 0),
      total_tokens: Number(totals?.total_tokens ?? 0),
      avg_duration_ms: requests === 0 ? 0 : Number(totals.duration_ms) / requests,
      avg_first_token_ms: firstTokenSamples === 0 ? 0 : Number(totals.first_sum) / firstTokenSamples,
      estimated_usd: estimatedUsd,
    },
    series,
    models,
    recent,
    keys: { count: Number(keyStats?.count ?? 0), active: Number(keyStats?.active ?? 0), max: config.limits.maxKeys },
    catalog: { models: catalogModelCount, fetched_at: catalog.fetchedAt || null },
    limits: {
      requests_per_minute: config.limits.requestsPerMinute,
      usage_retention_days: config.retention.usageDays,
    },
    server: {
      version: config.version,
      base_url: config.publicUrl,
      upstream_configured: upstream.configured || user.hasUpstreamKey === true,
    },
  };
}

export function panelBootstrap(db, catalog, config, upstream, session) {
  const signedIn = session !== null;
  const summaries = {};
  let full = null;
  if (signedIn) {
    for (const name of Object.keys(RANGES)) {
      const data = summary(db, catalog, config, upstream, session.user, RANGES[name], session.expiresAt);
      if (name === '7d') full = data;
      summaries[name] = {
        range: data.range,
        since: data.since,
        totals: data.totals,
        series: data.series,
        models: data.models,
        keys: data.keys,
        catalog: data.catalog,
      };
    }
  }
  const snapshot = catalog.snapshot() ?? [];
  return {
    signedIn,
    session: signedIn
      ? { signedIn: true, user: session.user, expiresAt: session.expiresAt }
      : { signedIn: false },
    account: full?.account ?? null,
    server: full?.server ?? null,
    limits: full?.limits ?? null,
    catalog: full?.catalog ?? { models: snapshot.length, fetched_at: catalog.fetchedAt || null },
    range: '7d',
    ranges: summaries,
    recent: full?.recent ?? [],
    keys: signedIn ? keyList(db, catalog, config, session.user) : null,
    models: snapshot.length === 0 ? null : {
      models: snapshot.map((model) => publicModel(model, catalog.fetchedAt)),
      usage: signedIn ? monthlyModelUsage(db, session.user.id) : null,
      fetched_at: catalog.fetchedAt || null,
    },
  };
}

function keyList(db, catalog, config, user) {
  const rows = stmt(db, 'SELECT * FROM api_keys WHERE user_id = ? ORDER BY created_at DESC').all(user.id);
  return {
    keys: rows.map((row) => panelKey(db, row)),
    max: config.limits.maxKeys,
    models: (catalog.snapshot() ?? []).map((model) => ({ id: model.id, name: displayName(model), premier: model.premier })),
    base_url: config.publicUrl,
  };
}

function createKey(db, catalog, config, user, body) {
  if (!isPlainObject(body)) throw apiError(400, 'invalid_request', 'Send a JSON object.');
  if (keyCount(db, user.id) >= config.limits.maxKeys) {
    throw apiError(400, 'key_limit_reached', `This account may hold at most ${config.limits.maxKeys} keys.`);
  }
  const name = keyName(body.name);
  const expiresAt = expiryFromBody(body);
  const limitWindow = windowValue(body.limit_window, 'unlimited');
  const limitRequests = optionalLimit(body.limit_requests, 'limit_requests');
  const limitTokens = optionalLimit(body.limit_tokens, 'limit_tokens');
  if (limitWindow === 'unlimited' && (limitRequests !== null || limitTokens !== null)) {
    throw apiError(400, 'invalid_request', 'An unlimited key cannot have request or token limits.');
  }
  const models = modelChoice(catalog, body.models);
  return insertKey(db, { userId: user.id, name, expiresAt, limitWindow, limitRequests, limitTokens, models });
}

function updateKey(db, catalog, user, id, body) {
  const current = ownKey(db, user.id, id);
  if (!isPlainObject(body)) throw apiError(400, 'invalid_request', 'Send a JSON object.');
  const updates = [];
  const values = [];
  const addUpdate = (column, value) => {
    updates.push(`${column} = ?`);
    values.push(value);
  };
  if (body.name !== undefined) addUpdate('name', keyName(body.name));
  if (body.limit_window !== undefined || body.limit_requests !== undefined || body.limit_tokens !== undefined) {
    const window = body.limit_window !== undefined
      ? windowValue(body.limit_window, 'unlimited')
      : current.limit_window;
    let requests = body.limit_requests !== undefined
      ? optionalLimit(body.limit_requests, 'limit_requests')
      : current.limit_requests;
    let tokens = body.limit_tokens !== undefined
      ? optionalLimit(body.limit_tokens, 'limit_tokens')
      : current.limit_tokens;
    if (window === 'unlimited') {
      if ((body.limit_requests !== undefined && requests !== null)
        || (body.limit_tokens !== undefined && tokens !== null)) {
        throw apiError(400, 'invalid_request', 'An unlimited key cannot have request or token limits.');
      }
      requests = null;
      tokens = null;
    }
    addUpdate('limit_window', window);
    addUpdate('limit_requests', requests);
    addUpdate('limit_tokens', tokens);
  }
  if (body.expires_in_days !== undefined || body.expires_at !== undefined) addUpdate('expires_at', expiryFromBody(body));
  if (body.models !== undefined) {
    const models = modelChoice(catalog, body.models);
    addUpdate('models_restricted', models === null ? 0 : 1);
    addUpdate('allowed_models', JSON.stringify(models ?? []));
  }
  if (updates.length === 0) throw apiError(400, 'invalid_request', 'No updatable fields were sent.');
  values.push(id, user.id);
  stmt(db, `UPDATE api_keys SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`).run(...values);
  return ownKey(db, user.id, id);
}

function ownKey(db, userId, id) {
  const row = stmt(db, 'SELECT * FROM api_keys WHERE id = ? AND user_id = ?').get(id, userId);
  if (row === undefined) throw apiError(404, 'not_found', 'That API key does not exist.');
  return row;
}

function keyName(value) {
  if (value === undefined || value === null || value === '') return 'Default';
  if (typeof value !== 'string') throw apiError(400, 'invalid_request', 'The key name must be a string.');
  const name = value.trim();
  if (name === '') return 'Default';
  if (name.length > 64) throw apiError(400, 'invalid_request', 'The key name may have at most 64 characters.');
  return name;
}

function expiryFromBody(body) {
  if (body.expires_at !== undefined) return absoluteExpiry(body.expires_at);
  return expiry(body.expires_in_days);
}

function absoluteExpiry(value) {
  if (value === undefined || value === null || value === 'never' || value === '') return null;
  const timestamp = Number(value);
  if (!Number.isFinite(timestamp) || timestamp < 0 || timestamp > Date.now() + 3_650 * 86_400_000) {
    throw apiError(400, 'invalid_request', 'Expiry must be a timestamp within the next 3650 days, or never.');
  }
  return Math.trunc(timestamp);
}

function expiry(value) {
  if (value === undefined || value === null || value === 'never' || value === '') return null;
  const days = integerInRange(Number(value), 1, 3_650);
  if (days === undefined) throw apiError(400, 'invalid_request', 'Expiry must be between 1 and 3650 days, or never.');
  return Date.now() + days * 86_400_000;
}

export function monthlyModelUsage(db, userId) {
  const start = new Date();
  start.setDate(1);
  start.setHours(0, 0, 0, 0);
  const rows = stmt(db, `SELECT model, COALESCE(SUM(total_tokens), 0) AS tokens
    FROM usage WHERE user_id = ? AND created_at >= ? GROUP BY model`).all(userId, start.getTime());
  const usage = {};
  for (const row of rows) usage[String(row.model)] = Number(row.tokens) || 0;
  return usage;
}

function windowValue(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (!WINDOWS.includes(value)) throw apiError(400, 'invalid_request', 'Unknown limit window.');
  return value;
}

function optionalLimit(value, name) {
  if (value === undefined || value === null || value === '' || value === 0) return null;
  const parsed = integerInRange(Number(value), 1, 1_000_000_000);
  if (parsed === undefined) throw apiError(400, 'invalid_request', `\`${name}\` must be a positive integer.`);
  return parsed;
}

function catalogModels(catalog) {
  const models = catalog.snapshot();
  if (models === null) throw apiError(503, 'catalog_unavailable', 'The model catalogue is not loaded yet. Try again shortly.');
  return models;
}

function modelChoice(catalog, value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length > 128) {
    throw apiError(400, 'invalid_request', '`models` must be null or a list of model ids.');
  }
  const models = catalogModels(catalog);
  const known = new Set(models.map((model) => model.id));
  const chosen = [];
  for (const id of value) {
    if (typeof id !== 'string' || !known.has(id)) throw apiError(400, 'invalid_request', 'Unknown model in `models`.');
    if (!chosen.includes(id)) chosen.push(id);
  }
  return chosen;
}
