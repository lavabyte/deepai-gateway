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

  if (!isLoopback(configured.hostname)) return origin !== configured.origin;

  const host = req.headers.host;
  if (typeof host !== 'string' || host === '') return origin !== configured.origin;
  const hostname = hostnameOf(host);
  if (hostname === '' || !isLocalHostname(hostname)) return origin !== configured.origin;
  return parsed.host.toLowerCase() !== host.toLowerCase();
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
