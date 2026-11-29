import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requestCookie } from '../src/http/cookie.js';

test('request cookies are decoded and selected by name', () => {
  const request = { headers: { cookie: 'theme=dark; dg_login=abc%20123; other=value' } };
  assert.equal(requestCookie(request, 'dg_login'), 'abc 123');
  assert.equal(requestCookie(request, 'missing'), undefined);
  assert.equal(requestCookie({ headers: {} }, 'dg_login'), undefined);
});

test('duplicate request cookies are rejected', () => {
  const request = { headers: { cookie: 'dg_login=one; dg_login=two' } };
  assert.equal(requestCookie(request, 'dg_login'), undefined);
});
