import { isIP } from 'node:net';

export function isCrossOrigin(req, config) {
  const site = req.headers['sec-fetch-site'];
  if (typeof site === 'string' && site !== 'same-origin' && site !== 'same-site' && site !== 'none') {
    return true;
  }
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || origin === '') return false;

  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return true;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;

  let configured;
  try {
    configured = new URL(config.publicUrl);
  } catch {
    return origin !== config.publicUrl;
  }

  if (!isLoopback(configured.hostname)) {
    if (origin === configured.origin) return false;
    if (config.trustProxy === true && requestHostMatches(parsed, firstHeader(req.headers['x-forwarded-host']))) return false;
    return true;
  }

  const host = req.headers.host;
  if (requestHostMatches(parsed, host)) return false;
  if (config.trustProxy === true && requestHostMatches(parsed, firstHeader(req.headers['x-forwarded-host']))) return false;
  if (typeof host !== 'string' || host === '') return origin !== configured.origin;
  const hostname = hostnameOf(host);
  if (hostname === '' || !isLocalHostname(hostname)) return origin !== configured.origin;
  return parsed.host.toLowerCase() !== host.toLowerCase();
}

function firstHeader(value) {
  if (typeof value !== 'string') return '';
  return value.split(',')[0].trim();
}

function requestHostMatches(parsed, host) {
  if (typeof host !== 'string' || host === '') return false;
  try {
    const request = new URL(`${parsed.protocol}//${host}`);
    return parsed.host === request.host;
  } catch {
    return false;
  }
}

function isLoopback(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

function hostnameOf(host) {
  try {
    return new URL(`http://${host}`).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

function isLocalHostname(hostname) {
  return hostname === 'localhost' || isIP(hostname) !== 0;
}
