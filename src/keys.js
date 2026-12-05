/**
 * Gateway API keys.
 *
 * A key is shown exactly once, at creation. Only a SHA-256 hash is persisted,
 * so a database leak does not hand out working credentials. Keys look like
 * `sk-` plus 40 hex characters.
 *
 * Every key is owned by the DeepAI account that was signed in when it was
 * created, so usage can be attributed to a person.
 *
 * @module deepai-gateway/keys
 */

import { createHash, randomBytes } from 'node:crypto';

/** Prefix every gateway key carries. */
const KEY_PREFIX = 'sk-';

/** Number of random bytes behind a key (40 hex characters). */
const KEY_BYTES = 20;

/**
 * Default cap on live keys per account, when the operator has not set one.
 *
 * The cap itself is configuration (`MAX_KEYS` in the environment, read by `config()` in
 * `server.js`), because it is a deployment question: how many keys a gateway hands out.
 * The default is the value this has always shipped with.
 */
export const DEFAULT_MAX_KEYS = 5;

/**
 * Read one operator-supplied cap and return the value to enforce.
 *
 * An unparsable or out-of-range value falls back to the default rather than to no limit at
 * all: a typo in the environment must not silently turn a capped gateway into an uncapped
 * one. The range is bounded so a large number cannot become an unbounded one by accident,
 * and the floor keeps a `0` or negative from making every key creation fail.
 *
 * @param {unknown} value - whatever the environment held, string or not.
 * @returns {number} a cap between 1 and {@link MAX_KEYS_LIMIT}.
 */
export function parseMaxKeys(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return DEFAULT_MAX_KEYS;
  return Math.min(n, MAX_KEYS_LIMIT);
}

/** Upper bound for an operator-set cap: a gateway does not hold thousands of keys. */
export const MAX_KEYS_LIMIT = 100;

/**
 * Limit windows a key may be created with.
 *
 * `unlimited` means no token or request cap at all; `total` means a cap that
 * never resets. The rest are rolling calendar windows.
 */
export const WINDOWS = Object.freeze(['unlimited', 'hour', 'day', 'month', 'total']);

/**
 * How a key chooses its models.
 *
 * `all` keeps a key unrestricted, so it follows the catalog as DeepAI publishes new models.
 * `free` and `paid` are the same promise for one tier: the key follows that tier, and a model
 * that moves between tiers moves with it. `custom` is the explicit list, fixed at edit time.
 */
export const MODEL_CATEGORIES = Object.freeze(['all', 'free', 'paid', 'custom']);

/**
 * The access rule a row was written with.
 *
 * Rows from before the category column existed carry `models_restricted`, so that flag is the
 * fallback: restricted meant an explicit list then, and unrestricted meant every model.
 *
 * @param {object} row
 * @returns {'all'|'free'|'paid'|'custom'}
 */
export function categoryOf(row) {
 /*
 * A restricted key written by the old build has no stored category, and the column's
 * `all` default is the value it lands on. Reading that as unrestricted would hand the key
 * every model, so the restriction itself decides: only a key that was never restricted
 * can be `all`.
 */
 if (row?.model_category === 'all' && row?.models_restricted === 1) return 'custom';
 return MODEL_CATEGORIES.includes(row?.model_category)
 ? row.model_category
 : (row?.models_restricted === 1 ? 'custom' : 'all');
}

/** Hash a plaintext key for storage and lookup. */
export function hashKey(plaintext) {
  return createHash('sha256').update(plaintext, 'utf8').digest('hex');
}

/** Generate a new key; returns the plaintext plus its storable parts. */
export function generateKey() {
  const plaintext = `${KEY_PREFIX}${randomBytes(KEY_BYTES).toString('hex')}`;
  return {
    plaintext,
    prefix: plaintext.slice(0, 11),
    hash: hashKey(plaintext),
  };
}

/** Row shape sent to the browser: never includes the hash or the plaintext. */
export function publicKey(row, usage = undefined) {
  const allowed = parseModels(row.allowed_models);
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    owner: row.owner_username ?? '',
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? null,
    revokedAt: row.revoked_at ?? null,
    expiresAt: row.expires_at ?? null,
    limitTokens: row.limit_tokens ?? null,
    limitRequests: row.limit_requests ?? null,
    limitWindow: row.limit_window,
    allowedModels: allowed,
    modelsRestricted: categoryOf(row) !== 'all',
    modelCategory: categoryOf(row),
    status: statusOf(row, usage),
    ...(usage === undefined ? {} : { usage }),
  };
}

/** Parse the stored allowed-model JSON, tolerating junk. */
export function parseModels(raw) {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** Whether a key is usable right now, ignoring limits. */
export function isUsable(row, now = Date.now()) {
  if (row.revoked_at !== null && row.revoked_at !== undefined) return false;
  if (row.expires_at !== null && row.expires_at !== undefined && row.expires_at <= now) return false;
  return true;
}

/**
 * Whether a key may use a model.
 *
 * An unrestricted key may use everything. A free or paid key follows its tier, which is why
 * the catalog entry is required there: the answer is the model's own `premier` flag, not a
 * list copied when the key was made. A custom key may use exactly the models in its list - so
 * a custom key with an empty list can use nothing, which is what makes "no models selected" a
 * real choice.
 *
 * @param {object} row
 * @param {string} modelId
 * @param {{id?: string, premier?: boolean}} [model] - the catalog entry for `modelId`.
 * @returns {boolean}
 */
export function allowsModel(row, modelId, model = undefined) {
  const category = categoryOf(row);
  if (category === 'all') return true;
  if (category === 'free' || category === 'paid') {
    if (model === undefined || model.id !== modelId) return false;
    return category === 'free' ? model.premier === false : model.premier === true;
  }
  return parseModels(row.allowed_models).includes(modelId);
}

/** Short human status for the key list. */
export function statusOf(row, usage) {
  const now = Date.now();
  if (row.revoked_at) return 'revoked';
  if (row.expires_at && row.expires_at <= now) return 'expired';
  if (usage !== undefined && overLimit(row, usage)) return 'limited';
  return 'active';
}

/** Whether the recorded usage already meets a key's limits. */
export function overLimit(row, usage) {
  const requests = Number(usage?.requests ?? 0);
  const tokens = Number(usage?.totalTokens ?? 0);
  if (row.limit_requests !== null && row.limit_requests !== undefined && requests >= row.limit_requests) {
    return true;
  }
  if (row.limit_tokens !== null && row.limit_tokens !== undefined && tokens >= row.limit_tokens) {
    return true;
  }
  return false;
}

/** Upper bound on concurrent completions for one gateway key. */
export const MAX_INFLIGHT_PER_KEY = 4;

/** Upper bound on concurrent completions for one DeepAI account. */
export const MAX_INFLIGHT_PER_OWNER = 6;

/** Live reservations per key id, used both as a concurrency cap and a request-count precheck. */
const inFlightKeys = new Map();
const inFlightOwners = new Map();

/** Increment one counter, creating it when the previous request was the last one. */
function bump(map, key) {
  const next = Number(map.get(key) ?? 0) + 1;
  map.set(key, next);
  return next;
}

/** Decrement one counter and drop the entry when it reaches zero. */
function drop(map, key) {
  const next = Number(map.get(key) ?? 0) - 1;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}

/** Requests currently held by one key, including calls that have not been recorded yet. */
export function inFlightKeyRequests(keyId) {
  return Number(inFlightKeys.get(keyId) ?? 0);
}

/**
 * Reserve one in-flight completion slot for a key.
 *
 * The usage table records a request only after it ends, so two concurrent calls through a key
 * with a request limit of one both read zero and both proceed. This reservation closes that
 * window: the second call sees the first, and the request limit in {@link permitsRequest}
 * counts the reservation instead of only committed rows. The slot is released when the
 * response finishes or the client goes away, which is also when the usage row is written.
 *
 * A per-account cap keeps one tenant from occupying every slot, and a per-key cap keeps one
 * leaked credential from doing the same within an account. Returning `undefined` means a cap
 * was reached, never that no limit exists.
 *
 * @param {{id: number|bigint, owner_username?: string}} row - a resolved `api_keys` row.
 * @returns {{release: () => void}|undefined}
 */
export function holdKeyRequest(row) {
  const keyId = Number(row.id);
  const owner = typeof row.owner_username === 'string' && row.owner_username !== ''
    ? row.owner_username
    : `_key_${keyId}`;
  if (inFlightKeyRequests(keyId) >= MAX_INFLIGHT_PER_KEY) return undefined;
  if (Number(inFlightOwners.get(owner) ?? 0) >= MAX_INFLIGHT_PER_OWNER) return undefined;

  bump(inFlightKeys, keyId);
  bump(inFlightOwners, owner);
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      drop(inFlightKeys, keyId);
      drop(inFlightOwners, owner);
    },
  };
}

/**
 * How many more keys one account may create.
 *
 * The cap is per user, not global: one account filling its slots must not stop
 * another account from creating its own. Revoking deletes a key, so the count is
 * just the number of rows the account holds.
 *
 * `owner` is required and must be non-empty. An earlier version accepted
 * `undefined` as "count everything", which is a footgun: a caller that passed a
 * missing username by accident got a deployment-wide total, and an anonymous
 * request leaked how many keys existed across every account. Callers that want
 * the global view must ask for it explicitly with {@link totalKeyCount}.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} owner - the account whose quota to report; must not be empty.
 * @param {number} [max] - the cap for this deployment; {@link DEFAULT_MAX_KEYS} when omitted.
 * @returns {{used: number, max: number, remaining: number, atLimit: boolean}}
 */
export function keyQuota(db, owner, max = DEFAULT_MAX_KEYS) {
  if (typeof owner !== 'string' || owner === '') {
    throw new TypeError('keyQuota needs an owner; use totalKeyCount() for a global count');
  }
  const cap = Number.isInteger(max) && max > 0 ? max : DEFAULT_MAX_KEYS;
  const used = Number(
    db.prepare('SELECT COUNT(*) AS n FROM api_keys WHERE owner_username = ?').get(owner).n,
  );
  return { used, max: cap, remaining: Math.max(0, cap - used), atLimit: used >= cap };
}

/**
 * Total keys across every account.
 *
 * Deliberately separate from {@link keyQuota} so a deployment-wide count can
 * never be produced by omitting an argument. Operator diagnostics only; it is
 * not exposed on any unauthenticated endpoint.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {number}
 */
export function totalKeyCount(db) {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM api_keys').get().n);
}
