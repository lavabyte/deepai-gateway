/**
 * Dashboard API: account, keys, usage, models and the auth audit trail.
 *
 * Everything here is scoped to the **session's account**. A browser presents a
 * session cookie; the account that cookie resolves to owns the keys and usage
 * this router will show and change. Two accounts signed in on two browsers never
 * see each other's rows.
 *
 * Keys are created here and the plaintext is returned exactly once.
 *
 * @module deepai-gateway/api/admin
 */

import express from 'express';
import { randomUUID } from 'node:crypto';
import { checkKey } from '../deepai/account.js';
import {
  DEFAULT_MAX_KEYS,
  MODEL_CATEGORIES,
  WINDOWS,
  categoryOf,
  generateKey,
  hashKey,
  keyQuota,
  publicKey,
} from '../keys.js';
import {
  clearAccount,
  clearSessionCookie,
  createSession,
  destroySession,
  getSetting,
  pruneSessions,
  recentAuthEvents,
  recordAuthEvent,
  readAccount,
  saveAccount,
  saveAllowance,
  savePro,
  sessionCookie,
  setSetting,
} from '../store.js';
import { requireSession, publicAccount } from '../middleware/session.js';
import { REQUEST_BODY_LIMIT } from '../limits.js';
import {
  estimateSavings,
  pricingStatus,
  publicPrices,
  refreshPrices,
} from '../pricing.js';
import {
  CSV_COLUMNS,
  byModel,
  exportCsvRow,
  exportJsonRow,
  exportRows,
  keyUsage,
  recent,
  startOfDay,
  startOfMonth,
  summary,
} from '../usage.js';


/**
 * Mount the dashboard API.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} runtime - logging, trust-proxy and cookie settings.
 * @returns {import('express').Router}
 */
export function adminRouter(db, runtime) {
  const router = express.Router();
  // Behind the session, like the v1 parser: an unauthenticated caller never gets a body read.
  const jsonBody = express.json({ limit: REQUEST_BODY_LIMIT });

  /**
   * The key cap for this deployment, falling back to the default when it is not set.
   *
   * `config()` always sets it, so this is mostly for tests that mount the router directly.
   */
  const maxKeys = (rt) => (Number.isInteger(rt?.maxKeys) && rt.maxKeys > 0
    ? rt.maxKeys
    : DEFAULT_MAX_KEYS);

  /** The session's account, or `undefined` after answering 401. */
  function requireAccount(req, res) {
    if (req.account !== undefined) return req.account;
    res.status(401).json({
      ok: false,
      error: 'Log in to DeepAI to view your keys and usage.',
      code: 'not_logged_in',
    });
    return undefined;
  }

  /**
   * Resolve a key the session's account owns. Answers 404 for another account's
   * key, so the response does not reveal that it exists.
   */
  function ownedKey(req, res) {
    const account = requireAccount(req, res);
    if (account === undefined) return undefined;
    const row = db.prepare('SELECT * FROM api_keys WHERE id = ? AND owner_username = ?')
      .get(req.params.id, account.username);
    if (row === undefined) {
      res.status(404).json({ ok: false, error: 'No such key.' });
      return undefined;
    }
    return row;
  }

  /** Shape one account for the dashboard, signed in or not. */
  function accountPayload(account) {
    const view = publicAccount(account);
    return {
      signedIn: account !== undefined,
      username: view?.username ?? '',
      isPro: view?.isPro ?? false,
      allowance: view?.allowance ?? null,
      // DeepAI's own code for why this account cannot be used, when it answered with one.
      issue: view?.issue ?? null,
      signedInSince: view?.signedInSince ?? null,
      sessionExpiresAt: view?.sessionExpiresAt ?? null,
      defaultModel: account === undefined
        ? 'glm-5.3-flash'
        : getSetting(db, account.username, 'default_model', 'glm-5.3-flash'),
      balanceLow: isBalanceLow(account?.allowance),
      // An anonymous caller gets an empty quota, never the deployment-wide
      // count: `keyQuota(db, undefined)` would total every account's keys.
      keyQuota: account === undefined
        ? { used: 0, max: maxKeys(runtime), remaining: maxKeys(runtime), atLimit: false }
        : keyQuota(db, account.username, maxKeys(runtime)),
    };
  }

  /** The key list, shared by `/keys` and the one-request dashboard payload. */
  function keysPayload(owner) {
    // `id` breaks ties: keys created in the same millisecond would otherwise
    // come back in an unspecified order.
    const rows = db.prepare('SELECT * FROM api_keys WHERE owner_username = ? ORDER BY created_at DESC, id DESC').all(owner);
    return {
      keys: rows.map((row) => publicKey(row, keyUsage(db, row.id, row.limit_window))),
      windows: [...WINDOWS],
      quota: keyQuota(db, owner, maxKeys(runtime)),
    };
  }

  /* ---------------------------------------------------------------- account */

  router.get('/account', (req, res) => {
    res.json(accountPayload(req.account));
  });

  /**
   * Everything the dashboard needs, in one response.
   *
   * The overview used to ask for the account three times, then the usage summary, the recent
   * requests and the activity trail - six round trips before it could paint. One endpoint now
   * reads the same rows and answers once. `?refresh=1` folds the live balance check into the
   * same request; a failed check is reported in `refreshIssue` instead of failing the page, so
   * cached data still arrives.
   */
  router.get('/dashboard', async (req, res) => {
    let refreshIssue = null;
    if (req.account !== undefined && req.query.refresh === '1') {
      const previousAllowance = req.account.allowance;
      const result = await refreshAllowance(db, runtime, req.account.username);
      if (!result.ok) refreshIssue = result.code ?? 'unreachable';
      const fresh = readAccount(db, req.account.username);
      if (fresh !== undefined) {
        req.account = {
          ...fresh,
          // A failed read clears the stored balance, but this page was already showing one.
          // Keep it until the next successful read instead of replacing a number with a dash
          // just because the network blinked; `refreshIssue` still says it is not fresh.
          allowance: result.ok ? fresh.allowance : (previousAllowance ?? fresh.allowance),
          // Only the session knows when this browser expires.
          sessionExpiresAt: req.account.sessionExpiresAt,
        };
      }
    }

    const account = req.account;
    const payload = { account: accountPayload(account), refreshIssue };
    if (account === undefined) return res.json(payload);

    const owner = account.username;
    const data = summary(db, Date.now(), owner);
    return res.json({
      ...payload,
      ...keysPayload(owner),
      usage: {
        ...data,
        savings: {
          month: estimateSavings(data.modelsMonth),
          today: estimateSavings(data.modelsToday),
          all: estimateSavings(data.modelsAll),
          pricing: pricingStatus(),
        },
        balanceLow: isBalanceLow(account.allowance),
        allowance: account.allowance ?? null,
      },
      recent: recent(db, 20, undefined, owner),
      events: recentAuthEvents(db, 5, owner),
    });
  });

  router.get('/account/events', requireSession, (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 200);
    res.json({ events: recentAuthEvents(db, limit, req.account.username) });
  });


  /**
   * Log out of **this browser only**.
   *
   * The session is destroyed, so this tab forgets who it was. The DeepAI account
   * and its keys are left alone: another signed-in browser keeps working, and
   * signing in again from here restores the same keys.
   */
  router.post('/logout', (req, res) => {
    const account = req.account;
    if (req.sessionToken !== undefined) destroySession(db, req.sessionToken);
    if (account !== undefined) {
      recordAuthEvent(db, 'logout', { username: account.username, detail: 'session ended' });
      runtime.log?.(`logged out ${account.username}`);
    }
    res.setHeader('set-cookie', clearSessionCookie());
    res.json({ ok: true });
  });

  /** Forget the account entirely, including its DeepAI key and API keys. */
  router.post('/account/forget', requireSession, (req, res) => {
    const username = req.account.username;
    clearAccount(db, username);
    recordAuthEvent(db, 'account.remove', { username, detail: 'account removed' });
    runtime.log?.(`removed account ${username}`);
    res.setHeader('set-cookie', clearSessionCookie());
    res.json({ ok: true });
  });

  router.post('/account/refresh', requireSession, async (req, res) => {
    const result = await refreshAllowance(db, runtime, req.account.username);
    res.json(result);
  });

  router.post('/settings/default-model', requireSession, jsonBody, (req, res) => {
    const model = typeof req.body?.model === 'string' ? req.body.model : '';
    if (model === '') return res.status(400).json({ ok: false, error: 'model is required' });
    setSetting(db, req.account.username, 'default_model', model);
    recordAuthEvent(db, 'settings.defaultModel', { username: req.account.username, detail: model.slice(0, 128) });
    res.json({ ok: true, defaultModel: model });
  });

  /* ------------------------------------------------------------------- keys */

  router.get('/keys', requireSession, (req, res) => {
    res.json(keysPayload(req.account.username));
  });

  router.post('/keys', requireSession, jsonBody, (req, res) => {
    // A key must belong to someone: an ownerless key would be invisible in the
    // per-account dashboard and unaccountable in usage.
    const account = req.account;
    const owner = account.username;

    const quota = keyQuota(db, owner, maxKeys(runtime));
    if (quota.atLimit) {
      return res.status(409).json({
        ok: false,
        error: `The gateway allows at most ${quota.max} API keys. Revoke one before creating another.`,
        code: 'key_limit_reached',
      });
    }

    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (name === '') return res.status(400).json({ ok: false, error: 'A key name is required.' });
    if (name.length > 64) return res.status(400).json({ ok: false, error: 'The key name is too long (max 64).' });

    const limits = parseLimits(req.body);
    if (typeof limits === 'string') return res.status(400).json({ ok: false, error: limits });

    const restriction = parseModels(req.body);
    if (typeof restriction === 'string') return res.status(400).json({ ok: false, error: restriction });

    const generated = generateKey();
    // A UUID, not a timestamp plus Math.random(): the id is a primary key, and a
    // collision would fail the insert with no retry.
    const id = `key_${randomUUID()}`;

    db.prepare(`
      INSERT INTO api_keys (
        id, name, prefix, key_hash, created_at, expires_at,
        limit_tokens, limit_requests, limit_window, allowed_models,
        owner_username, owner_key_hash, models_restricted, model_category
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      name,
      generated.prefix,
      generated.hash,
      Date.now(),
      limits.expiresAt,
      limits.limitTokens,
      limits.limitRequests,
      limits.limitWindow,
      JSON.stringify(restriction.models),
      owner,
      // Which DeepAI key pays for this gateway key: the account's, at creation.
      hashKey(account.apiKey),
      restriction.restricted ? 1 : 0,
      restriction.category,
    );

    const row = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id);
      recordAuthEvent(db, 'key.create', { username: owner, detail: name });
  // The plaintext is returned once and never stored.
    return res.status(201).json({
      key: publicKey(row, keyUsage(db, id, row.limit_window)),
      plaintext: generated.plaintext,
    });
  });

  router.patch('/keys/:id', requireSession, jsonBody, (req, res) => {
    const row = ownedKey(req, res);
    if (row === undefined) return undefined;

    const limits = parseLimits(req.body, row);
    if (typeof limits === 'string') return res.status(400).json({ ok: false, error: limits });

    const name = typeof req.body?.name === 'string' && req.body.name.trim() !== ''
      ? req.body.name.trim().slice(0, 64)
      : row.name;

    let models = row.allowed_models;
    let restricted = row.models_restricted;
    let category = categoryOf(row);
    if ('modelCategory' in (req.body ?? {})
        || 'allowedModels' in (req.body ?? {})
        || 'modelsRestricted' in (req.body ?? {})) {
      const parsed = parseModels(req.body, row);
      if (typeof parsed === 'string') return res.status(400).json({ ok: false, error: parsed });
      models = JSON.stringify(parsed.models);
      restricted = parsed.restricted ? 1 : 0;
      category = parsed.category;
    }

    db.prepare(`
      UPDATE api_keys
         SET name = ?, expires_at = ?, limit_tokens = ?, limit_requests = ?,
             limit_window = ?, allowed_models = ?, models_restricted = ?,
             model_category = ?
       WHERE id = ?
    `).run(
      name,
      limits.expiresAt,
      limits.limitTokens,
      limits.limitRequests,
      limits.limitWindow,
      models,
      restricted,
      category,
      row.id,
    );

    const updated = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(row.id);
    recordAuthEvent(db, 'key.update', { username: req.account.username, detail: name });
    return res.json({ key: publicKey(updated, keyUsage(db, updated.id, updated.limit_window)) });
  });

  /**
   * Revoke a key: it is deleted outright.
   *
   * One destructive action, not two. The key stops working the instant this
   * returns, its slot is freed, and its name can be reused. Usage already
   * recorded keeps its history - those rows carry `key_name`, and the foreign key
   * nulls their `key_id` - so revoking does not erase what the key spent.
   */
  router.post('/keys/:id/revoke', (req, res) => {
    const row = ownedKey(req, res);
    if (row === undefined) return undefined;
    db.prepare('DELETE FROM api_keys WHERE id = ?').run(row.id);
    recordAuthEvent(db, 'key.revoke', { username: req.account.username, detail: row.name });
    return res.json({ ok: true, revoked: { id: row.id, name: row.name } });
  });

  /* ------------------------------------------------------------------ usage */

  router.get('/usage/summary', requireSession, (req, res) => {
    const owner = req.account.username;
    const data = summary(db, Date.now(), owner);
    res.json({
      ...data,
      // What the same traffic would cost on the public APIs these models
      // mirror. Purely an estimate; see src/pricing.js for the caveats.
      savings: {
        month: estimateSavings(data.modelsMonth),
        today: estimateSavings(data.modelsToday),
        all: estimateSavings(data.modelsAll),
        pricing: pricingStatus(),
      },
      balanceLow: isBalanceLow(req.account.allowance),
      allowance: req.account.allowance ?? null,
    });
  });

  /**
   * The reference price table.
   *
   * OpenRouter publishes these rates, so the table itself is public. The status
   * is projected down to its provenance: `lastError` can carry upstream detail
   * and has no business on an unauthenticated endpoint.
   */
  router.get('/pricing', (req, res) => {
    const status = pricingStatus();
    res.json({
      status: {
        source: status.source,
        capturedAt: status.capturedAt,
        fetchedAt: status.fetchedAt,
        ageMs: status.ageMs,
        stale: status.stale,
        ttlMs: status.ttlMs,
        models: status.models,
        priced: status.priced,
      },
      prices: publicPrices(),
    });
  });

  /** Force a refresh from OpenRouter. Authenticated: it performs a network call. */
  router.post('/pricing/refresh', requireSession, async (req, res) => {
    const result = await refreshPrices();
    recordAuthEvent(db, 'pricing.refresh', {
      username: req.account.username,
      detail: result.ok ? 'ok' : 'failed',
    });
    res.status(result.ok ? 200 : 502).json(result);
  });

  router.get('/usage/recent', requireSession, (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 200);
    const keyId = typeof req.query.keyId === 'string' && req.query.keyId !== '' ? req.query.keyId : undefined;
    res.json({ requests: recent(db, limit, keyId, req.account.username) });
  });

  /**
   * Download the usage history.
   *
   * `?format=csv` (default) or `json`; `?range=today|month|all` bounds it, and
   * `?keyId=` narrows it to one key. Always scoped to the session's account.
   */
  router.get('/usage/export', requireSession, async (req, res) => {
    const owner = req.account.username;
    const range = typeof req.query.range === 'string' ? req.query.range : 'all';
    const since = range === 'today' ? startOfDay() : range === 'month' ? startOfMonth() : 0;
    const keyId = typeof req.query.keyId === 'string' && req.query.keyId !== '' ? req.query.keyId : undefined;
    const format = req.query.format === 'json' ? 'json' : 'csv';
    const stamp = new Date().toISOString().slice(0, 10);
    recordAuthEvent(db, 'usage.export', {
      username: owner,
      detail: `${format} ${range}${keyId === undefined ? '' : ` ${keyId}`}`,
    });

    /*
     * An export is the one route that can stream an unbounded number of rows. Writing them
     * back-to-back held the event loop for the whole table, so a large account exporting its
     * history stopped every other request - and ignoring `res.write`'s answer buffered the
     * whole file in memory when the caller read slowly. Rows are written with backpressure
     * and the loop yields every batch, so the gateway stays answerable while the file is
     * produced.
     */
    let chunks = 0;
    const emit = async (chunk) => {
      if (!res.writableEnded && !res.destroyed && !res.write(chunk)) {
        await new Promise((resolve) => res.once('drain', resolve));
      }
      chunks += 1;
      if (chunks % 256 === 0) await new Promise((resolve) => setImmediate(resolve));
    };

    if (format === 'json') {
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('content-disposition', `attachment; filename="deepai-usage-${stamp}.json"`);
      await emit('{"range":' + JSON.stringify(range) + ',"exportedAt":' + JSON.stringify(new Date().toISOString()) + ',"rows":[');
      let first = true;
      for (const row of exportRows(db, { since, keyId, owner })) {
        await emit(`${first ? '' : ','}${JSON.stringify(exportJsonRow(row))}`);
        first = false;
      }
      res.end(']}');
      return;
    }

    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="deepai-usage-${stamp}.csv"`);
    await emit(`${CSV_COLUMNS.join(',')}\n`);
    for (const row of exportRows(db, { since, keyId, owner })) {
      await emit(`${exportCsvRow(row)}\n`);
    }
    res.end();
  });

  router.get('/usage/models', requireSession, (req, res) => {
    const range = typeof req.query.range === 'string' ? req.query.range : 'month';
    const since = range === 'today' ? startOfDay() : range === 'all' ? 0 : startOfMonth();
    res.json({ range, since, models: byModel(db, since, req.account.username) });
  });

  router.get('/usage/keys/:id', (req, res) => {
    const row = ownedKey(req, res);
    if (row === undefined) return undefined;
    const window = typeof req.query.window === 'string' && WINDOWS.includes(req.query.window)
      ? req.query.window
      : row.limit_window;
    // Every figure here describes *this key*. `totals()` is owner-scoped, which
    // would report the whole account's traffic under a single key's heading; the
    // same numbers are derived from the key's own window instead.
    const usage = keyUsage(db, row.id, window);
    return res.json({
      key: publicKey(row, keyUsage(db, row.id, row.limit_window)),
      usage,
      totals: {
        requests: usage.requests,
        totalTokens: usage.totalTokens,
        since: usage.since,
      },
      recent: recent(db, 25, row.id, row.owner_username),
    });
  });

  return router;
}

/**
 * Finish a login: persist the DeepAI account, mint a session for this browser and
 * return the cookie value to send.
 *
 * Called by the sign-in routes once a key has been validated. The account and the
 * cookie are written *before* the response is sent, so the browser never lands on
 * the dashboard without its session.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} runtime
 * @param {object} account - `{apiKey, username, isPro}` from the exchange.
 * @param {{secure?: boolean}} [options]
 * @returns {{username: string, created: boolean, cookie: string}}
 */
export function completeLogin(db, runtime, account, options = {}) {
  const saved = saveAccount(db, account);
  const username = saved.account.username;
  pruneSessions(db);
  const session = createSession(db, username);
  recordAuthEvent(db, 'login', {
    username,
    detail: saved.created ? 'account created' : 'logged in',
  });
  runtime.log?.(`logged in as ${username} (${saved.created ? 'new account' : 'existing account'})`);
  /*
   * No allowance read here. The dashboard asks for one as soon as it loads, and starting a
   * second read from the login path made the two run at the same time: a slow refusal could
   * clear the balance the first request was already painting. One reader is enough.
   */
  return {
    username,
    created: saved.created,
    cookie: sessionCookie(session.token, session.expiresAt, { secure: options.secure === true }),
  };
}

/**
 * Validate key limits from a request body. `null` means unlimited and is
 * accepted; a missing field keeps the existing value when editing.
 *
 * @returns {{expiresAt: number|null, limitTokens: number|null, limitRequests: number|null, limitWindow: string}|string}
 */
function parseLimits(body, existing = undefined) {
  const requestedWindow = typeof body?.limitWindow === 'string' ? body.limitWindow : undefined;
  if (requestedWindow !== undefined && !WINDOWS.includes(requestedWindow)) {
    return `limitWindow must be one of: ${WINDOWS.join(', ')}.`;
  }
  const window = requestedWindow ?? existing?.limit_window ?? 'unlimited';

  // An unlimited window means no token or request cap at all.
  if (window === 'unlimited') {
    return {
      expiresAt: readExpiry(body, existing?.expires_at),
      limitTokens: null,
      limitRequests: null,
      limitWindow: window,
    };
  }

  const limitTokens = readLimit(body, 'limitTokens', existing?.limit_tokens);
  if (typeof limitTokens === 'string') return limitTokens;
  const limitRequests = readLimit(body, 'limitRequests', existing?.limit_requests);
  if (typeof limitRequests === 'string') return limitRequests;

  const expires = readExpiry(body, existing?.expires_at);
  if (typeof expires === 'string') return expires;

  return { expiresAt: expires, limitTokens, limitRequests, limitWindow: window };
}

/**
 * Model restriction for a key.
 *
 * The category is the decision that is stored: `all` is every model, `free` and `paid` follow
 * the catalog's own tier, and `custom` is exactly the listed models - including an empty list,
 * which allows nothing.
 *
 * `allowedModels` and `modelsRestricted` are still read, because they are how the form and any
 * existing caller speak. An explicit list selection means `custom`, no list means `all`; a
 * `modelCategory` sent with them wins for the tiered categories. Anything omitted on an
 * existing key keeps its current rule.
 *
 * Choosing a tier writes the list that tier means today as well. That is what lets a key start
 * working before the catalog has ever been read, and it is what the key list shows as its
 * selection; the tier itself is what decides on each request.
 *
 * @returns {{category: string, restricted: boolean, models: string[]}|string}
 */
function parseModels(body, existing = undefined) {
  const current = existing === undefined ? 'all' : categoryOf(existing);
  const requested = typeof body?.modelCategory === 'string' ? body.modelCategory : undefined;
  if (requested !== undefined && requested !== '' && !MODEL_CATEGORIES.includes(requested)) {
    return `modelCategory must be one of ${MODEL_CATEGORIES.join(', ')}.`;
  }

  let category = current;
  if (requested !== undefined && requested !== '') {
    category = requested;
  } else if (Array.isArray(body?.allowedModels) || typeof body?.modelsRestricted === 'boolean') {
    category = body?.modelsRestricted === true ? 'custom' : 'all';
  }

  let models = existing === undefined ? [] : parseExisting(existing);
  if (category === 'all' || category === 'free' || category === 'paid') models = [];
  else if (Array.isArray(body?.allowedModels)) {
    models = body.allowedModels.filter((item) => typeof item === 'string' && item !== '');
  }
  if (models.length > 64) return 'At most 64 models may be listed for one key.';
  return { category, restricted: category !== 'all', models };
}

/** Read the allowed-model list of an existing row. */
function parseExisting(row) {
  try {
    const parsed = JSON.parse(row.allowed_models);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** One numeric limit: null clears it, a positive integer sets it. */
function readLimit(body, field, fallback) {
  if (body === null || typeof body !== 'object' || !(field in body)) {
    return fallback === null || fallback === undefined ? null : Number(fallback);
  }
  const value = body[field];
  if (value === null || value === '' || value === undefined) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return `${field} must be a non-negative number or null.`;
  return Math.trunc(number) === 0 ? null : Math.trunc(number);
}

/** Expiry: `null`/"never" clears it, a date string or epoch sets it. */
function readExpiry(body, fallback) {
  if (body === null || typeof body !== 'object' || !('expiresAt' in body)) {
    return fallback === null || fallback === undefined ? null : Number(fallback);
  }
  const value = body.expiresAt;
  if (value === null || value === '' || value === 'never' || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  const parsed = Date.parse(String(value));
  if (!Number.isFinite(parsed)) return 'expiresAt must be an ISO date, an epoch in ms, or null.';
  return parsed;
}

/** Whether the Credits balance is low enough to warn about. */
function isBalanceLow(allowance) {
  if (allowance === null || allowance === undefined || allowance.balance === null) return false;
  const balance = Number(allowance.balance);
  const granted = Number(allowance.granted);
  if (!Number.isFinite(balance) || !Number.isFinite(granted) || granted <= 0) return false;
  return balance / granted < 0.1;
}

/**
 * Refreshes already in flight, one per account.
 *
 * The dashboard can ask for the same account twice at once - its first load and a manual
 * refresh, or two tabs - so two `checkKey` calls used to race: a slow refusal could land
 * after a fast success and clear the balance the page had just painted. Sharing the promise
 * makes those callers one read, and leaves the last word with the only request in flight.
 */
const allowanceRefreshes = new Map();

/**
 * Re-read one account's DeepAI allowance and cache it.
 *
 * Concurrent callers for the same account share one upstream read. The map entry is
 * removed when the shared promise settles, whether it succeeded or failed.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} runtime
 * @param {string} username - which account to refresh.
 * @returns {Promise<{ok: boolean, allowance?: object, code?: string, error?: string}>}
 */
export function refreshAllowance(db, runtime, username) {
  const running = allowanceRefreshes.get(username);
  if (running !== undefined) return running;
  const task = readAllowance(db, runtime, username).finally(() => {
    if (allowanceRefreshes.get(username) === task) allowanceRefreshes.delete(username);
  });
  allowanceRefreshes.set(username, task);
  return task;
}

/**
 * The one upstream read behind `refreshAllowance`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} runtime
 * @param {string} username
 */
async function readAllowance(db, runtime, username) {
  const account = readAccount(db, username);
  if (account === undefined) return { ok: false, code: 'no-account', error: 'Not signed in.' };
  const check = await checkKey(account.apiKey, AbortSignal.timeout(15_000));
  if (!check.ok) {
    // The reason code, not the sentence: the trail is scanned for patterns - the same
    // refusal repeated - and a code is stable where wording is not.
    recordAuthEvent(db, 'denied', { username, detail: check.reason ?? 'unreachable' });
    /*
     * The code is kept on the account as well as in the trail. A refusal that names its cause
     * is worth one line in the database: the dashboard reads it after a reload and says why
     * the account cannot be used, instead of drawing a dash that looks like a slow network.
     */
    saveAllowance(db, username, null, check.reason ?? 'unreachable');
    /*
     * `code` is what the dashboard translates; `error` is the English sentence, kept for the
     * log and for a client that has no string for the code. The dashboard used to print the
     * raw sentence at the visitor - "the key was rejected" - which is an internal phrase in
     * the wrong language, in a toast, with no hint of what to do about it.
     */
    return { ok: false, code: check.reason ?? 'unreachable', error: check.error };
  }
  if (typeof check.isPro === 'boolean') savePro(db, username, check.isPro);
  // A successful read clears whatever reason an earlier refusal left behind.
  saveAllowance(db, username, check.allowance);
  recordAuthEvent(db, 'refresh', { username, detail: `balance ${check.allowance.balance ?? '?'}` });
  return { ok: true, allowance: check.allowance };
}
