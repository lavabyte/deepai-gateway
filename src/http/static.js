import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../util.js';

const FILES = [
  ['/app.css', 'app.css', 'text/css; charset=utf-8'],
  ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
  ['/theme.js', 'theme.js', 'text/javascript; charset=utf-8'],
  ['/locales/en.json', 'locales/en.json', 'application/json; charset=utf-8'],
  ['/locales/pl.json', 'locales/pl.json', 'application/json; charset=utf-8'],
  ['/locales/de.json', 'locales/de.json', 'application/json; charset=utf-8'],
  ['/locales/es.json', 'locales/es.json', 'application/json; charset=utf-8'],
  ['/locales/hi.json', 'locales/hi.json', 'application/json; charset=utf-8'],
  ['/assets/login-tutorial.mp4', 'assets/login-tutorial.mp4', 'video/mp4'],
  ['/favicon.ico', 'favicon.ico', 'image/x-icon'],
  ['/icon-32.png', 'icon-32.png', 'image/png'],
  ['/icon-black-32.png', 'icon-black-32.png', 'image/png'],
  ['/icon.png', 'icon.png', 'image/png'],
  ['/icon-black.png', 'icon-black.png', 'image/png'],
];

export function loadAssets(root) {
  const assets = new Map();
  const digests = [];
  for (const [url, file, type] of FILES) {
    const body = readFileSync(join(root, 'public', file));
    const etag = `"${sha256(body).slice(0, 24)}"`;
    digests.push(etag);
    assets.set(url, { body, etag, type, immutable: !type.startsWith('application/json') });
  }
  const version = sha256(digests.join('')).slice(0, 10);
  return {
    version,
    paths: [...assets.keys()],
    get: (pathname) => assets.get(pathname),
  };
}

export function serveAsset(req, res, asset) {
  res.setHeader('Content-Type', asset.type);
  res.setHeader('ETag', asset.etag);
  res.setHeader('Cache-Control', asset.immutable
    ? 'public, max-age=31536000, immutable'
    : 'no-cache');
  if (req.headers['if-none-match'] === asset.etag) {
    res.statusCode = 304;
    res.end();
    return true;
  }
  res.statusCode = 200;
  res.setHeader('Content-Length', String(asset.body.length));
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(asset.body);
  }
  return true;
}
