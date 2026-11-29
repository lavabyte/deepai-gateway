import assert from 'node:assert/strict';
import test from 'node:test';

import { isCrossOrigin } from '../src/http/origin.js';

function request(host, origin, site = 'same-origin', extra = {}) {
  return { headers: { host, origin, 'sec-fetch-site': site, ...extra } };
}

test('accepts the configured origin exactly', () => {
  const config = { publicUrl: 'https://gateway.example.com' };
  assert.equal(isCrossOrigin(request('gateway.example.com', 'https://gateway.example.com'), config), false);
  assert.equal(isCrossOrigin(request('gateway.example.com', 'https://evil.example.com'), config), true);
});

test('accepts the request host when PUBLIC_URL is loopback', () => {
  const config = { publicUrl: 'http://localhost:8787' };
  assert.equal(isCrossOrigin(request('192.168.1.5:8787', 'http://192.168.1.5:8787'), config), false);
  assert.equal(isCrossOrigin(request('localhost:8787', 'http://localhost:8787'), config), false);
  assert.equal(isCrossOrigin(request('[::1]:8787', 'http://[::1]:8787'), config), false);
  assert.equal(isCrossOrigin(request('gateway.example.com', 'https://gateway.example.com'), config), false);
  assert.equal(isCrossOrigin(request('evil.example:8787', 'http://evil.example:8787'), config), false);
  assert.equal(isCrossOrigin(request('192.168.1.5:8787', 'http://evil.example'), config), true);
});

test('accepts a forwarded host from a trusted proxy', () => {
  const config = { publicUrl: 'https://gateway.example.com', trustProxy: true };
  const forwarded = { 'x-forwarded-host': 'tunnel.example.com', 'x-forwarded-proto': 'https' };
  assert.equal(isCrossOrigin(request('127.0.0.1:8787', 'https://tunnel.example.com', 'same-origin', forwarded), config), false);
  assert.equal(isCrossOrigin(request('127.0.0.1:8787', 'https://evil.example.com', 'same-origin', forwarded), config), true);
});

test('rejects a browser-declared cross-site mutation', () => {
  const config = { publicUrl: 'http://localhost:8787' };
  assert.equal(isCrossOrigin(request('localhost:8787', 'http://localhost:8787', 'cross-site'), config), true);
});
