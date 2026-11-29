import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advertisedCallbackPort, loopbackCallbackUrl, parseCallbackInput } from '../src/auth/routes.js';
import { accountAllowed, loadConfig } from '../src/config.js';

test('callback parser accepts pasted addresses and bare queries', () => {
  const address = 'http://127.0.0.1:8787/callback?code=abc123&state=deadbeef';
  assert.deepEqual(parseCallbackInput(address), { code: 'abc123', state: 'deadbeef' });
  assert.deepEqual(parseCallbackInput(`<${address}>`), { code: 'abc123', state: 'deadbeef' });
  assert.deepEqual(parseCallbackInput('?code=abc123&state=deadbeef'), { code: 'abc123', state: 'deadbeef' });
});

test('callback parser rejects incomplete or oversized input', () => {
  assert.equal(parseCallbackInput('http://127.0.0.1:8787/callback?code=abc123'), null);
  assert.equal(parseCallbackInput('http://127.0.0.1:8787/callback?state=deadbeef'), null);
  assert.equal(parseCallbackInput('not a callback'), null);
  assert.equal(parseCallbackInput(''), null);
  assert.equal(parseCallbackInput(undefined), null);
  assert.equal(parseCallbackInput(`?code=${'a'.repeat(5000)}&state=${'b'.repeat(64)}`), null);
});

test('callback port falls back to 8787 when the listener port is unsuitable', () => {
  assert.equal(advertisedCallbackPort(8787), 8787);
  assert.equal(advertisedCallbackPort(3000), 3000);
  assert.equal(advertisedCallbackPort(80), 8787);
  assert.equal(advertisedCallbackPort(0), 8787);
  assert.equal(advertisedCallbackPort(70000), 8787);
  assert.equal(loopbackCallbackUrl(3000), 'http://127.0.0.1:3000/callback');
});

test('domain allowlists match exactly one account domain', () => {
  const config = {
    auth: { allowedAccounts: new Set(), allowedDomains: new Set(['corp.com']), openSignups: false },
  };
  assert.equal(accountAllowed(config, 'alice@corp.com'), true);
  assert.equal(accountAllowed(config, 'alice@CORP.COM'), true);
  assert.equal(accountAllowed(config, 'alice@corp.com@evil.tld'), false);
  assert.equal(accountAllowed(config, 'alice@evil.tld'), false);
  assert.equal(accountAllowed(config, 'corp.com'), false);
  assert.equal(accountAllowed(config, 'alice @corp.com'), false);
});

test('the signup switch defaults to closed', () => {
  assert.equal(loadConfig({}).auth.openSignups, false);
  assert.equal(loadConfig({ AUTH_OPEN_SIGNUPS: '1' }).auth.openSignups, true);
});

test('sign-ups are closed unless an allowlist or the open flag allows them', () => {
  const closed = {
    auth: { allowedAccounts: new Set(), allowedDomains: new Set(), openSignups: false },
  };
  const open = {
    auth: { allowedAccounts: new Set(), allowedDomains: new Set(), openSignups: true },
  };
  assert.equal(accountAllowed(closed, 'alice@example.com'), false);
  assert.equal(accountAllowed(open, 'alice@example.com'), true);
  assert.equal(accountAllowed(open, '\u212Aate@example.com'), true);
});

test('allowlists do not accept Unicode case-fold lookalikes', () => {
  const config = {
    auth: { allowedAccounts: new Set(['kate@example.com']), allowedDomains: new Set(), openSignups: false },
  };
  assert.equal(accountAllowed(config, '\u212Aate@example.com'), false);
  assert.equal(accountAllowed(config, 'KATE@EXAMPLE.COM'), true);
});
