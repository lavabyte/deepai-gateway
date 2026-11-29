import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function integerSetting(env, name, fallback, min, max) {
  const rawValue = env[name];
  if (rawValue === undefined || String(rawValue).trim() === '') return fallback;
  const value = Number(rawValue);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function booleanSetting(env, name, fallback = false) {
  const rawValue = env[name];
  if (rawValue === undefined || String(rawValue).trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(rawValue).trim().toLowerCase());
}

function splitSettingList(value) {
  return String(value ?? '')
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

function emailAllowlist(value) {
  return new Set(splitSettingList(value).map((item) => item.toLowerCase()));
}

function domainAllowlist(value) {
  return new Set(splitSettingList(value).map((item) => item.toLowerCase().replace(/^@/, '')));
}

function normalizePublicUrl(value) {
  const rawValue = String(value ?? '').trim();
  const publicUrl = rawValue === '' ? '' : rawValue.replace(/\/+$/, '');
  if (publicUrl === '') return '';
  let parsedUrl;
  try {
    parsedUrl = new URL(publicUrl);
  } catch {
    throw new Error(`PUBLIC_URL is not an absolute URL: ${rawValue}`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('PUBLIC_URL must use http:// or https://');
  }
  if (parsedUrl.pathname !== '/' || parsedUrl.search !== '' || parsedUrl.hash !== '') {
    throw new Error('PUBLIC_URL must be an origin only, for example https://gateway.example.com');
  }
  return parsedUrl.origin;
}

function privateKey(env, inlineName, fileName) {
  const inline = env[inlineName];
  if (typeof inline === 'string' && inline.trim() !== '') {
    return inline.replace(/\\n/g, '\n');
  }
  const file = env[fileName];
  if (typeof file === 'string' && file.trim() !== '') {
    return readFileSync(file, 'utf8');
  }
  return '';
}

export function loadConfig(env = process.env) {
  const port = integerSetting(env, 'PORT', 8787, 0, 65535);
  const host = String(env.HOST ?? '').trim() || '0.0.0.0';
  const publicUrl = normalizePublicUrl(env.PUBLIC_URL) || `http://localhost:${port === 0 ? 8787 : port}`;
  const https = publicUrl.startsWith('https://');

  const keyFile = typeof env.DEEPAI_API_KEYS_FILE === 'string' && env.DEEPAI_API_KEYS_FILE.trim() !== ''
    ? env.DEEPAI_API_KEYS_FILE.trim()
    : '';
  const fileKeys = keyFile === '' ? [] : splitSettingList(readFileSync(keyFile, 'utf8'));
  const upstreamKeys = [...new Set([...splitSettingList(env.DEEPAI_API_KEYS), ...splitSettingList(env.DEEPAI_API_KEY), ...fileKeys])];

  const appleKey = privateKey(env, 'APPLE_PRIVATE_KEY', 'APPLE_PRIVATE_KEY_FILE');
  const google = {
    clientId: String(env.GOOGLE_CLIENT_ID ?? '').trim(),
    clientSecret: String(env.GOOGLE_CLIENT_SECRET ?? '').trim(),
  };
  const apple = {
    clientId: String(env.APPLE_CLIENT_ID ?? '').trim(),
    teamId: String(env.APPLE_TEAM_ID ?? '').trim(),
    keyId: String(env.APPLE_KEY_ID ?? '').trim(),
    privateKey: appleKey,
  };
  const providers = {
    google: google.clientId !== '' && google.clientSecret !== '',
    apple: apple.clientId !== '' && apple.teamId !== '' && apple.keyId !== '' && apple.privateKey !== '',
  };

  const allowedEmails = emailAllowlist(env.AUTH_ALLOWED_EMAILS);
  const allowedDomains = domainAllowlist(env.AUTH_ALLOWED_DOMAINS);
  const openSignups = booleanSetting(env, 'AUTH_OPEN_SIGNUPS', false);

  const origin = upstreamOrigin(env.DEEPAI_ORIGIN);
  const database = resolve(ROOT, String(env.DATABASE ?? '').trim() || join('data', 'gateway.db'));
  const bodyLimitMb = integerSetting(env, 'REQUEST_BODY_LIMIT_MB', 4, 1, 100);

  const config = {
    root: ROOT,
    port,
    host,
    publicUrl,
    https,
    trustProxy: booleanSetting(env, 'TRUST_PROXY', false),
    cookieSecure: https || booleanSetting(env, 'COOKIE_SECURE', false),
    database,
    bodyLimitBytes: bodyLimitMb * 1024 * 1024,
    logLevel: String(env.LOG_LEVEL ?? 'info').trim().toLowerCase(),
    logRequests: booleanSetting(env, 'LOG_REQUESTS', true),

    upstream: {
      origin,
      keys: upstreamKeys,
      laneVersion: /^\d{1,3}$/.test(String(env.DEEPAI_LANE_VERSION ?? '').trim())
        ? String(env.DEEPAI_LANE_VERSION).trim()
        : '7',
      machineId: String(env.DEEPAI_MACHINE_ID ?? '').trim(),
      proxy: String(env.OUTBOUND_PROXY ?? '').trim(),
      timeoutMs: integerSetting(env, 'DEEPAI_TIMEOUT_MS', 180_000, 5_000, 600_000),
      idleTimeoutMs: integerSetting(env, 'DEEPAI_IDLE_TIMEOUT_MS', 120_000, 10_000, 600_000),
      maxConcurrent: integerSetting(env, 'MAX_CONCURRENT', 16, 1, 256),
    },

    auth: {
      providers,
      google,
      apple,
      allowedEmails,
      allowedDomains,
      openSignups,
      sessionTtlMs: integerSetting(env, 'SESSION_TTL_DAYS', 30, 1, 365) * 86_400_000,
      loginAttempts: integerSetting(env, 'LOGIN_ATTEMPTS', 30, 1, 1_000),
      loginWindowMs: 15 * 60_000,
    },

    limits: {
      maxKeys: integerSetting(env, 'MAX_KEYS', 5, 1, 100),
      requestsPerMinute: integerSetting(env, 'RATE_LIMIT_PER_MIN', 0, 0, 100_000),
    },

    retention: {
      usageDays: integerSetting(env, 'USAGE_RETENTION_DAYS', 90, 0, 3_650),
      usageMaxRows: integerSetting(env, 'USAGE_MAX_ROWS', 250_000, 0, 10_000_000),
    },

    version: '2.0.0',
  };

  if (!['debug', 'info', 'warn', 'error', 'silent'].includes(config.logLevel)) {
    config.logLevel = 'info';
  }
  if (!providers.google && !providers.apple) {
    config.auth.warning = 'No OAuth provider is configured (Google or Apple).';
  }
  return Object.freeze(config);
}

function upstreamOrigin(raw) {
  const fallback = 'https://api.deepai.org';
  const value = String(raw ?? '').trim();
  if (value === '') return fallback;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('DEEPAI_ORIGIN must be an absolute http:// or https:// URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('DEEPAI_ORIGIN must be an absolute http:// or https:// URL.');
  }
  return parsed.origin;
}

export function emailAllowed(config, email, verified) {
  if (verified !== true) return false;
  if (typeof email !== 'string' || email === '') return false;
  const address = email.toLowerCase();
  const domain = address.includes('@') ? address.slice(address.lastIndexOf('@') + 1) : '';
  if (config.auth.allowedEmails.size > 0 && config.auth.allowedEmails.has(address)) return true;
  if (config.auth.allowedDomains.size > 0 && config.auth.allowedDomains.has(domain)) return true;
  if (config.auth.allowedEmails.size === 0 && config.auth.allowedDomains.size === 0) {
    return config.auth.openSignups === true;
  }
  return false;
}

export function describeConfig(config) {
  return {
    listen: `${config.host}:${config.port}`,
    publicUrl: config.publicUrl,
    database: config.database,
    upstreamKeys: config.upstream.keys.length,
    providers: Object.entries(config.auth.providers).filter(([, on]) => on).map(([name]) => name),
    openSignups: config.auth.openSignups,
    maxConcurrent: config.upstream.maxConcurrent,
    maxKeys: config.limits.maxKeys,
  };
}
