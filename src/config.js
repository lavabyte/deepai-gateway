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

function asciiLower(value) {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function accountAllowlist(value) {
  return new Set(splitSettingList(value).map(asciiLower));
}

function domainAllowlist(value) {
  return new Set(splitSettingList(value).map((item) => asciiLower(item).replace(/^@/, '')));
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

export function loadConfig(env = process.env) {
  const port = integerSetting(env, 'PORT', 8787, 0, 65535);
  const host = String(env.HOST ?? '').trim() || '0.0.0.0';
  const publicUrl = normalizePublicUrl(env.PUBLIC_URL) || `http://127.0.0.1:${port === 0 ? 8787 : port}`;
  const https = publicUrl.startsWith('https://');

  const keyFile = typeof env.DEEPAI_API_KEYS_FILE === 'string' && env.DEEPAI_API_KEYS_FILE.trim() !== ''
    ? env.DEEPAI_API_KEYS_FILE.trim()
    : '';
  const fileKeys = keyFile === '' ? [] : splitSettingList(readFileSync(keyFile, 'utf8'));
  const upstreamKeys = [...new Set([...splitSettingList(env.DEEPAI_API_KEYS), ...splitSettingList(env.DEEPAI_API_KEY), ...fileKeys])];

  const allowedAccounts = accountAllowlist(env.AUTH_ALLOWED_EMAILS);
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
      allowedAccounts,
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

    version: '2.1.1',
  };

  if (!['debug', 'info', 'warn', 'error', 'silent'].includes(config.logLevel)) {
    config.logLevel = 'info';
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

export function accountAllowed(config, account) {
  if (typeof account !== 'string') return false;
  const address = asciiLower(account.trim());
  if (address === '' || /[\s\u0000-\u001f\u007f]/.test(address)) return false;
  if (config.auth.allowedAccounts.size === 0 && config.auth.allowedDomains.size === 0) {
    return config.auth.openSignups === true;
  }
  if (config.auth.allowedAccounts.has(address)) return true;
  const parts = address.split('@');
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') return false;
  return config.auth.allowedDomains.has(parts[1]);
}

export function describeConfig(config) {
  return {
    listen: `${config.host}:${config.port}`,
    publicUrl: config.publicUrl,
    database: config.database,
    upstreamKeys: config.upstream.keys.length,
    allowlist: config.auth.allowedAccounts.size > 0 || config.auth.allowedDomains.size > 0,
    openSignups: config.auth.openSignups,
    maxConcurrent: config.upstream.maxConcurrent,
    maxKeys: config.limits.maxKeys,
  };
}
