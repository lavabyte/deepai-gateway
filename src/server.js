import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig, describeConfig, accountAllowed } from './config.js';
import { createLogger } from './log.js';
import { openDatabase, getMeta, setMeta, pruneExpired, pruneUsage, optimize } from './db.js';
import { randomToken } from './util.js';
import { Router } from './http/router.js';
import { errorJson, html, json, securityHeaders, text } from './http/respond.js';
import { loadAssets, serveAsset } from './http/static.js';
import { ConcurrencyGate, RateLimiter } from './http/limiter.js';
import { installIdentity } from './upstream/identity.js';
import { createTransport } from './upstream/transport.js';
import { Catalog, publicModel } from './upstream/catalog.js';
import { newestUpstreamKey } from './upstream/account.js';
import { UpstreamClient } from './upstream/client.js';
import { registerAuthRoutes } from './auth/routes.js';
import { registerPanelRoutes, panelBootstrap, monthlyModelUsage } from './api/panel.js';
import { registerOpenAIRoutes } from './api/openai.js';
import { registerAnthropicRoutes } from './api/anthropic.js';
import { sessionCookieName, sessionFromRequest } from './auth/session.js';
import { advertisedCallbackPort, loopbackCallbackUrl } from './auth/routes.js';
import { renderModelsView } from './web/models-page.js';
import { dashboardLocale, renderShell, translator } from './web/shell.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

process.umask(0o077);

let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  process.stderr.write(`DeepAI Gateway cannot start: ${error?.message ?? error}\n`);
  process.exit(1);
}

const logger = createLogger(config.logLevel);
const db = openDatabase(config.database);
installIdentity(db, config.upstream.machineId);

const assets = loadAssets(ROOT);
const indexTemplate = versionAssets(readFileSync(resolve(ROOT, 'public', 'index.html'), 'utf8'), assets.version);
const LOCALE_CODES = ['en', 'pl', 'de', 'es', 'hi'];
const localeMessages = new Map(LOCALE_CODES.map((code) => [
  code,
  JSON.parse(readFileSync(resolve(ROOT, 'public', 'locales', `${code}.json`), 'utf8')),
]));

const transport = createTransport({
  proxy: config.upstream.proxy,
  connections: config.upstream.maxConcurrent,
});

const catalog = new Catalog({
  keys: config.upstream.keys,
  fallbackKey: () => newestUpstreamKey(db),
  laneVersion: config.upstream.laneVersion,
  origin: config.upstream.origin,
  logger,
  fetchImpl: transport.fetch,
  cached: getMeta(db, 'catalog'),
  onUpdate: (serialized) => {
    try { setMeta(db, 'catalog', serialized); } catch (error) { logger.warn(`catalog cache write failed: ${error.message}`); }
  },
});

const upstream = new UpstreamClient({ config, logger, fetchImpl: transport.fetch });
const gate = new ConcurrencyGate(config.upstream.maxConcurrent);
const bodyGate = new ConcurrencyGate(Math.max(8, config.upstream.maxConcurrent));
const apiLimiter = config.limits.requestsPerMinute > 0
  ? new RateLimiter({ limit: config.limits.requestsPerMinute, windowMs: 60_000 })
  : null;

const router = new Router();
registerAuthRoutes(router, {
  config,
  db,
  logger,
  fetchImpl: transport.fetch,
  onSignIn: () => {
    catalog.warm().catch((error) => {
      logger.warn(`model catalog after sign-in: ${error?.message ?? error}`);
    });
  },
});
registerPanelRoutes(router, {
  config, db, logger, catalog, upstream, fetchImpl: transport.fetch,
});
registerOpenAIRoutes(router, {
  config, db, logger, catalog, upstream, gate, bodyGate, limiter: apiLimiter,
});
registerAnthropicRoutes(router, {
  config, db, logger, catalog, upstream, gate, bodyGate, limiter: apiLimiter,
});

const server = createServer((req, res) => {
  handle(req, res).catch((error) => {
    if (res.headersSent || res.writableEnded) {
      if (!res.destroyed) res.end();
      return;
    }
    if (error?.name === 'HttpError' && Number.isInteger(error.status)) {
      errorJson(
        res,
        error.status,
        error.code ?? 'request_failed',
        error.expose === false ? 'The request could not be processed.' : error.message,
        error.headers,
      );
      return;
    }
    logger.error(`request failed: ${error?.message ?? error}`);
    errorJson(res, 500, 'internal_error', 'The gateway hit an unexpected error.');
  });
});

server.headersTimeout = 20_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 65_000;
server.timeout = 180_000;
server.on('timeout', (socket) => socket.destroy());
server.maxHeadersCount = 100;

async function handle(req, res) {
  const startedAt = performance.now();
  const requestId = randomToken(8);
  res.setHeader('X-Request-Id', requestId);
  securityHeaders(res, config.https);

  let requestUrl;
  try {
    requestUrl = new URL(req.url ?? '/', config.publicUrl);
  } catch {
    errorJson(res, 400, 'invalid_url', 'Malformed request URL.');
    return;
  }

  res.once('finish', () => {
    if (!config.logRequests) return;
    if (assets.get(requestUrl.pathname) !== undefined) return;
    const statusCode = res.statusCode;
    const logLine = `${req.method} ${requestUrl.pathname} ${statusCode} ${Math.round(performance.now() - startedAt)}ms`;
    if (statusCode >= 500) logger.error(logLine);
    else if (statusCode >= 400) logger.warn(logLine);
    else logger.info(logLine);
  });

  if (requestUrl.pathname === '/healthz') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      errorJson(res, 405, 'method_not_allowed', 'Use GET for the health check.');
      return;
    }
    let databaseOk = true;
    try { db.prepare('SELECT 1').get(); } catch { databaseOk = false; }
    json(res, databaseOk ? 200 : 503, {
      ok: databaseOk,
      version: config.version,
      uptime: Math.round(process.uptime()),
      database: databaseOk ? 'ok' : 'error',
      upstream: upstream.configured,
      models: catalog.snapshot()?.length ?? 0,
    });
    return;
  }

  const staticAsset = assets.get(requestUrl.pathname);
  if (staticAsset !== undefined) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      errorJson(res, 405, 'method_not_allowed', 'Static assets are read-only.');
      return;
    }
    serveAsset(req, res, staticAsset);
    return;
  }

  if (requestUrl.pathname === '/') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      errorJson(res, 405, 'method_not_allowed', 'The dashboard is read-only.');
      return;
    }
    const bootstrap = await dashboardBootstrap(req);
    const locale = bootstrap.locale.code;
    const text = translator(bootstrap.locale.messages, localeMessages.get('en'));
    const page = renderShell({
      template: indexTemplate,
      locale,
      page: 'dashboard',
      title: 'DeepAI Gateway',
      session: bootstrap.session,
      bootstrap,
      text,
    });
    html(res, 200, page);
    return;
  }

  if (requestUrl.pathname === '/models') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      errorJson(res, 405, 'method_not_allowed', 'The catalogue page is read-only.');
      return;
    }
    await serveModels(res, req);
    return;
  }

  const wasHandled = await router.handle(req, res, requestUrl, { requestId });
  if (wasHandled) return;

  const isApiPath = requestUrl.pathname.startsWith('/v1/')
    || requestUrl.pathname.startsWith('/api/')
    || requestUrl.pathname.startsWith('/auth/');
  if (isApiPath) errorJson(res, 404, 'not_found', 'That endpoint does not exist.');
  else text(res, 404, 'Not found');
}

async function serveModels(res, req) {
  const locale = dashboardLocale(req.headers.cookie, req.headers['accept-language']);
  const text = translator(localeMessages.get(locale) ?? localeMessages.get('en'), localeMessages.get('en'));
  const session = currentSession(req);
  let models = [];
  let failure = null;
  try {
    const rows = await catalog.ensure();
    models = rows.map((model) => publicModel(model, catalog.fetchedAt));
  } catch (error) {
    failure = error?.code ?? 'upstream_error';
    logger.warn(`models page: ${error?.message ?? error}`);
  }
  const sessionData = sessionPayload(session, req);
  const bootstrap = {
    signedIn: session !== null,
    session: sessionData,
    locale: { code: locale, messages: localeMessages.get(locale) ?? localeMessages.get('en') },
  };
  const view = renderModelsView({
    models,
    locale,
    text,
    version: config.version,
    fetchedAt: catalog.fetchedAt,
    error: failure,
    signedIn: session !== null,
    usage: session === null ? null : monthlyModelUsage(db, session.user.id),
  });
  const page = renderShell({
    template: indexTemplate,
    locale,
    page: 'models',
    title: `${text('models.title')} · DeepAI Gateway`,
    session: sessionData,
    bootstrap,
    pills: models.map((model) => ({ id: model.id, name: model.display_name ?? model.name })),
    view,
    text,
  });
  html(res, failure === null ? 200 : 503, page);
}

async function dashboardBootstrap(req) {
  const session = currentSession(req);
  const locale = dashboardLocale(req.headers.cookie, req.headers['accept-language']);
  const data = panelBootstrap(db, catalog, config, upstream, session);
  data.session = sessionPayload(session, req);
  data.locale = { code: locale, messages: localeMessages.get(locale) ?? localeMessages.get('en') };
  return data;
}

function currentSession(req) {
  const session = sessionFromRequest(db, req, Date.now(), sessionCookieName(config.cookieSecure));
  if (session === null) return null;
  return accountAllowed(config, session.user.email) ? session : null;
}

function sessionPayload(session, req) {
  const callbackUrl = loopbackCallbackUrl(advertisedCallbackPort(Number(req.socket?.localPort) || config.port));
  const signedIn = session !== null;
  return {
    signedIn,
    user: signedIn ? session.user : null,
    expiresAt: signedIn ? session.expiresAt : null,
    callbackUrl,
    allowlist: config.auth.allowedAccounts.size > 0 || config.auth.allowedDomains.size > 0,
    upstreamConfigured: config.upstream.keys.length > 0 || session?.user.hasUpstreamKey === true,
    baseUrl: config.publicUrl,
    version: config.version,
  };
}

function versionAssets(markup, version) {
  return markup
    .replaceAll('/app.css', `/app.css?v=${version}`)
    .replaceAll('/app.js', `/app.js?v=${version}`)
    .replaceAll('/theme.js', `/theme.js?v=${version}`);
}


function maintain() {
  try {
    const expired = pruneExpired(db);
    const removed = pruneUsage(db, config.retention.usageDays, config.retention.usageMaxRows);
    optimize(db);
    if (expired.sessions > 0 || removed > 0) {
      logger.debug(`maintenance: ${expired.sessions} sessions, ${removed} usage rows`);
    }
  } catch (error) {
    logger.warn(`maintenance failed: ${error.message}`);
  }
}

maintain();
const maintenanceTimer = setInterval(maintain, 60 * 60_000);
maintenanceTimer.unref?.();


const boot = describeConfig(config);
logger.info(`DeepAI Gateway ${config.version}`);
logger.info(`listening on ${boot.listen}, public URL ${boot.publicUrl}`);
logger.info(`database ${boot.database}`);
const signInPolicy = boot.allowlist ? 'allowlist' : 'open';
logger.info(`upstream keys ${boot.upstreamKeys}, dashboard sign-in DeepAI callback, policy ${signInPolicy}`);

server.listen(config.port, config.host, () => {
  logger.info('ready');
});

server.on('error', (error) => {
  logger.error(`server error: ${error.message}`);
  process.exitCode = 1;
});

catalog.ensure()
  .then((models) => logger.info(`catalog ready: ${models.length} models`))
  .catch((error) => {
    if (error?.code === 'no_upstream_key') {
      logger.info('catalog waits for a DeepAI sign-in or DEEPAI_API_KEYS');
    } else {
      logger.warn(`catalog not ready: ${error.message}`);
    }
  });
catalog.start();

let closing = false;
let checkInTimer = null;

async function scheduleCheckIn() {
  let result;
  try {
    result = await upstream.checkIn();
  } catch (error) {
    logger.warn(`upstream check-in failed: ${error?.message ?? error}`);
    result = { ok: false, reason: 'error', seconds: 0 };
  }
  if (!result.ok && result.reason !== 'no-key') {
    logger.warn(`upstream check-in: ${result.reason}`);
  }
  if (closing) return;
  const lifetime = result.seconds > 0 ? result.seconds * 500 : 60_000;
  const delay = Math.min(30 * 60_000, Math.max(30_000, lifetime));
  checkInTimer = setTimeout(scheduleCheckIn, delay);
  checkInTimer.unref?.();
}

scheduleCheckIn();

function shutdown(signal) {
  clearTimeout(checkInTimer);
  if (closing) return;
  closing = true;
  logger.info(`${signal}: shutting down`);
  catalog.stop();
  clearInterval(maintenanceTimer);
  server.close(() => {
    cleanup();
  });
  server.closeIdleConnections?.();
  const force = setTimeout(() => {
    server.closeAllConnections?.();
    cleanup();
  }, 10_000);
  force.unref?.();
}

function cleanup() {
  try { db.close(); } catch {}
  transport.close().catch(() => {});
}

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (error) => {
  logger.error(`unhandled rejection: ${error?.stack ?? error}`);
});
