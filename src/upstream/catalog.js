import { DEFAULT_ORIGIN, USER_AGENT, UpstreamError, errorFor, readTextBounded } from './wire.js';
import { codeHeaders } from './identity.js';

const REFRESH_MIN_MS = 10 * 60_000;
const REFRESH_MAX_MS = 20 * 60_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_MODELS = 1_000;
const FETCH_TIMEOUT_MS = 20_000;

export class CatalogUnavailable extends Error {
  constructor(message, code = 'unavailable') {
    super(message);
    this.name = 'CatalogUnavailable';
    this.code = code;
  }
}

export const REASONING_LEVELS = Object.freeze(['none', 'low', 'medium', 'high']);

export function normalizeModel(raw) {
  if (raw === null || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (id === '' || id.length > 200) return null;
  const contextWindow = Number(raw.contextWindow ?? raw.context_window);
  const maxTokens = Number(raw.maxTokens ?? raw.max_tokens ?? raw.max_output_tokens);
  const price = raw.theosPerRequest ?? raw.theos_per_request;
  return {
    id,
    name: typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim().slice(0, 120) : id,
    reasoning: raw.reasoning === true || raw.supports_reasoning === true,
    input: Array.isArray(raw.input)
      ? raw.input.filter((value) => typeof value === 'string').slice(0, 8).map((value) => value.slice(0, 32))
      : ['text'],
    contextWindow: Number.isFinite(contextWindow) && contextWindow > 0 ? Math.trunc(contextWindow) : null,
    maxTokens: Number.isFinite(maxTokens) && maxTokens > 0 ? Math.trunc(maxTokens) : null,
    premier: raw.premier === true,
    api: raw.api === 'openai-responses' ? 'openai-responses' : 'openai-completions',
    theosPerRequest: price === null || price === undefined ? null : String(price).slice(0, 40),
    description: typeof raw.description === 'string' ? raw.description.slice(0, 600) : '',
  };
}

export function rateLabel(model) {
  if (model.premier === false) return 'Unmetered';
  const value = Number(model.theosPerRequest);
  if (Number.isFinite(value) && value >= 0) return `~ ${value} Credits / request`;
  return 'Unknown';
}

export function displayName(model) {
  return model.premier === false ? `${model.name} Free` : model.name;
}

export function publicModel(model, fetchedAt) {
  const rate = rateLabel(model);
  return {
    id: model.id,
    object: 'model',
    created: Math.floor((fetchedAt || Date.now()) / 1000),
    owned_by: 'deepai',
    name: model.name,
    display_name: displayName(model),
    premier: model.premier,
    tier: model.premier ? 'premier' : 'free',
    api: model.api,
    input: model.input,
    inputModalities: model.input,
    outputModalities: ['text'],
    output_modalities: ['text'],
    reasoning: model.reasoning,
    reasoningLevels: model.reasoning ? REASONING_LEVELS : [],
    reasoning_levels: model.reasoning ? REASONING_LEVELS : [],
    context_window: model.contextWindow,
    contextWindow: model.contextWindow,
    max_output_tokens: model.maxTokens,
    maxTokens: model.maxTokens,
    theosPerRequest: model.theosPerRequest,
    rate_label: rate,
    rateLabel: rate,
    description: model.description,
  };
}

export class Catalog {
  constructor(options) {
    this.keys = options.keys;
    this.fallbackKey = options.fallbackKey ?? (() => undefined);
    this.laneVersion = options.laneVersion;
    this.origin = options.origin ?? DEFAULT_ORIGIN;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.logger = options.logger;
    this.onUpdate = options.onUpdate;
    this.models = null;
    this.fetchedAt = 0;
    this.loading = null;
    this.retryAt = 0;
    this.timer = null;
    this.closed = false;
    if (typeof options.cached === 'string' && options.cached !== '') this.load(options.cached);
  }

  load(serialized) {
    try {
      const parsed = JSON.parse(serialized);
      if (!Array.isArray(parsed?.models) || parsed.models.length === 0) return false;
      const models = parsed.models.slice(0, MAX_MODELS).map(normalizeModel).filter((model) => model !== null);
      if (models.length === 0) return false;
      this.models = models;
      this.fetchedAt = Number(parsed.fetchedAt) || 0;
      return true;
    } catch {
      return false;
    }
  }

  snapshot() {
    return this.models;
  }

  find(id) {
    if (this.models === null) return undefined;
    return this.models.find((model) => model.id === id);
  }

  async ensure() {
    if (this.models !== null) return this.models;
    if (this.loading !== null) return this.loading;
    if (Date.now() < this.retryAt) {
      throw new CatalogUnavailable('The model catalog was unavailable a moment ago.', 'cooling_down');
    }
    this.loading = this.refresh().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  async refresh() {
    const keys = this.candidateKeys();
    if (keys.length === 0) {
      throw new CatalogUnavailable('No upstream DeepAI key is configured.', 'no_upstream_key');
    }
    let lastError = null;
    for (const key of keys) {
      try {
        const models = await this.read(key);
        this.models = models;
        this.fetchedAt = Date.now();
        this.retryAt = 0;
        this.onUpdate?.(JSON.stringify({ models, fetchedAt: this.fetchedAt }));
        this.logger.info(`model catalog: ${models.length} models`);
        return models;
      } catch (error) {
        lastError = error;
        if (error instanceof UpstreamError && error.code === 'LANE_OUTDATED') break;
      }
    }
    const reason = lastError instanceof Error ? lastError.message : 'unknown error';
    this.logger.warn(`model catalog refresh failed: ${reason}`);
    if (this.models !== null) return this.models;
    this.retryAt = Date.now() + 30_000;
    throw new CatalogUnavailable(`The model catalog is unavailable: ${reason}`, 'catalog_unavailable');
  }

  candidateKeys() {
    const keys = [...this.keys];
    try {
      const fallback = this.fallbackKey();
      if (typeof fallback === 'string' && fallback !== '' && !keys.includes(fallback)) keys.push(fallback);
    } catch {
    }
    return keys.filter((key) => typeof key === 'string' && key !== '');
  }

  async read(apiKey) {
    let response;
    try {
      response = await this.fetchImpl(`${this.origin}/deepai_code/models`, {
        headers: {
          Accept: 'application/json',
          'User-Agent': USER_AGENT,
          ...codeHeaders(this.laneVersion),
          'Api-Key': apiKey,
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        redirect: 'error',
      });
    } catch (error) {
      throw new UpstreamError(`DeepAI catalog request failed: ${error?.message ?? error}`, 'TRANSPORT');
    }
    if (!response.ok) {
      const mapped = await errorFor(response, 'DeepAI catalog', this.laneVersion);
      if (mapped.status === 401 || mapped.status === 403) {
        throw new CatalogUnavailable('DeepAI refused the upstream key for the catalog.', 'key_refused');
      }
      throw mapped;
    }
    let text;
    try {
      text = await readTextBounded(response, MAX_BODY_BYTES, FETCH_TIMEOUT_MS);
    } catch {
      throw new CatalogUnavailable('The model catalog could not be read.', 'read_failed');
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new CatalogUnavailable('DeepAI returned a malformed model catalog.', 'malformed');
    }
    const rows = Array.isArray(payload) ? payload : payload?.models ?? payload?.data?.models ?? payload?.data;
    if (!Array.isArray(rows)) throw new CatalogUnavailable('DeepAI returned a malformed model catalog.', 'malformed');
    const seen = new Set();
    const models = [];
    for (const row of rows) {
      const model = normalizeModel(row);
      if (model === null || seen.has(model.id)) continue;
      seen.add(model.id);
      models.push(model);
      if (models.length >= MAX_MODELS) break;
    }
    if (models.length === 0) throw new CatalogUnavailable('DeepAI returned an empty model catalog.', 'empty');
    return models;
  }

  start() {
    if (this.closed || this.timer !== null) return;
    const delay = REFRESH_MIN_MS + Math.floor(Math.random() * (REFRESH_MAX_MS - REFRESH_MIN_MS));
    this.timer = setTimeout(async () => {
      this.timer = null;
      if (this.closed) return;
      try {
        await this.refresh();
      } catch {
      }
      this.start();
    }, delay);
    this.timer.unref?.();
  }

  async warm() {
    this.retryAt = 0;
    if (this.loading !== null) {
      const fetchedAt = this.fetchedAt;
      try {
        await this.loading;
      } catch {
      }
      if (this.fetchedAt > fetchedAt && this.models !== null) return this.models;
    }
    if (this.loading !== null) return this.loading;
    this.loading = this.refresh().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  stop() {
    this.closed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}
