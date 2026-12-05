/**
 * DeepAI Code model catalog.
 *
 * `GET /deepai_code/models` is **the** source of truth for which models exist, what they cost
 * and which upstream API they use. Lane 6 requires an account key on it, so a read is
 * authenticated as a DeepAI account (`Api-Key`); the catalog itself is the same for every
 * account. No model is written into the source: a model exists because DeepAI said so, and
 * the list is re-read when a request finds it older than a random eight to twelve minute
 * window - an embedded snapshot in a shipped build is wrong the moment DeepAI adds, renames
 * or retires a model, and reading on every call cost a round trip no request needed.
 *
 * The environment this runs in has a network; that is the premise. What it does *not* assume
 * is that the network is always up at the moment of a call, so a failed re-read keeps the
 * previous list, logs itself, and is retried on the next tick - it never replaces a working
 * catalog with an empty one, and never invents one. See `CatalogUnavailable`.
 *
 * The catalog's `contextWindow` is passed through exactly as DeepAI sends it, and `/v1/models`
 * publishes it unchanged as `context_window`: it is the number the desktop app reads out of this
 * same catalog and compacts against. Sizes reported by earlier live sessions (841,502 tokens here,
 * 1,033,848 from the desktop app's provider) are not reproducible with fresh content today, and
 * neither is the "63,000 limit" a synthetic probe once produced. What is reproducible - an oversized
 * body sometimes coming back answered from a fraction of itself - is recorded in the README as an
 * observation about this wire; it depends on the content and is not used to override the window.
 *
 * @module deepai-gateway/deepai/catalog
 */

import { API_ORIGIN, codeHeaders } from './wire.js';
import { rateLabelFor } from './pricing.js';

/** Human labels for the thinking levels, in the order the API exposes them. */
export const REASONING_LEVELS = Object.freeze([
  { id: 'none', name: 'None', description: 'Answer without extended thinking.' },
  { id: 'low', name: 'Low', description: 'Short reasoning pass.' },
  { id: 'medium', name: 'Medium', description: 'Balanced reasoning depth.' },
  { id: 'high', name: 'High', description: 'Deepest reasoning, slowest per token but cheapest per second.' },
]);

/**
 * Label shown wherever a model is named. Models the free tier can use are
 * marked so the tier is visible without opening the description.
 */
export function displayName(model) {
  return model.premier === false ? `${model.name} Free` : model.name;
}

/**
 * What a paid model costs, in DeepAI's own terms: `~ 10 Credits / request`.
 *
 * This is the catalog's `theosPerRequest` - the figure DeepAI itself publishes for a model - shown
 * with a tilde because the provider says the real charge depends on token usage, and it does: a
 * MiniMax M3 request measured 0.0082 Credits against a row that says 2. A rate this gateway derived
 * (per thousand tokens, per minute of generation) stood here for a while and was taken back out:
 * what a reader is comparing against is the number DeepAI prints, and the gateway's job is to show
 * that number honestly rather than to invent a unit the provider does not use.
 *
 * `Unmetered` for a free model, `Unknown` when the catalog carried no price at all: a paid model
 * must never read as free.
 *
 * The `level` argument is kept for the call sites that name a thinking level: the catalog does not
 * price by level, and a caller passing one still gets the right answer.
 *
 * @param {{theosPerRequest?: string}} model
 * @param {string} [level] - ignored; DeepAI does not price by level.
 * @returns {string}
 */
export function rateLabel(model, level) {
  void level;
  const raw = model?.theosPerRequest;
  const missing = raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '');
  const value = missing ? NaN : Number(raw);
  if (!Number.isFinite(value)) return 'Unknown';
  if (value === 0) return 'Unmetered';
  return `~ ${value} Credits / request`;
}

/**
 * The catalog could not be read from DeepAI.
 *
 * Distinct from a bug: it means the network failed, DeepAI refused, or DeepAI answered with
 * something that is not a catalog. Callers turn it into an upstream failure rather than a
 * 500, because that is what it is - and never into an empty or invented model list, which
 * would let a caller ask for a model that does not exist and get a confusing answer much
 * further downstream.
 */
export class CatalogUnavailable extends Error {
  /**
   * @param {string} message - what happened, for the log and the caller.
   * @param {{cause?: unknown, code?: string}} [options]
   */
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'CatalogUnavailable';
    this.code = options.code ?? 'CATALOG_UNAVAILABLE';
  }
}

/**
 * The account key the read carried was refused, rather than the read itself failing.
 *
 * Worth naming apart from every other catalog failure: nothing about the network or the
 * upstream is wrong, and the one thing that fixes it is signing in again. A caller can act on
 * that where it cannot act on "HTTP 401".
 */
export const CATALOG_KEY_REFUSED = 'CATALOG_KEY_REFUSED';

/** Look one model up in a catalog that was just fetched. */
export function findModel(models, id) {
  if (!Array.isArray(models)) return undefined;
  return models.find((model) => model.id === id);
}

/**
 * Order a catalog for display: free models keep DeepAI's order, premium models go by price.
 *
 * Free rows are not reordered at all. DeepAI's order is the only order it promises, and sorting
 * them by context or by name here would silently contradict the list the provider just sent.
 * Premium rows used to arrive in whatever order DeepAI listed them, which made comparing two
 * paid models a scan rather than a glance. They are moved below every free row and sorted
 * cheapest first. The number is `theosPerRequest`, the same figure `rateLabel` prints. A premium
 * model without a usable price goes last, not first: an unknown cost must not look like the
 * cheapest option. `Array.prototype.sort` is stable, so equal prices keep the upstream order.
 *
 * @param {Array<object>} models
 * @returns {Array<object>}
 */
export function sortModelsByPrice(models) {
  if (!Array.isArray(models)) return [];
  const price = (model) => {
    const raw = model?.theosPerRequest;
    if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  };
  const free = models.filter((model) => !model.premier);
  const premium = models.filter((model) => model.premier).sort((left, right) => {
    const a = price(left);
    const b = price(right);
    if (a === null && b === null) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    return a - b;
  });
  return [...free, ...premium];
}

/**
 * Shape one provider payload entry into a catalog record.
 *
 * Every field comes from the payload. Nothing is filled in from a local table, so a field
 * DeepAI stops sending reads as unknown rather than as a number this gateway made up.
 *
 * @param {unknown} raw
 * @returns {object|undefined} undefined when the entry cannot be a model.
 */
function normalize(raw) {
  if (raw === null || typeof raw !== 'object' || typeof raw.id !== 'string' || raw.id === '') return undefined;
  const input = Array.isArray(raw.input)
    ? raw.input.filter((item) => item === 'text' || item === 'image')
    : [];
  // DeepAI bills a Premium model per request. A missing or unreadable price stays unknown
  // rather than becoming zero, which would advertise a paid model as free.
  const perRequest = typeof raw.theosPerRequest === 'string' || typeof raw.theosPerRequest === 'number'
    ? String(raw.theosPerRequest)
    : undefined;
  return {
    id: raw.id,
    name: typeof raw.name === 'string' && raw.name !== '' ? raw.name : raw.id,
    reasoning: raw.reasoning === true,
    input: input.length > 0 ? input : ['text'],
    contextWindow: Number.isSafeInteger(raw.contextWindow) && raw.contextWindow > 0
      ? raw.contextWindow
      : undefined,
    maxTokens: Number.isSafeInteger(raw.maxTokens) && raw.maxTokens > 0 ? raw.maxTokens : undefined,
    premier: raw.premier === true,
    api: typeof raw.api === 'string' && raw.api !== '' ? raw.api : 'openai-completions',
    theosPerRequest: perRequest,
  };
}

/**
 * Read the catalog from DeepAI. No cache: every call is a real read.
 *
 * A failure is a `CatalogUnavailable`, with the reason kept in the message so the caller can
 * say what went wrong instead of "something failed".
 *
 * @param {AbortSignal} [signal]
 * @param {string} [apiKey] - DeepAI account API key, sent as `Api-Key` header when present.
 *   Lane 6 requires it on `/deepai_code/models`; without it DeepAI answers 401.
 * @returns {Promise<Array<object>>}
 */
export async function fetchCatalog(signal, apiKey) {
  let response;
  try {
    response = await fetch(`${API_ORIGIN}/deepai_code/models`, {
      headers: codeHeaders({ accept: 'application/json', 'Api-Key': apiKey }),
      signal: signal ?? AbortSignal.timeout(10_000),
    });
  } catch (error) {
    // No network, DNS failure, a timeout: the environment assumes a network, and this is the
    // case where it is not there. Reported as what it is rather than as an empty catalog.
    if (signal?.aborted) throw new CatalogUnavailable('DeepAI model catalog: request aborted');
    throw new CatalogUnavailable(`DeepAI model catalog: unreachable (${error?.message ?? error})`);
  }
  if (response.status === 401 || response.status === 403) {
    /*
     * The catalog read is authenticated as a DeepAI account, and DeepAI mints a fresh key on
     * every sign-in - so a stored key stops working on its own, with nothing in this gateway
     * having changed. Saying "HTTP 401" made that look like a network or catalog fault; the
     * one action that fixes it is signing in again, so the message says so.
     */
    throw new CatalogUnavailable(
      `DeepAI model catalog: DeepAI refused this account's key (HTTP ${response.status}) - sign in again from the dashboard`,
      { code: CATALOG_KEY_REFUSED },
    );
  }
  if (!response.ok) {
    throw new CatalogUnavailable(`DeepAI model catalog: HTTP ${response.status}`);
  }
  const data = await response.json().catch(() => undefined);
  const list = Array.isArray(data?.models) ? data.models : [];
  const models = [];
  const seen = new Set();
  for (const raw of list) {
    const model = normalize(raw);
    if (model === undefined || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  if (models.length === 0) throw new CatalogUnavailable('DeepAI model catalog: empty answer');
  return models;
}

/**
 * The catalog the gateway is serving, read when a request finds it stale.
 *
 * Reading it on every request made the list as fresh as possible and cost a round trip on
 * every call - measured at 0.9 s cold and 0.2 s on a kept-alive connection, on a path that had
 * nothing else to do with the request. The operator asked for the opposite arrangement: read
 * it when a model-list call needs it, but no more often than once in a random eight to twelve
 * minutes, and answer everything from what was last read.
 *
 * The random window matters for more than tidiness. A fixed interval across every deployment
 * of this gateway would put them all in the same minute, and DeepAI would see a spike of
 * catalog reads once every eight minutes and nothing in between. The decision is made on the
 * request path rather than by a timer, so a gateway nobody is using makes no upstream calls.
 *
 * No model is written into this file; the list exists only because DeepAI sent it.
 */
let served = null;
let servedAt = 0;
let loading = null;
/** When the next request may read again; 0 when a read is wanted now. */
let refreshAt = 0;
/** When the last read failed, and what it failed with; 0 when the last read worked. */
let failedAt = 0;
let failedAtError = null;

/** How long a failed read is remembered before another is attempted. */
const RETRY_AFTER_FAILURE_MS = 30_000;

/** The catalog last read from DeepAI, or null before the first read. */
export function catalogSnapshot() {
  return served;
}

/**
 * Forget the kept catalog, so the next call reads one.
 *
 * For tests, which stub DeepAI per case and must not inherit the list an earlier case left
 * behind. A deployment has no reason to call it: a stale list replaces itself on the next
 * request.
 */
export function resetCatalog() {
  served = null;
  servedAt = 0;
  loading = null;
  refreshAt = 0;
  failedAt = 0;
  failedAtError = null;
}

/**
 * Resolve the catalog key an option holds, when it is a supplier rather than a value.
 *
 * The refresh outlives any one account, so it must read the key at the moment of the read -
 * that is when the account may have signed in again - and it must survive a supplier that
 * throws, which is a failed read rather than a crashed request.
 *
 * @param {string|(() => string|undefined)|undefined} option
 * @returns {string|undefined}
 */
function apiKeyOf(option) {
  if (typeof option !== 'function') return option;
  try {
    const value = option();
    return typeof value === 'string' && value !== '' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** How old the served catalog is, in ms, or null when there is none. */
export function catalogAge() {
  return served === null ? null : Date.now() - servedAt;
}

/**
 * The catalog to answer from, read now when the kept copy is stale.
 *
 * The first call reads it; later calls answer from memory until the random eight to twelve
 * minute window has passed, then one of them reads again and the rest wait on that same read.
 * A failed re-read keeps the list that was working and is retried after a short pause, while a
 * failed first read is reported to the caller.
 *
 * @param {AbortSignal} [signal]
 * @param {string} [apiKey] - DeepAI account API key, sent as `Api-Key` header.
 * @param {{minMs?: number, maxMs?: number, random?: () => number, now?: () => number}} [options]
 *   the refresh window, injectable so the rule can be checked without pretending to be a clock.
 * @returns {Promise<Array<object>>}
 */
export async function ensureCatalog(signal, apiKey, options = {}) {
  const now = options.now ?? Date.now;
  if (served !== null && now() < refreshAt) return served;
  if (loading !== null) return loading;
  // A failed read is remembered for a moment, not forever. Without this, a page or an
  // API call made while DeepAI is unreachable starts a fresh read each time - each of
  // which waits out its own timeout - so a deployment with no catalog upstream hammers
  // it once per visitor. A refused key is retried at once: the answer to it is signing in
  // again, and the new account's first page must not keep showing the old account's refusal.
  const transient = failedAtError?.code !== CATALOG_KEY_REFUSED;
  if (transient && failedAt !== 0 && now() - failedAt < RETRY_AFTER_FAILURE_MS) {
    if (served !== null) return served;
    throw failedAtError ?? new Error('Model catalog unavailable.');
  }
  loading = fetchCatalog(signal, apiKey)
    .then((models) => {
      served = models;
      servedAt = now();
      refreshAt = servedAt + nextRefreshDelay(options);
      failedAt = 0;
      failedAtError = null;
      return models;
    })
    .catch((error) => {
      failedAt = now();
      failedAtError = error;
      const retry = error?.code === CATALOG_KEY_REFUSED ? 0 : RETRY_AFTER_FAILURE_MS;
      refreshAt = now() + retry;
      // A list read five minutes ago is still the best answer available; losing it because
      // today's re-read failed would empty the page for no reason.
      if (served !== null) return served;
      throw error;
    })
    .finally(() => { loading = null; });
  return loading;
}

/**
 * Read the catalog again, keeping the previous list if the read fails.
 *
 * A failed refresh is not a reason to lose a list that was correct five minutes ago: the
 * gateway keeps answering from it and tries again later. The failure is logged once per
 * attempt so an operator can see it without a request failing.
 *
 * @param {{log?: (message: string) => void, signal?: AbortSignal,
 * apiKey?: string|(() => string|undefined)}} [options] `apiKey` is read at the moment of
 * the read, because the account behind it may have signed in again since the last one.
 * @returns {Promise<boolean>} whether it was replaced.
 */
export async function refreshCatalog(options = {}) {
  const log = options.log ?? (() => {});
  try {
    const models = await fetchCatalog(options.signal ?? AbortSignal.timeout(15_000), apiKeyOf(options.apiKey));
    const previous = served?.length ?? 0;
    served = models;
    servedAt = Date.now();
    refreshAt = servedAt + nextRefreshDelay(options);
    failedAt = 0;
    failedAtError = null;
    if (previous !== models.length) {
      log(`model catalog: ${models.length} models (was ${previous})`);
    }
    return true;
  } catch (error) {
    failedAt = Date.now();
    failedAtError = error;
    log(`model catalog: refresh failed, still serving ${served?.length ?? 0} models (${error?.message ?? error})`);
    return false;
  }
}

/**
 * The wait before the next read, chosen at random inside the window.
 *
 * A function of its inputs rather than of the clock, so the window can be tested without
 * pretending to be time - and so a deployment can see the rule instead of inferring it.
 *
 * @param {object} [options]
 * @param {number} [options.minMs]
 * @param {number} [options.maxMs]
 * @param {() => number} [options.random] - something in `[0, 1)`, as `Math.random` is.
 * @returns {number}
 */
export function nextRefreshDelay(options = {}) {
  const minMs = Number.isFinite(options.minMs) ? options.minMs : 8 * 60_000;
  const maxMs = Number.isFinite(options.maxMs) ? options.maxMs : 12 * 60_000;
  const random = options.random ?? Math.random;
  const span = Math.max(0, maxMs - minMs);
  // Clamped, so a random source that returns exactly 1 still lands inside the window rather
  // than one millisecond past it.
  return Math.min(maxMs, minMs + Math.floor(random() * (span + 1)));
}

/**
 * Shape one model for the JSON API.
 *
 * The price is `theosPerRequest`, because that is what DeepAI charges. The thinking levels
 * are still listed - a model that reasons exposes them - but they no longer change the price,
 * and claiming otherwise would put a number on a page that DeepAI never asked for.
 *
 * @param {object} model
 * @returns {object}
 */
export function publicModel(model) {
  const price = rateLabel(model);
  const context = Number.isFinite(model.contextWindow)
    ? `${model.contextWindow.toLocaleString('en-US')}-token context`
    : null;
  const output = Number.isFinite(model.maxTokens)
    ? `up to ${model.maxTokens.toLocaleString('en-US')} output tokens`
    : null;
  return {
    id: model.id,
    name: model.name,
    displayName: displayName(model),
    premier: model.premier,
    tier: model.premier ? 'premium' : 'free',
    reasoning: model.reasoning,
    // What the model accepts on the wire.
    input: [...model.input],
    inputModalities: [...model.input],
    outputModalities: ['text'],
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    api: model.api,
    reasoningLevels: model.reasoning ? REASONING_LEVELS.map((level) => ({ ...level })) : [],
    // What one request costs, in Credits. `null` when DeepAI sent no price.
    theosPerRequest: model.theosPerRequest ?? null,
    rateLabel: price,
    // A ready-made one-liner for pickers and listings, made only of what DeepAI sent.
    description: [`${model.premier ? 'Premium' : 'Free'} tier`, context, output, price]
      .filter((part) => part !== null && part !== undefined)
      .join(' - '),
  };
}