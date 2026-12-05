/**
 * Offline test suite for the gateway.
 *
 * Everything runs against an in-memory database and a stubbed `fetch`, so no
 * DeepAI account or network access is required. Run with `npm test`.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDatabase } from '../src/db.js';
import {
  generateKey,
  hashKey,
  keyQuota,
  overLimit,
  publicKey,
  statusOf,
  totalKeyCount,
} from '../src/keys.js';
import { exportCsvRow, exportRows, keyUsage, record, startOfHour, summary, totals, windowStart } from '../src/usage.js';
import {
  SESSION_COOKIE,
  clearAccount,
  clearSessionCookie,
  createSession,
  destroySession,
  hashToken,
  listAccounts,
  readAccount,
  saveAccount,
  saveAllowance,
  sessionAccount,
  sessionCookie,
  tokenFromCookie,
} from '../src/store.js';
import { authenticate, keyFromRequest } from '../src/middleware/auth.js';
import {
  effortOf,
  openAIContext,
  openAIUsage,
  openAIToResponsesInput,
  stopSequences,
} from '../src/openai.js';
import { completionsUsage, responsesUsage } from '../src/deepai/wire.js';
import {
  CatalogUnavailable,
  REASONING_LEVELS,
  displayName,
  fetchCatalog,
  findModel,
  publicModel,
  rateLabel,
  resetCatalog,
  sortModelsByPrice,
} from '../src/deepai/catalog.js';
import { findEventEnd } from '../src/deepai/wire.js';
import {
  FALLBACK_PRICES,
  MODEL_SOURCES,
  buildPrices,
  estimateSavings,
  formatUsd,
  initPricing,
  isPriced,
  parsePrice,
  priceOf,
  priceUsage,
  pricingStatus,
  publicPrices,
  readCache,
  refreshPrices,
  resetPricing,
} from '../src/pricing.js';
/*
 * The client loads its strings from `public/locales/<code>.json`. A stub that answered
 * every unknown URL with `{ok:true}` would hand `t()` an object with no keys, so every
 * translated string would render as its key and the text assertions below would fail for
 * the wrong reason. The real files are served instead.
 */
const LOCALE_CODES = ['en', 'pl', 'de', 'es', 'hi'];
const LOCALE_PATH = (code) => new URL(`../public/locales/${code}.json`, import.meta.url);

/*
 * Loaded tolerantly: a missing file is skipped here rather than thrown, so one absent
 * translation cannot take the whole suite down with it. That it is missing is reported by
 * the locale check below, which is where a reader would look for it.
 */
const LOCALES = {};
for (const code of LOCALE_CODES) {
  try {
    LOCALES[code] = JSON.parse(readFileSync(LOCALE_PATH(code), 'utf8'));
  } catch {
    /* reported by the locale check */
  }
}

/** A `Response` carrying one language's strings, as the client would receive them. */
function localeResponse(code = 'en') {
  return new Response(JSON.stringify(LOCALES[code]), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
}

const results = [];
/**
 * Forget the kept model catalog.
 *
 * The catalog is now held in memory and refreshed on a schedule, so a case that stubs DeepAI
 * would otherwise be answered from the list an earlier case left behind. Each case starts
 * from nothing, which is also the state a freshly started gateway is in.
 */
function freshCatalog() {
  resetCatalog();
}

function check(name, fn) {
  freshCatalog();
  /*
   * A synchronous check cannot await an async test. The assertions inside still run, but
   * a failure becomes an unhandled rejection that kills the whole run - so instead of a
   * reported FAIL the author gets a crash and no results at all. That happened, which is
   * why this is loud rather than silent.
   */
  if (fn.constructor.name === 'AsyncFunction') {
    results.push(`  FAIL ${name}\n       an async test needs checkAsync(), not check()`);
    process.exitCode = 1;
    return;
  }
  try {
    fn();
    results.push(`  ok   ${name}`);
  } catch (error) {
    results.push(`  FAIL ${name}\n       ${error.message}`);
    process.exitCode = 1;
  }
}
async function checkAsync(name, fn) {
  freshCatalog();
  try {
    await fn();
    results.push(`  ok   ${name}`);
  } catch (error) {
    results.push(`  FAIL ${name}\n       ${error.message}`);
    process.exitCode = 1;
  }
}

/**
 * A DeepAI account key.
 *
 * These are UUIDs, not the `sk-` form this gateway mints for its own API, and the two are
 * easy to confuse - the mistake was made once already, in the sign-in field's placeholder.
 * Spelling the shape once here keeps every sign-in fixture from teaching the wrong one.
 *
 * Only the shape matters: nothing validates it, because DeepAI is the authority on which
 * keys exist.
 *
 * @param {number} n - any integer; the same one gives the same key.
 * @returns {string}
 */
const deepaiKey = (n) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

/**
 * Create an account plus a session for it and return the request headers that
 * authenticate as that user. The dashboard authenticates with a cookie, so every
 * HTTP check below needs one - exactly like a browser.
 */
function sessionFor(database, username, options = {}) {
  const apiKey = options.apiKey ?? `key-${username}`;
  saveAccount(database, { apiKey, username, isPro: options.isPro === true });
  const session = createSession(database, username);
  return {
    username,
    apiKey,
    token: session.token,
    cookie: `${SESSION_COOKIE}=${session.token}`,
    headers: { cookie: `${SESSION_COOKIE}=${session.token}` },
  };
}

/**
 * JSON request helper carrying one user's session cookie.
 *
 * A plain object `body` is serialized; a string is sent as-is. That matters:
 * `fetch` stringifies a plain object to "[object Object]", which the server would
 * reject as an invalid body without saying so clearly.
 */
function asUser(base, session) {
  return async (path, init = {}) => {
    const hasBody = init.body !== undefined;
    const body = hasBody && typeof init.body !== 'string' ? JSON.stringify(init.body) : init.body;
    const { anonymous = false, ...rest } = init;
    const headers = {
      ...(hasBody ? { 'content-type': 'application/json' } : {}),
      // `anonymous: true` models a browser after /api/logout cleared its cookie.
      ...(anonymous ? {} : session.headers),
      ...(rest.headers ?? {}),
    };
    const response = await fetch(`${base}${path}`, { ...rest, body, headers });
    const text = await response.text();
    let parsed;
    try {
      parsed = text === '' ? null : JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: response.status, body: parsed, headers: response.headers };
  };
}

/* ------------------------------------------------------------------- schema */

const db = openDatabase(':memory:');

check('schema creates the expected tables', () => {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
  for (const table of ['meta', 'accounts', 'sessions', 'api_keys', 'usage', 'settings', 'auth_events']) {
    assert.ok(names.includes(table), `missing table ${table}`);
  }
  // The pre-multi-user table must be gone, not merely unused.
  assert.ok(!names.includes('account'), 'the single-row account table must be dropped');
});

/* --------------------------------------------------------------------- keys */

check('generated keys look right and hash deterministically', () => {
  const key = generateKey();
  assert.match(key.plaintext, /^sk-[0-9a-f]{40}$/);
  assert.equal(key.prefix, key.plaintext.slice(0, 11));
  assert.equal(key.hash, hashKey(key.plaintext));
  assert.notEqual(generateKey().plaintext, key.plaintext);
});

check('overLimit covers both counters and unlimited keys', () => {
  const base = { limit_requests: 5, limit_tokens: 1000 };
  assert.equal(overLimit(base, { requests: 4, totalTokens: 999 }), false);
  assert.equal(overLimit(base, { requests: 5, totalTokens: 0 }), true);
  assert.equal(overLimit(base, { requests: 0, totalTokens: 1000 }), true);
  const unlimited = { limit_requests: null, limit_tokens: null };
  assert.equal(overLimit(unlimited, { requests: 9999, totalTokens: 9_999_999 }), false);
});

check('status reflects revocation, expiry and limits', () => {
  const now = Date.now();
  assert.equal(statusOf({ revoked_at: null, expires_at: null }, { requests: 0 }), 'active');
  assert.equal(statusOf({ revoked_at: now, expires_at: null }, { requests: 0 }), 'revoked');
  assert.equal(statusOf({ revoked_at: null, expires_at: now - 1000 }, { requests: 0 }), 'expired');
  assert.equal(statusOf({ revoked_at: null, expires_at: null, limit_requests: 1 }, { requests: 1 }), 'limited');
});

check('publicKey never leaks the hash', () => {
  const row = {
    id: 'key_1', name: 'test', prefix: 'sk-abcdefg', key_hash: 'deadbeef',
    created_at: 1, last_used_at: null, revoked_at: null, expires_at: null,
    limit_tokens: null, limit_requests: null, limit_window: 'month', allowed_models: '["a"]',
  };
  const view = publicKey(row, { requests: 0, totalTokens: 0 });
  assert.equal(view.key_hash, undefined);
  assert.deepEqual(view.allowedModels, ['a']);
  assert.equal(view.limitWindow, 'month');
});

check('parse of malformed allowed_models does not throw', () => {
  const view = publicKey({ id: 'x', name: 'n', prefix: 'p', allowed_models: 'not json', limit_window: 'day' });
  assert.deepEqual(view.allowedModels, []);
});

/* -------------------------------------------------------------------- usage */

check('token counts are stored disjoint and aggregated', () => {
  const key = generateKey();
  db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models)
              VALUES ('k1', 'first', ?, ?, ?, 'month', '[]')`).run(key.prefix, key.hash, Date.now());

  record(db, {
    keyId: 'k1', keyName: 'first', model: 'm-a', inputTokens: 100, outputTokens: 20,
    cacheReadTokens: 30, reasoningTokens: 5, totalTokens: 150, status: 200, ok: true,
  });
  record(db, {
    keyId: 'k1', keyName: 'first', model: 'm-b', inputTokens: 10, outputTokens: 5,
    totalTokens: 15, status: 500, ok: false, errorCode: 'PROVIDER_ERROR',
  });

  const all = summary(db);
  assert.equal(all.all.requests, 2);
  assert.equal(all.all.failedRequests, 1);
  assert.equal(all.all.totalTokens, 165);
  assert.equal(all.all.inputTokens, 110);
  assert.equal(all.all.cacheReadTokens, 30);
  assert.equal(all.all.reasoningTokens, 5);

  const models = all.modelsAll.map((model) => model.model);
  assert.deepEqual(models.sort(), ['m-a', 'm-b']);
  assert.equal(all.modelsAll.find((model) => model.model === 'm-a').requests, 1);

  const scoped = keyUsage(db, 'k1', 'month');
  assert.equal(scoped.requests, 2);
  assert.equal(scoped.totalTokens, 165);
});

check('windowStart separates day, month and total', () => {
  const now = new Date('2026-10-25T15:00:00').getTime();
  const day = new Date(windowStart('day', now));
  assert.equal(day.getHours(), 0);
  assert.equal(day.getDate(), 25);
  const month = new Date(windowStart('month', now));
  assert.equal(month.getDate(), 1);
  assert.equal(month.getMonth(), 9);
  assert.equal(windowStart('total', now), 0);
});

check('daily series has one bucket per day', () => {
  const days = summary(db).daily;
  assert.equal(days.length, 14);
  assert.equal(days.at(-1).tokens, 165);
});

/* ------------------------------------------------------------------ account */

check('accounts round-trip per username and never merge', () => {
  assert.equal(readAccount(db, 'nobody'), undefined);
  saveAccount(db, { apiKey: 'secret-key', username: 'tester', isPro: true });
  const account = readAccount(db, 'tester');
  assert.equal(account.apiKey, 'secret-key');
  assert.equal(account.username, 'tester');
  assert.equal(account.isPro, true);
  assert.equal(account.allowance, null);

  saveAllowance(db, 'tester', { balance: '49.5', granted: '50', refreshAt: '2026-10-26T15:07:00Z' });
  assert.equal(readAccount(db, 'tester').allowance.balance, '49.5');

  // A second DeepAI user is a second row: the first one is untouched.
  const second = saveAccount(db, { apiKey: 'other-key', username: 'other', isPro: false });
  assert.equal(second.created, true);
  assert.equal(readAccount(db, 'tester').apiKey, 'secret-key');
  assert.equal(readAccount(db, 'other').apiKey, 'other-key');
  assert.deepEqual(listAccounts(db).map((row) => row.username).sort(), ['other', 'tester']);

  // Signing in again replaces that user's key without adding a row.
  const again = saveAccount(db, { apiKey: 'rotated-key', username: 'tester', isPro: false });
  assert.equal(again.created, false);
  assert.equal(readAccount(db, 'tester').apiKey, 'rotated-key');
  assert.equal(listAccounts(db).length, 2);
  // ...and the cached allowance survives the key rotation.
  assert.equal(readAccount(db, 'tester').allowance.balance, '49.5');

  // Removal takes the account and its keys, and leaves other users alone.
  db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
              VALUES ('ktester', 'mine', 'sk-x', 'h-x', ?, 'unlimited', '[]', 'tester')`).run(Date.now());
  clearAccount(db, 'tester');
  assert.equal(readAccount(db, 'tester'), undefined);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE owner_username = 'tester'").get().n, 0);
  assert.notEqual(readAccount(db, 'other'), undefined);
});

check('sessions resolve to one account and expire', () => {
  const session = createSession(db, 'other');
  const found = sessionAccount(db, session.token);
  assert.equal(found.username, 'other');
  assert.equal(found.sessionId, session.id);
  // Only the hash is stored.
  const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(session.id);
  assert.equal(row.token_hash, hashToken(session.token));
  assert.ok(!JSON.stringify(row).includes(session.token), 'the plaintext token must not be stored');

  // An unknown token resolves to nothing rather than throwing.
  assert.equal(sessionAccount(db, 'not-a-token'), undefined);
  assert.equal(sessionAccount(db, undefined), undefined);

  // Destroying it makes the token useless.
  assert.equal(destroySession(db, session.token), true);
  assert.equal(sessionAccount(db, session.token), undefined);
  assert.equal(destroySession(db, session.token), false);

  // An expired session is refused and cleaned up.
  const short = createSession(db, 'other', { ttlMs: -1 });
  assert.equal(sessionAccount(db, short.token), undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id = ?').get(short.id).n, 0);

  /*
   * A session slides: using it moves the expiry, so it ends after the TTL of *idle* time
   * rather than that long after sign-in. Both the setting's own comment and the README
   * describe it that way, and a user who opens the dashboard daily expects to stay in.
   */
  const sliding = createSession(db, 'other', { ttlMs: 120_000 });
  const before = db.prepare('SELECT expires_at FROM sessions WHERE id = ?').get(sliding.id).expires_at;
  // Past the one-minute write throttle, still inside the session's life.
  const used = sessionAccount(db, sliding.token, Date.now() + 70_000);
  assert.equal(used?.username, 'other', 'still valid when used');
  const after = db.prepare('SELECT expires_at FROM sessions WHERE id = ?').get(sliding.id).expires_at;
  assert.ok(after > before, 'using a session must push its expiry out');
});

check('the session cookie parses and clears', () => {
  const expiresAt = Date.now() + 60_000;
  const cookie = sessionCookie('abc123', expiresAt);
  assert.match(cookie, /^deepai_gateway_session=abc123; /);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Path=\//);
  assert.ok(!/Secure/.test(cookie), 'Secure must be opt-in: localhost is plain HTTP');

  // The attribute parser ignores other cookies and matches by exact name.
  assert.equal(tokenFromCookie('a=1; deepai_gateway_session=abc123; b=2'), 'abc123');
  assert.equal(tokenFromCookie('deepai_gateway_session='), undefined);
  assert.equal(tokenFromCookie('other=abc123'), undefined);
  assert.equal(tokenFromCookie(undefined), undefined);

  // A trailing attribute must not be mistaken for part of the value.
  assert.equal(tokenFromCookie(cookie), 'abc123');
  assert.match(clearSessionCookie(), /^deepai_gateway_session=; /);
  assert.match(clearSessionCookie(), /1970/);
});

/* ------------------------------------------------------------------- auth */

check('key extraction accepts bearer and x-api-key', () => {
  assert.equal(keyFromRequest({ get: (name) => (name === 'authorization' ? 'Bearer sk-abc' : undefined) }), 'sk-abc');
  assert.equal(keyFromRequest({ get: (name) => (name === 'x-api-key' ? 'sk-xyz' : undefined) }), 'sk-xyz');
  assert.equal(keyFromRequest({ get: () => undefined }), undefined);
});

check('authenticate rejects a missing and an unknown key', () => {
  const middleware = authenticate(db);
  const run = (headers) => {
    let status;
    let body;
    const req = { get: (name) => headers[name], gatewayKey: undefined };
    const res = {
      status(code) { status = code; return this; },
      json(payload) { body = payload; return this; },
    };
    let passed = false;
    middleware(req, res, () => { passed = true; });
    return { status, body, passed };
  };
  assert.equal(run({}).status, 401);
  assert.equal(run({ authorization: 'Bearer nope' }).status, 401);
  assert.equal(run({ authorization: 'Bearer nope' }).body.error.code, 'invalid_api_key');
});

check('authenticate accepts a live key and rejects a revoked one', () => {
  const key = generateKey();
  db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models)
              VALUES ('k2', 'second', ?, ?, ?, 'month', '[]')`).run(key.prefix, key.hash, Date.now());
  const middleware = authenticate(db);

  const run = () => {
    const req = { get: (name) => (name === 'authorization' ? `Bearer ${key.plaintext}` : undefined) };
    const res = { status() { return this; }, json() { return this; } };
    let passed = false;
    middleware(req, res, () => { passed = true; });
    return { passed, key: req.gatewayKey };
  };

  assert.equal(run().passed, true);
  db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?').run(Date.now(), 'k2');
  assert.equal(run().passed, false);
});

check('authenticate enforces a request limit', () => {
  const key = generateKey();
  db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, limit_requests, allowed_models)
              VALUES ('k3', 'limited', ?, ?, ?, 'total', 1, '[]')`).run(key.prefix, key.hash, Date.now());
  const middleware = authenticate(db);
  const run = () => {
    let status;
    const req = { get: (name) => (name === 'authorization' ? `Bearer ${key.plaintext}` : undefined) };
    const res = { status(code) { status = code; return this; }, json() { return this; } };
    let passed = false;
    middleware(req, res, () => { passed = true; });
    return { passed, status };
  };
  assert.equal(run().passed, true);
  record(db, { keyId: 'k3', model: 'm', totalTokens: 1, ok: true });
  const blocked = run();
  assert.equal(blocked.passed, false);
  assert.equal(blocked.status, 429);
});

/* ----------------------------------------------------------------- openai */

check('stop sequences normalize from string and array', () => {
  assert.deepEqual(stopSequences('END'), ['END']);
  assert.deepEqual(stopSequences(['a', '', 'b']), ['a', 'b']);
  assert.deepEqual(stopSequences(undefined), []);
  assert.deepEqual(stopSequences(['1', '2', '3', '4', '5']), ['1', '2', '3', '4']);
});

check('effort mapping covers every harness id', () => {
  assert.equal(effortOf('off'), 'none');
  assert.equal(effortOf('max'), 'high');
  assert.equal(effortOf('medium'), 'medium');
  assert.equal(effortOf(undefined), undefined);
});

check('OpenAI usage re-inflates the prompt total', () => {
  const usage = openAIUsage({
    inputTokens: 50, outputTokens: 20, cacheReadTokens: 40,
    cacheWriteTokens: 10, reasoningTokens: 5, totalTokens: 120,
  });
  assert.equal(usage.prompt_tokens, 100);
  assert.equal(usage.completion_tokens, 20);
  assert.equal(usage.total_tokens, 120);
  assert.equal(usage.prompt_tokens_details.cached_tokens, 40);
  assert.equal(usage.completion_tokens_details.reasoning_tokens, 5);
  assert.equal(openAIUsage(undefined), undefined);
});

check('OpenAI context usage is real usage plus the window, never an estimate', () => {
  const context = openAIContext({
    inputTokens: 50, outputTokens: 20, cacheReadTokens: 40,
    cacheWriteTokens: 10, reasoningTokens: 5, totalTokens: 120,
  }, 1000);
  assert.equal(context.used_tokens, 120, 'prompt (100) plus this answer (20)');
  assert.equal(context.prompt_tokens, 100, 'cached input is part of the prompt, not extra');
  assert.equal(context.completion_tokens, 20);
  assert.equal(context.cached_tokens, 40);
  assert.equal(context.window_tokens, 1000);
  assert.equal(context.remaining_tokens, 880);
  assert.equal(context.used_percent, 12);
  assert.equal(openAIContext(undefined, 1000), undefined, 'no usage means no context, not zero');

  const unknownWindow = openAIContext(
    { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15 },
    undefined,
  );
  assert.equal(unknownWindow.used_tokens, 15);
  assert.equal('window_tokens' in unknownWindow, false, 'a missing window is not invented');
  assert.equal('used_percent' in unknownWindow, false);
});

check('OpenAI messages convert into Responses items', () => {
  const input = openAIToResponsesInput([
    { role: 'system', content: 'be brief' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'calling', tool_calls: [{ id: 'c1', function: { name: 'echo', arguments: '{"a":1}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
  ]);
  assert.equal(input[0].role, 'system');
  assert.equal(input.find((item) => item.type === 'function_call').call_id, 'c1');
  assert.equal(input.find((item) => item.type === 'function_call_output').output, 'ok');
  assert.equal(input.find((item) => item.type === 'message').content[0].type, 'output_text');
});

await checkAsync('Responses transport converts OpenAI messages exactly once', async () => {
  // Regression: the Responses transport used to convert OpenAI messages into
  // items and then convert that result again as if it were harness blocks,
  // which sent an empty `input` array upstream.
  const { streamResponsesCompletion } = await import('../src/deepai/client.js');

  const captured = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    captured.push({ url: String(url), body: JSON.parse(init.body) });
    const body = [
      'data: {"type":"response.output_text.delta","delta":"ok"}',
      'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":5,"output_tokens":1}}}',
      'data: [DONE]',
      '',
    ].join('\n\n');
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  try {
    const events = [];
    for await (const event of streamResponsesCompletion({
      apiKey: 'k',
      model: 'gpt-6-astra',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hello there' },
        { role: 'assistant', content: 'calling', tool_calls: [{ id: 'c1', function: { name: 'echo', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'ok' },
      ],
      tools: [{ type: 'function', function: { name: 'echo', parameters: { type: 'object' } } }],
    })) events.push(event);

    assert.equal(captured.length, 1);
    assert.ok(captured[0].url.endsWith('/deepai_code/responses'));
    const { input, tools } = captured[0].body;

    // The user turn must survive the round trip with its text intact.
    assert.ok(Array.isArray(input) && input.length >= 4, `input had ${input?.length} items`);
    assert.equal(input[0].role, 'system');
    assert.equal(input[0].content[0].text, 'be brief');
    assert.equal(input[1].content[0].text, 'hello there');
    assert.equal(input.find((item) => item.type === 'function_call').name, 'echo');
    assert.equal(input.find((item) => item.type === 'function_call_output').output, 'ok');

    // Tools must be flattened, not nested under `function`.
    assert.equal(tools[0].name, 'echo');
    assert.equal(tools[0].function, undefined);

    assert.equal(events.find((event) => event.type === 'text').text, 'ok');
    assert.deepEqual(events.find((event) => event.type === 'usage').usage, {
      inputTokens: 5, outputTokens: 1, totalTokens: 6,
      cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    });
    assert.equal(events.at(-1).reason, 'stop');
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* -------------------------------------------------------------- deepai wire */

check('completions usage subtracts cached input', () => {
  const usage = completionsUsage({
    prompt_tokens: 100, completion_tokens: 20,
    prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 10 },
    completion_tokens_details: { reasoning_tokens: 5 },
  });
  assert.deepEqual(usage, {
    inputTokens: 50, outputTokens: 20, totalTokens: 120,
    cacheReadTokens: 40, cacheWriteTokens: 10, reasoningTokens: 5,
  });
});

check('responses usage subtracts cached input', () => {
  const usage = responsesUsage({
    input_tokens: 30, output_tokens: 7,
    input_tokens_details: { cached_tokens: 10 },
    output_tokens_details: { reasoning_tokens: 3 },
  });
  assert.deepEqual(usage, {
    inputTokens: 20, outputTokens: 7, totalTokens: 37,
    cacheReadTokens: 10, cacheWriteTokens: 0, reasoningTokens: 3,
  });
});

/* ----------------------------------------------------------------- catalog */

/*
 * The catalog is read from DeepAI, so these use a provider payload rather than a list in the
 * source - which is the point: there is no list in the source any more.
 */
const CATALOG_PAYLOAD = {
  models: [
    { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', reasoning: true, input: ['text', 'image'],
      contextWindow: 1048576, maxTokens: 131072, premier: false, theosPerRequest: '0' },
    // Declares images and the backend refuses them anyway - the case the retry exists for.
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', reasoning: true, input: ['text', 'image'],
      contextWindow: 1048576, maxTokens: 131072, premier: false, theosPerRequest: '0' },
    { id: 'glm-5.3', name: 'GLM 5.3', reasoning: true, input: ['text'],
      contextWindow: 1048576, maxTokens: 131072, premier: true,
      theosPerRequest: '3' },
    { id: 'gpt-6-astra', name: 'GPT-6 Astra', reasoning: true, input: ['text', 'image'],
      contextWindow: 1048576, maxTokens: 128000, premier: true, api: 'openai-responses',
      theosPerRequest: '10' },
  ],
};

/** Read a catalog from a stubbed provider answer. */
async function catalogFrom(payload) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url).includes('deepai_code/models')
    ? new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
    : realFetch(url, init));
  try {
    return await fetchCatalog(AbortSignal.timeout(5_000));
  } finally {
    globalThis.fetch = realFetch;
  }
}

await checkAsync('the catalog is whatever DeepAI answers, and is never a copy in the source', async () => {
  const models = await catalogFrom(CATALOG_PAYLOAD);
  assert.equal(models.length, CATALOG_PAYLOAD.models.length,
    'every model the provider sends is kept');
  const ids = models.map((model) => model.id);
  assert.equal(new Set(ids).size, ids.length, 'and no id appears twice');
  for (const model of models) {
    assert.ok(model.contextWindow > 0);
    assert.ok(model.maxTokens > 0);
    // The price is per request, which is the only pricing DeepAI sends.
    assert.equal(typeof model.theosPerRequest, 'string');
  }
  // A model the provider adds later is served without a code change, which is the whole point.
  const added = await catalogFrom({
    models: [...CATALOG_PAYLOAD.models, { id: 'brand-new-1', name: 'Brand New', reasoning: true,
      input: ['text'], contextWindow: 8000, maxTokens: 1000, premier: false, theosPerRequest: '0' }],
  });
  assert.ok(added.some((model) => model.id === 'brand-new-1'), 'a new model needs no code change');
  /*
   * The window the catalog declares is passed through unchanged, because it is real.
   *
   * A revision here once clamped it to 63,000 on the strength of a synthetic probe: one
   * giant message of repeated filler collapsed at that size, so it looked like the wire's
   * limit. Real conversations then disproved the clamp - a live session through this very
   * gateway was served whole at 841,502 tokens, and the desktop app's provider at 1,033,848.
   * The probe's collapse is a property of massively repeated content in one message, not of
   * the wire; clamping on it made clients compact at a sixteenth of the window they had.
   */
  assert.equal(models[0].contextWindow, 1_048_576,
    'the declared window is served, not clamped to a synthetic probe');
  assert.equal(added.find((model) => model.id === 'brand-new-1').contextWindow, 8_000,
    'a smaller declared window is its own limit');


  // Malformed entries are dropped, not turned into half a model.
  const cleaned = await catalogFrom({
    models: [...CATALOG_PAYLOAD.models, { name: 'no id' }, null, { id: '' }],
  });
  assert.equal(cleaned.length, CATALOG_PAYLOAD.models.length, 'entries without a usable id are dropped');
});

await checkAsync('an unreachable catalog is an error, not an empty list', async () => {
  /*
   * The environment has a network, and this is the case where it is missing at the moment of
   * a call. It must be reported, never replaced with an empty catalog or an invented one:
   * a caller that asked for a model would be told it does not exist.
   */
  const realFetch = globalThis.fetch;
  const cases = [
    ['a transport failure', async () => { throw new Error('getaddrinfo ENOTFOUND api.deepai.org'); }],
    ['a refused request', async () => new Response('no', { status: 503 })],
    ['an answer that is not a catalog', async () => new Response('{"nope":true}', { status: 200, headers: { 'content-type': 'application/json' } })],
    ['an empty catalog', async () => new Response('{"models":[]}', { status: 200, headers: { 'content-type': 'application/json' } })],
  ];
  try {
    for (const [label, handler] of cases) {
      globalThis.fetch = handler;
      await assert.rejects(fetchCatalog(AbortSignal.timeout(5_000)),
        (error) => error instanceof CatalogUnavailable,
        `${label} must be a CatalogUnavailable`);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

await checkAsync('free models are labelled and Premium models are not', async () => {
  for (const model of await catalogFrom(CATALOG_PAYLOAD)) {
    if (model.premier) {
      assert.equal(displayName(model), model.name);
    } else {
      assert.equal(displayName(model), `${model.name} Free`);
    }
  }
});

await checkAsync('a paid model is labelled with the price DeepAI publishes', async () => {
  /*
   * The label is the catalog's own figure, in DeepAI's own terms - `~ 10 Credits / request` - with
   * the tilde because the provider says the charge depends on token usage and it does: a real
   * MiniMax M3 request cost 0.0082 Credits against a figure of 2. No derived unit stands here: what
   * a reader compares against is the number DeepAI prints.
   */
  const models = await catalogFrom(CATALOG_PAYLOAD);
  assert.equal(rateLabel(findModel(models, 'glm-5.3-flash')), 'Unmetered');
  assert.equal(rateLabel(findModel(models, 'glm-5.3')), '~ 3 Credits / request');
  assert.equal(rateLabel(findModel(models, 'gpt-6-astra')), '~ 10 Credits / request');
  assert.equal(findModel(models, 'does-not-exist'), undefined, 'and an unknown id is nothing');
  // A price DeepAI did not send is unknown, never zero - a paid model must not read as free.
  assert.equal(rateLabel({ id: 'x', theosPerRequest: undefined }), 'Unknown');
});

await checkAsync('the price equation doubles every five points and reproduces the measurements', async () => {
  const {
    COMPLETION_WEIGHT, CREDITS_PER_MILLION_AT_TEN, PRICE_DOUBLING_POINTS,
    creditsForUsage, creditsPerMillion, creditsPerMinute, creditsPerThousand, rateLabelFor,
    TOKENS_PER_MINUTE,
  } = await import('../src/deepai/pricing.js');

  assert.equal(COMPLETION_WEIGHT, 4, 'a completion token weighs four prompt tokens');
  assert.equal(PRICE_DOUBLING_POINTS, 5);
  assert.equal(CREDITS_PER_MILLION_AT_TEN, 214);

  // The equation itself: five points of price, twice the rate.
  assert.equal(creditsPerMillion(10), 214);
  assert.equal(creditsPerMillion(15), 428);
  assert.equal(creditsPerMillion(20), 856);
  assert.equal(creditsPerMillion(5), 107);
  assert.equal(creditsPerMillion(0), 0, 'a free model costs nothing');
  assert.equal(creditsPerMillion(undefined), null, 'and a missing price is unknown, not free');
  assert.equal(creditsPerMillion('10'), 214, 'the catalog sends the price as a string');

  /*
   * The measurements the equation was fitted to. Every tier was measured by reading the balance
   * before and after a request on fresh content; each must land within 10% of the equation, which
   * is the tolerance a future edit to the constant has to keep.
   */
  const measured = [
    [5, 103], [6, 129], [8, 163], [10, 216], [10, 216.8], [10, 215.9], [10, 205.8],
    [15, 434.7], [15, 435.5], [15, 395], [20, 869.1],
  ];
  for (const [price, seen] of measured) {
    const equation = creditsPerMillion(price);
    const error = Math.abs(equation / seen - 1);
    assert.ok(error < 0.10, `price ${price}: equation ${equation.toFixed(0)} vs measured ${seen} is ${(error * 100).toFixed(0)}% off`);
  }
  // Monotone: a more expensive tier can never be cheaper per token.
  for (let price = 1; price < 50; price += 1) {
    assert.ok(creditsPerMillion(price + 1) > creditsPerMillion(price), `price ${price} must cost less than ${price + 1}`);
  }

  // A request, priced: 200k prompt plus 50k completion is 400k weighted tokens.
  assert.equal(Math.round(creditsForUsage(10, 200_000, 50_000) * 10) / 10, 85.6);
  assert.equal(creditsForUsage(10, 0, 250_000), 214, 'a quarter of a million completion tokens weighs a million');
  /*
   * Checked against the one cheap request measured closely: MiniMax M3, 283 prompt and 18
   * completion tokens, which cost 0.0112 Credits. The equation extrapolates that tier high - it
   * was fitted on the tiers from 5 up, where a single request moves the balance enough to read -
   * so the check is that a small request costs thousandths and not the 2 the catalog implies,
   * which is the whole point of not printing the catalog figure.
   */
  const real = creditsForUsage(2, 283, 18);
  assert.ok(real > 0.005 && real < 0.05, `a small request costs thousandths, got ${real}`);
  assert.ok(real < 2 / 50, 'and nothing like the catalog figure');
  assert.equal(creditsForUsage(undefined, 1_000_000, 0), null);

  /*
   * The same rate in the units a reader gets: per thousand tokens, which a caller can multiply its
   * own count by, and per minute of generation, which is the unit the desktop app prices in and the
   * one the pages show.
   */
  assert.equal(creditsPerThousand(10), 0.214);
  assert.equal(creditsPerThousand(0), 0, 'a free model is still nothing per thousand tokens');
  assert.equal(creditsPerThousand(undefined), null);

  /*
   * The measured speed the minute is built from: two paid runs, both reading the balance before
   * and after - minimax-m3 at 2,730 tokens per minute, claude-sonnet-5-5 at 2,866. The constant is
   * their middle, and a test pins it so nobody can move the minute without re-measuring.
   */
  assert.equal(TOKENS_PER_MINUTE, 2_800);
  assert.ok(Math.abs(creditsPerMinute(10) - 214 * 2_800 / 1_000_000) < 1e-9, 'the minute is the token rate times the speed');
  assert.equal(creditsPerMinute(0), 0);
  assert.equal(creditsPerMinute(undefined), null);

  /*
   * What a reader sees: the rate unrounded, with the tilde that marks it as approximate. Rounding
   * to whole Credits was tried and rejected - it turned six of the sixteen paid tiers into `~0`,
   * a price list where most paid models read as free - so every tier has to keep its own number
   * here, and no paid tier may render as zero.
   */
  assert.equal(rateLabelFor(2), '~0.20 Credits / min', 'the cheapest paid tier is a fifth of a Credit a minute');
  assert.equal(rateLabelFor(3), '~0.23 Credits / min', 'and stays apart from the tier below it');
  assert.equal(rateLabelFor(5), '~0.30 Credits / min');
  assert.equal(rateLabelFor(8), '~0.45 Credits / min', 'adjacent cheap tiers stay apart');
  assert.equal(rateLabelFor(10), '~0.60 Credits / min', 'the price-10 group reads as six tenths');
  assert.equal(rateLabelFor(15), '~1.20 Credits / min');
  assert.equal(rateLabelFor(20), '~2.40 Credits / min');
  assert.equal(rateLabelFor(50), '~153.40 Credits / min', 'the top tier reads in whole Credits a minute');
  for (let price = 1; price <= 50; price += 1) {
    assert.ok(!rateLabelFor(price).includes('~0 '), `a paid tier at price ${price} must not read as zero`);
  }
});

/* ------------------------------------------------------------------- server */

/**
 * Answer the catalog read from a fixture, leaving everything else to `upstream`.
 *
 * The catalog is read with a DeepAI account key - lane 6 refuses an unauthenticated read - so
 * a case that let this read go upstream was testing DeepAI's authentication rather than this
 * gateway: it passed only while the catalog happened to be public. A route case installs this
 * so it is about the gateway, and offline.
 *
 * @param {(url: string, init: object) => Promise<Response>} [upstream] - defaults to the real fetch.
 * @returns {() => void} restores the real fetch.
 */
function stubCatalog(upstream, payload = CATALOG_PAYLOAD) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url).includes('deepai_code/models')
    ? new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
    : (upstream ?? realFetch)(url, init));
  return () => { globalThis.fetch = realFetch; };
}

await checkAsync('app mounts; /healthz is minimal and /v1/models requires a key', async () => {
  const { createApp } = await import('../server.js');
  const session = sessionFor(db, 'http-user');
  const app = createApp(db, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  // A key for this check, unrestricted, owned by the session's account.
  const key = generateKey();
  db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
              VALUES ('khttp', 'http', ?, ?, ?, 'unlimited', '[]', 'http-user')`)
    .run(key.prefix, key.hash, Date.now());

  try {
    const restore = stubCatalog();
    try {
      // /healthz is a liveness probe: unauthenticated, and it must not disclose
      // who is signed in, how many accounts exist, or their names.
      const health = await fetch(`${base}/healthz`).then((res) => res.json());
      assert.deepEqual(Object.keys(health).sort(), ['ok']);
      assert.equal(health.ok, true);

      // Without a key the catalog is refused.
      const anon = await fetch(`${base}/v1/models`);
      assert.equal(anon.status, 401);
      assert.equal((await anon.json()).error.code, 'missing_api_key');

      const models = await fetch(`${base}/v1/models`, {
        headers: { authorization: `Bearer ${key.plaintext}` },
      }).then((res) => res.json());
      assert.equal(models.object, 'list');
      assert.ok(models.data.length >= CATALOG_PAYLOAD.models.length);
      assert.ok(models.data.some((model) => model.id === 'deepseek-v4.1-flash'));

      const details = await fetch(`${base}/v1/models/details`, {
        headers: { authorization: `Bearer ${key.plaintext}` },
      }).then((res) => res.json());
      const free = details.data.find((model) => model.id === 'glm-5.3-flash');
      assert.equal(free.tier, 'free');
      assert.equal(details.data.find((model) => model.id === 'glm-5.3').tier, 'premium',
        'the details view calls the paid tier Premium too');
      assert.equal(free.displayName, 'GLM 5.3 Flash Free');
      assert.equal(free.context_window, 1_048_576, 'the details view publishes the catalog window');
      assert.equal(free.context_window_claimed, undefined, 'and no second number beside it');

      const unauthorized = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'glm-5.3-flash', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(unauthorized.status, 401);

      const unknown = await fetch(`${base}/v1/nope`);
      assert.equal(unknown.status, 404);
      assert.equal((await unknown.json()).error.code, 'not_found');
    } finally {
      restore();
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('/v1/messages speaks Anthropic: request shape in, Anthropic events out', async () => {
  /*
   * Anthropic clients (the Claude SDKs, Claude Code, most editors' BYO-key boxes) speak a
   * different dialect from OpenAI's. This checks the translation end to end against a
   * stubbed DeepAI stream: the system prompt and tool definitions reach upstream in the
   * OpenAI shape, and text, tool calls and usage come back as Anthropic content blocks and
   * events, so a client parses them without knowing DeepAI exists.
   */
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const { hashKey } = await import('../src/keys.js');
  saveAccount(fresh, { apiKey: 'k', username: 'anthropic-user', isPro: false });
  const plaintext = 'sk-' + 'a'.repeat(40);
  fresh.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
                 VALUES ('kanth', 'anthropic', 'sk-aaaa', ?, 1, 'unlimited', '[]', 'anthropic-user')`)
    .run(hashKey(plaintext));

  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const realFetch = globalThis.fetch;

  const sse = (chunks) => new Response(
    chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
  const catalog = () => new Response(JSON.stringify(CATALOG_PAYLOAD),
    { status: 200, headers: { 'content-type': 'application/json' } });

  /** Everything the gateway sent upstream, so the conversion can be read back. */
  const sent = [];
  const sessions = [];
  const answer = (chunks) => {
    globalThis.fetch = async (url, init = {}) => {
      if (String(url).includes('deepai_code/models')) return catalog();
      sent.push(JSON.parse(String(init.body ?? '{}')));
      sessions.push(String(init.headers?.['x-session-affinity'] ?? ''));
      return sse(chunks);
    };
  };

  const call = (body, headers = {}) => realFetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': plaintext, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  try {
    // --- A plain answer, non-streaming.
    answer([
      { choices: [{ index: 0, delta: { content: 'Hello from DeepAI.' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 4 } },
    ]);
    const plain = await call({
      model: 'deepseek-v4.1-flash',
      max_tokens: 64,
      system: 'You are terse.',
      messages: [{ role: 'user', content: 'Hello' }],
    });
    assert.equal(plain.status, 200, 'a valid request is answered');
    const message = await plain.json();
    assert.equal(message.type, 'message');
    assert.equal(message.role, 'assistant');
    assert.match(message.id, /^msg_/);
    assert.deepEqual(message.content, [{ type: 'text', text: 'Hello from DeepAI.' }]);
    assert.equal(message.stop_reason, 'end_turn');
    assert.equal(message.usage.input_tokens, 12);
    assert.equal(message.usage.output_tokens, 4);
    assert.equal(sent[0].messages[0].role, 'system', 'the system prompt becomes the first OpenAI message');
    assert.equal(sent[0].messages[0].content, 'You are terse.');
    assert.equal(sent[0].messages[1].content, 'Hello');
    assert.match(sessions[0], /^req_[0-9a-f-]{36}$/, 'each Anthropic call gets a fresh upstream cache key');

    // --- Tools in, a tool call out.
    sent.length = 0;
    answer([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get_weather', arguments: '{"city":' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ]);
    const tooled = await (await call({
      model: 'deepseek-v4.1-flash',
      max_tokens: 64,
      tools: [{ name: 'get_weather', description: 'Weather', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
      tool_choice: { type: 'auto' },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Weather in Paris?' }] }],
    })).json();
    assert.equal(sent[0].tools[0].function.name, 'get_weather', 'the tool becomes an OpenAI function');
    assert.equal(sent[0].tool_choice, 'auto', 'Anthropic {type:auto} becomes OpenAI auto');
    assert.notEqual(sessions[1], sessions[0], 'two Anthropic calls never share a cache key');
    assert.equal(tooled.stop_reason, 'tool_use');
    assert.deepEqual(tooled.content, [{ type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Paris' } }],
      'a streamed argument is reassembled into one input object');

    // --- A tool result comes back in as an OpenAI tool message.
    sent.length = 0;
    answer([{ choices: [{ index: 0, delta: { content: '18C' } }] }]);
    await call({
      model: 'deepseek-v4.1-flash',
      max_tokens: 64,
      messages: [
        { role: 'user', content: 'Weather in Paris?' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Paris' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: '18C' }] }] },
      ],
    });
    const converted = sent[0].messages;
    assert.equal(converted[1].tool_calls[0].id, 'call_1');
    assert.deepEqual(JSON.parse(converted[1].tool_calls[0].function.arguments), { city: 'Paris' });
    assert.equal(converted[2].role, 'tool', 'a tool_result becomes a tool message');
    assert.equal(converted[2].tool_call_id, 'call_1');
    assert.equal(converted[2].content, '18C');

    // --- Streaming: Anthropic's event sequence, including the tool block.
    sent.length = 0;
    answer([
      { choices: [{ index: 0, delta: { content: 'Hi' } }] },
      { choices: [{ index: 0, delta: { content: '!' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } },
    ]);
    const streamed = await call({
      model: 'deepseek-v4.1-flash',
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'Hello' }],
    });
    assert.equal(streamed.status, 200);
    assert.match(streamed.headers.get('content-type') ?? '', /text\/event-stream/);
    const events = (await streamed.text()).split('\n\n').filter(Boolean).map((frame) => {
      const [name, data] = frame.split('\n');
      return { event: name.replace('event: ', ''), data: JSON.parse(data.replace('data: ', '')) };
    });
    const order = events.map((item) => item.event);
    assert.equal(order[0], 'message_start', 'a stream opens with message_start');
    assert.equal(order.at(-1), 'message_stop', 'and closes with message_stop');
    assert.ok(order.includes('content_block_start') && order.includes('content_block_stop'));
    assert.ok(order.includes('content_block_delta'));
    const text = events
      .filter((item) => item.event === 'content_block_delta')
      .map((item) => item.data.delta.text)
      .join('');
    assert.equal(text, 'Hi!', 'the deltas reassemble into the answer');
    const delta = events.find((item) => item.event === 'message_delta');
    assert.equal(delta.data.delta.stop_reason, 'end_turn');
    assert.equal(delta.data.usage.output_tokens, 2, 'usage arrives on message_delta');

    // --- A tool call split across chunks becomes one Anthropic tool_use block.
    sent.length = 0;
    answer([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_2', function: { name: 'lookup', arguments: '{\"q\":' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '\"cat\"}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ]);
    const toolStream = await call({
      model: 'deepseek-v4.1-flash',
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'Look it up' }],
    });
    const toolEvents = (await toolStream.text()).split('\n\n').filter(Boolean).map((frame) => {
      const [name, data] = frame.split('\n');
      return { event: name.replace('event: ', ''), data: JSON.parse(data.replace('data: ', '')) };
    });
    const toolStart = toolEvents.find((item) => item.event === 'content_block_start' && item.data.content_block.type === 'tool_use');
    assert.ok(toolStart, 'a streamed tool call opens a tool_use block');
    assert.equal(toolStart.data.content_block.id, 'call_2');
    assert.equal(toolStart.data.content_block.name, 'lookup');
    const inputJson = toolEvents
      .filter((item) => item.event === 'content_block_delta' && item.data.delta.type === 'input_json_delta')
      .map((item) => item.data.delta.partial_json)
      .join('');
    assert.deepEqual(JSON.parse(inputJson), { q: 'cat' }, 'the argument deltas reassemble into the input');
    const toolDelta = toolEvents.find((item) => item.event === 'message_delta');
    assert.equal(toolDelta.data.delta.stop_reason, 'tool_use');

    // --- Extended thinking: budget in, effort out, thinking content back.
    sent.length = 0;
    answer([
      { choices: [{ index: 0, delta: { reasoning_content: 'First, ' } }] },
      { choices: [{ index: 0, delta: { reasoning_content: 'then.' } }] },
      { choices: [{ index: 0, delta: { content: '42' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 8, completion_tokens: 6 } },
    ]);
    const thought = await (await call({
      model: 'deepseek-v4.1-flash',
      max_tokens: 8192,
      thinking: { type: 'enabled', budget_tokens: 4096 },
      messages: [{ role: 'user', content: 'Think.' }],
    })).json();
    assert.equal(sent[0].reasoning_effort, 'medium', 'a 4k Anthropic budget becomes the medium effort');
    assert.deepEqual(thought.content, [
      { type: 'thinking', thinking: 'First, then.', signature: '' },
      { type: 'text', text: '42' },
    ], 'thinking is returned before the answer, not folded into it');

    // --- A thinking block replayed by the client becomes assistant reasoning_content.
    sent.length = 0;
    answer([{ choices: [{ index: 0, delta: { content: 'ok' } }] }]);
    await call({
      model: 'deepseek-v4.1-flash',
      max_tokens: 64,
      messages: [
        { role: 'user', content: 'Question' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Earlier thought.', signature: 'sig' },
            { type: 'text', text: 'Earlier answer.' },
          ],
        },
        { role: 'user', content: 'Again' },
      ],
    });
    assert.equal(sent[0].messages[1].reasoning_content, 'Earlier thought.',
      'assistant thinking is replayed for the upstream, which requires it');
    assert.equal(sent[0].messages[1].content, 'Earlier answer.');

    // --- Disabled thinking is the one spelling that asks for none.
    sent.length = 0;
    answer([{ choices: [{ index: 0, delta: { content: 'ok' } }] }]);
    await call({
      model: 'deepseek-v4.1-flash',
      max_tokens: 64,
      thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: 'No thinking.' }],
    });
    assert.equal(sent[0].reasoning_effort, 'none');

    // --- Streaming: the thinking block opens before the text block.
    sent.length = 0;
    answer([
      { choices: [{ index: 0, delta: { reasoning_content: 'I think, ' } }] },
      { choices: [{ index: 0, delta: { reasoning_content: 'therefore.' } }] },
      { choices: [{ index: 0, delta: { content: 'Yes.' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ]);
    const thoughtStream = await call({
      model: 'deepseek-v4.1-flash',
      max_tokens: 8192,
      stream: true,
      thinking: { type: 'enabled', budget_tokens: 2048 },
      messages: [{ role: 'user', content: 'Think out loud.' }],
    });
    const thoughtEvents = (await thoughtStream.text()).split('\n\n').filter(Boolean).map((frame) => {
      const [name, data] = frame.split('\n');
      return { event: name.replace('event: ', ''), data: JSON.parse(data.replace('data: ', '')) };
    });
    const thinkingStart = thoughtEvents.find((item) => item.event === 'content_block_start' && item.data.content_block.type === 'thinking');
    assert.ok(thinkingStart, 'a reasoning delta opens an Anthropic thinking block');
    assert.equal(thinkingStart.data.content_block.signature, '', 'the upstream signature is unknown, so the block carries an empty one');
    const thinkingText = thoughtEvents
      .filter((item) => item.event === 'content_block_delta' && item.data.delta.type === 'thinking_delta')
      .map((item) => item.data.delta.thinking)
      .join('');
    assert.equal(thinkingText, 'I think, therefore.', 'thinking deltas reassemble before the answer');
    const textStart = thoughtEvents.find((item) => item.event === 'content_block_start' && item.data.content_block.type === 'text');
    assert.ok(textStart.data.index > thinkingStart.data.index, 'the text block follows the thinking block');
    assert.equal(textStart.data.content_block.text, '');
    assert.equal(sent[0].reasoning_effort, 'medium', 'a 2k budget still maps to medium');

    // --- Bad input is refused in Anthropic's error shape, not OpenAI's.
    const noTokens = await call({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'x' }] });
    assert.equal(noTokens.status, 400);
    const error = await noTokens.json();
    assert.equal(error.type, 'error');
    assert.equal(error.error.type, 'invalid_request_error');
    assert.match(error.error.message, /max_tokens/);

    const unknownModel = await call({ model: 'no-such-model', max_tokens: 8, messages: [{ role: 'user', content: 'x' }] });
    assert.equal(unknownModel.status, 404);
    assert.equal((await unknownModel.json()).error.type, 'not_found_error');

    const image = await call({
      model: 'deepseek-v4.1-flash',
      max_tokens: 8,
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }] }],
    });
    assert.equal(image.status, 400);
    assert.equal((await image.json()).error.type, 'unsupported_content');

    // --- Every call lands in the usage table under its own endpoint name.
    const rows = fresh.prepare("SELECT endpoint, status FROM usage WHERE endpoint = 'messages'").all();
    assert.ok(rows.length >= 4, 'each call is recorded once');
    assert.ok(rows.some((row) => row.status === 200) && rows.some((row) => row.status !== 200));
  } finally {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  }
});
await checkAsync('a key keeps the model category it was created with', async () => {
/*
 * Asked for directly: a key can be pinned to a category - every free model, every paid model,
 * or an explicit list - and the category decides on every request. Free and paid follow the
 * catalog rather than a copy of it, so a model DeepAI publishes later is allowed the moment it
 * appears; a key made before this column existed keeps the list it already had.
 */
const db = openDatabase(':memory:');
const { createApp } = await import('../server.js');
const app = createApp(db, { log: () => {}, logRequests: false });
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

saveAccount(db, { apiKey: 'owner-deepai-key', username: 'category-user', isPro: false });
const plaintext = generateKey();
db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, models_restricted, model_category, owner_username)
VALUES ('kc', 'categorized', ?, ?, ?, 'unlimited', '[]', 1, 'free', 'category-user')`)
.run(plaintext.prefix, plaintext.hash, Date.now());

/*
 * A key the old build wrote has no category to read, and the column's default lands on `all`.
 * It was restricted, so it must keep its list instead of inheriting every model.
 */
const legacy = generateKey();
db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, models_restricted, owner_username)
VALUES ('kl', 'legacy', ?, ?, ?, 'unlimited', ?, 1, 'category-user')`)
.run(legacy.prefix, legacy.hash, Date.now(), JSON.stringify(['glm-5.3-flash']));

const restore = stubCatalog();
try {
const list = async (key) => (await fetch(`${base}/v1/models`, {
headers: { authorization: `Bearer ${key.plaintext}` },
})).json();

const free = (await list(plaintext)).data.map((model) => model.id).sort();
assert.deepEqual(free, CATALOG_PAYLOAD.models.filter((model) => model.premier !== true).map((model) => model.id).sort(),
'a free key sees every free model the catalog publishes');

const kept = (await list(legacy)).data.map((model) => model.id);
assert.deepEqual(kept, ['glm-5.3-flash'],
'a restricted key from the old build keeps its own list');

const row = db.prepare('SELECT model_category FROM api_keys WHERE id = ?').get('kc');
assert.equal(row.model_category, 'free');
} finally {
restore();
await new Promise((resolve) => server.close(resolve));
db.close();
}
});

await checkAsync('/v1/models only advertises the models a restricted key may use', async () => {
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  // A key needs an owning account to be usable at all: the account is what pays.
  saveAccount(fresh, { apiKey: 'owner-deepai-key', username: 'restricted-user', isPro: false });

  const allowed = ['glm-5.3-flash', 'deepseek-v4.1-flash'];
  const restricted = generateKey();
  fresh.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, models_restricted, owner_username)
                 VALUES ('kr', 'restricted', ?, ?, ?, 'unlimited', ?, 1, 'restricted-user')`)
    .run(restricted.prefix, restricted.hash, Date.now(), JSON.stringify(allowed));

  // A restricted key with nothing selected must see nothing at all.
  const empty = generateKey();
  fresh.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, models_restricted, owner_username)
                 VALUES ('ke', 'empty', ?, ?, ?, 'unlimited', '[]', 1, 'restricted-user')`)
    .run(empty.prefix, empty.hash, Date.now());

  try {
    const restore = stubCatalog();
    try {
      const visible = await fetch(`${base}/v1/models`, {
        headers: { authorization: `Bearer ${restricted.plaintext}` },
      }).then((res) => res.json());
      assert.deepEqual(visible.data.map((model) => model.id).sort(), [...allowed].sort());

      const none = await fetch(`${base}/v1/models`, {
        headers: { authorization: `Bearer ${empty.plaintext}` },
      }).then((res) => res.json());
      assert.equal(none.data.length, 0);

      /*
       * The dashboard no longer has a model endpoint at all: the catalog is drawn into a page
       * and into the key picker, so there is nothing here to consume as JSON. What it must not
       * do is leak the per-account usage to a caller without an identity, so the page shows the
       * usage column only for a session.
       */
      assert.equal((await fetch(`${base}/api/models`)).status, 404, 'no model endpoint is left');
      const anonymous = await fetch(`${base}/models`);
      assert.equal(anonymous.status, 200, 'the catalog page is public');
      const anonymousHtml = await anonymous.text();
      assert.ok(anonymousHtml.includes('deepseek-v4.1-flash'), 'and lists the models');
      assert.ok(!anonymousHtml.includes(`>${LOCALES.en['metric.used']}<`),
        'with no usage column for a signed-out visitor');
      const session = sessionFor(fresh, 'catalog-viewer');
      const dashboard = await asUser(base, session)('/models');
      assert.equal(dashboard.status, 200);
      assert.ok(String(dashboard.body).includes(`>${LOCALES.en['metric.used']}<`),
        'and one for a signed-in account');
      assert.ok(String(dashboard.body).includes('class="pill"'), 'the key picker comes with it');
    } finally {
      restore();
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('premium models are sorted by price everywhere the catalog is shown', async () => {
  /*
   * DeepAI does not promise an order. The API, the Models page and the key picker all read the
   * same kept list, so the price order is applied once at the edge rather than three times.
   * This payload is deliberately most-expensive-first: an endpoint that merely passed the
   * upstream order through would fail here.
   */
  const display = (id, name, premier, price, contextWindow = 100_000) => ({
    id, name, reasoning: true, input: ['text'], contextWindow,
    maxTokens: 8_000, premier, theosPerRequest: price,
  });
  const payload = {
    models: [
      display('free-large', 'Free Large', false, '0', 500_000),
      display('premium-costly', 'Premium Costly', true, '10', 1_000),
      display('free-small', 'Free Small', false, '0', 1_000),
      display('premium-cheap', 'Premium Cheap', true, '2', 500_000),
      display('premium-mystery', 'Premium Mystery', true, null, 1_000),
    ],
  };

  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  saveAccount(fresh, { apiKey: 'price-order-key', username: 'price-order-user', isPro: false });
  const key = generateKey();
  fresh.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
                 VALUES ('kp', 'price', ?, ?, ?, 'unlimited', '[]', 'price-order-user')`)
    .run(key.prefix, key.hash, Date.now());
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const restore = stubCatalog(undefined, payload);
    try {
      const api = await fetch(`${base}/v1/models`, {
        headers: { authorization: `Bearer ${key.plaintext}` },
      }).then((response) => response.json());
      assert.deepEqual(api.data.map((model) => model.id),
        ['free-large', 'free-small', 'premium-cheap', 'premium-costly', 'premium-mystery'],
        'the API keeps the free order DeepAI sent, then lists premium by price');
      assert.equal(api.data.find((model) => model.id === 'premium-cheap').tier, 'premium',
        'the public tier name is Premium');

      const page = await fetch(`${base}/models`).then((response) => response.text());
      assert.ok(page.indexOf('Free Large') < page.indexOf('Free Small'),
        'free models keep the upstream order even when context runs the other way');
      assert.ok(page.indexOf('Free Small') < page.indexOf('Premium Cheap')
        && page.indexOf('Premium Cheap') < page.indexOf('Premium Costly')
        && page.indexOf('Premium Costly') < page.indexOf('Premium Mystery'),
      'the Models page puts every paid model below the free ones, cheapest first, unknown last');
      assert.match(page, /class="cap cap--yes" role="img" aria-label="Yes"/,
        'a capability is a white tick, not the word Yes');
      assert.match(page, /class="cap cap--no" role="img" aria-label="No"/,
        'and a missing capability is a cross, not the word No');
      assert.ok(page.includes(`>${LOCALES.en['metric.cost']}<`),
        'the price column is called Cost');
      assert.ok(!page.includes('Credits / request'),
        'the sentence-long rate label is gone from the table');
      const costs = [...page.matchAll(/<td class="num tiny muted" title="[^"]*">([^<]*)<\/td>/g)]
        .map((match) => match[1]);
      assert.deepEqual(costs, ['0', '0', '2', '10', '-'],
        'the cell is only the number, free models cost zero, and an unknown price stays a dash');

      const polish = await fetch(`${base}/models`, { headers: { 'accept-language': 'pl' } })
        .then((response) => response.text());
      assert.ok(polish.includes(`>${LOCALES.pl['metric.cost']}<`),
        'a Polish visitor reads Koszt, not Cost');
      assert.ok(polish.includes(`aria-label="${LOCALES.pl['common.yes']}"`)
        && polish.includes(`aria-label="${LOCALES.pl['common.no']}"`),
        'and a screen reader hears Tak and Nie');

      const shell = await fetch(`${base}/`).then((response) => response.text());
      const template = /<template id="model-pills">([\s\S]*?)<\/template>/.exec(shell);
      assert.ok(template !== null, 'the shell carries the key picker');
      const pills = [...template[1].matchAll(/data-model="([^"]+)"/g)].map((match) => match[1]);
      assert.deepEqual(pills, ['free-large', 'free-small', 'premium-cheap', 'premium-costly', 'premium-mystery'],
        'and so does the key picker');
    } finally {
      restore();
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fresh.close();
  }
});

await checkAsync('a catalog that cannot be read is a page that says so, not a 5xx from a proxy', async () => {
  /*
   * The catalog read is authenticated with this deployment's DeepAI key, and DeepAI mints a fresh
   * key on every sign-in - so a stored one stops working on its own. The Models page has to say
   * that in the page: answering 502 left the browser with a status and no explanation, and a
   * proxy in front is free to replace a 5xx with its own HTML page, which is exactly how "the
   * models could not be read" arrived as "Unexpected non-JSON answer (HTTP 502)".
   */
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  saveAccount(fresh, { username: 'stale-key-user', apiKey: 'stale-deepai-key' });

  /*
   * The stub answers the catalog with a chosen status and hands every other request - the test
   * client's own - to the real fetch, so only the catalog read is faked.
   */
  const withCatalogStatus = (status) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => (String(url).includes('deepai_code/models')
      ? new Response(JSON.stringify({ error: { code: 'auth_required' } }),
        { status, headers: { 'content-type': 'application/json' } })
      : realFetch(url, init));
    return () => { globalThis.fetch = realFetch; };
  };

  try {
    for (const status of [401, 503]) {
      const restore = withCatalogStatus(status);
      try {
        const response = await fetch(`${base}/models`);
        const html = await response.text();
        assert.equal(response.status, 200,
          `HTTP ${status} upstream is reported in a page that loads, so no proxy substitutes its own`);
        assert.match(String(response.headers.get('content-type')), /text\/html/,
          'and it is still a page, so no proxy has a reason to draw its own');
        assert.ok(html.includes(LOCALES.en['models.unavailable']), 'which says what happened');
      } finally {
        restore();
      }
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('every dashboard document carries the models the key form picks from', async () => {
  /*
   * The key form has no catalog of its own - its pills are cloned out of the document, because
   * there is deliberately no model endpoint to ask. So the dashboard document has to carry
   * them, and it used to be only the models page that ever read the catalog: a visitor who
   * went straight to "create key" got an empty picker and a line saying the catalog was
   * unavailable, on a gateway whose catalog was fine.
   */
  const { createApp } = await import('../server.js');
  const fresh = openDatabase(':memory:');
  saveAccount(fresh, { apiKey: 'catalog-key', username: 'picker-user', isPro: true });
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const restore = stubCatalog();
    try {
      for (const path of ['/', '/keys']) {
        const html = await fetch(`${base}${path}`).then((res) => res.text());
        const template = /<template id="model-pills">([\s\S]*?)<\/template>/.exec(html);
        assert.ok(template !== null, `${path} has somewhere to put the picker`);
        const ids = [...template[1].matchAll(/data-model="([^"]+)"/g)].map((match) => match[1]);
        assert.equal(ids.join(','), CATALOG_PAYLOAD.models.map((model) => model.id).join(','),
          `${path} carries every model the key form can grant`);
        assert.match(template[1], /data-premier="true"/, 'with the tier each pill needs');

        /*
         * A pill with no name is a picker nobody can use, and that is how this shipped once: the
         * picker was drawn from catalog models, which carry `name`, while the field it read is
         * the label `publicModel` adds. The buttons arrived empty and the form looked broken on a
         * gateway whose catalog was perfect.
         */
        for (const [, label] of template[1].matchAll(/data-premier="(?:true|false)">([^<]*)<\/button>/g)) {
          assert.ok(label.trim() !== '', `${path} names the model on its pill`);
        }
        assert.match(template[1], />GLM 5\.3 Flash Free</,
          `${path} labels a free model exactly as the Models page does`);
      }
    } finally {
      restore();
    }

    /*
     * A catalog that cannot be read is not a page that cannot be served: the picker is empty
     * and the form says so, which is a truer answer than a 5xx from a proxy in front.
     */
    // A gateway that has never read the catalog, and whose key DeepAI refuses: the list kept
    // from the check above is exactly what a live one would still be serving, so drop it.
    resetCatalog();
    const realFetch = globalThis.fetch;
    const dead = () => { globalThis.fetch = realFetch; };
    globalThis.fetch = async (url, init) => (String(url).includes('deepai_code/models')
      ? new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } })
      : realFetch(url, init));
    try {
      const response = await fetch(`${base}/`);
      assert.equal(response.status, 200, 'the dashboard still loads');
      const html = await response.text();
      assert.equal(/data-model="/.test(html), false, 'with no models to offer');
    } finally {
      dead();
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fresh.close();
  }
});

await checkAsync('/ serves the dashboard shell and nothing else is browser-navigable', async () => {
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const root = await fetch(base, { redirect: 'manual' });
    assert.equal(root.status, 200);
    assert.match(root.headers.get('content-type'), /text\/html/);
    const shellHtml = await root.text();
    assert.match(shellHtml, /DeepAI Gateway/);

    /*
     * The shell names the address a DeepAI sign-in is redirected to, and it is this
     * deployment's own: the sign-in field shows it, so it has to follow the port the gateway
     * listens on rather than a default written into the client. It must also agree with the
     * address DeepAI is actually told to build, which is what `/login?json=1` reports.
     */
    const signIn = await (await fetch(`${base}/login?json=1`)).json();
    assert.ok(shellHtml.includes(`data-callback-url="${signIn.callbackUrl}"`),
      `the shell must carry the sign-in address DeepAI is told about (${signIn.callbackUrl})`);
    assert.ok(signIn.callbackUrl.endsWith(`:${port}/callback`),
      'and that address is this gateway port');
    assert.ok(shellHtml.includes('data-github-notice="1"'),
      'the shell opts the client into the project notice');

    /*
     * The notice has to be switchable off at the document, not only in the client: an
     * operator setting `GITHUB_NOTICE=0` should not ship the attribute that asks for it.
     */
    const quiet = createApp(fresh, { log: () => {}, logRequests: false, githubNotice: false });
    const quietServer = quiet.listen(0, '127.0.0.1');
    await new Promise((resolve) => quietServer.once('listening', resolve));
    try {
      const quietHtml = await fetch(`http://127.0.0.1:${quietServer.address().port}/`).then((response) => response.text());
      assert.ok(!quietHtml.includes('data-github-notice'),
        'GITHUB_NOTICE=0 must leave the notice out of the shell');
    } finally {
      await new Promise((resolve) => quietServer.close(resolve));
    }

    // A deep link must return the shell, not a bare 404 page.
    const deep = await fetch(`${base}/keys`);
    assert.equal(deep.status, 404);
    assert.match(await deep.text(), /DeepAI Gateway/);

    /*
     * The browser sign-in is gone, so nothing may answer on its routes any more. A
     * leftover that still did would be a route with no UI to reach it and no flow
     * behind it, which is exactly what this removal was for.
     */
    for (const path of ['/login', '/auth-callback', '/callback']) {
      const gone = await fetch(`${base}${path}`, { redirect: 'manual' });
      assert.ok(gone.status !== 200, `${path} must no longer serve a sign-in page`);
    }
    /*
     * The JSON endpoints of every retired route are gone too, and answer JSON rather than
     * HTML. `/api/login/complete` is the one that remains: it is how the pasted callback
     * address finishes the sign-in, and it is served.
     */
    /*
     * There is one way in. A key sign-in was tried and taken out again: it asked visitors to
     * open the DeepAI Code app and copy a credential out of it, which is a thing this gateway
     * exists to spare them, and no flow of this dashboard can require it.
     */
    for (const path of ['/api/login', '/api/login/key', '/api/login/profile', '/api/login/password',
      '/api/account/key', '/api/cancel-login']) {
      const gone = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(gone.status, 404, `${path} must be gone`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('the gateway refuses a sixth API key', async () => {
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const session = sessionFor(fresh, 'quota-user');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const call = asUser(base, session);

  try {
    const created = [];
    for (let index = 0; index < 5; index += 1) {
      const response = await call('/api/keys', {
        method: 'POST',
        body: { name: `key ${index}`, limitWindow: 'unlimited', modelsRestricted: false },
      });
      assert.equal(response.status, 201, `key ${index} should be created`);
      created.push(response.body.key);
    }
    assert.equal(created.length, 5);

    const sixth = await call('/api/keys', {
      method: 'POST',
      body: { name: 'key 6', limitWindow: 'unlimited', modelsRestricted: false },
    });
    assert.equal(sixth.status, 409);
    assert.equal(sixth.body.code, 'key_limit_reached');

    // The quota is reported so the UI can disable the button.
    const listed = await call('/api/keys');
    assert.equal(listed.body.quota.used, 5);
    assert.equal(listed.body.quota.max, 5);
    assert.equal(listed.body.quota.atLimit, true);

    // Revoking deletes the key outright: it stops working and frees its slot.
    const revoked = await call(`/api/keys/${created[0].id}/revoke`, { method: 'POST' });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.ok, true);
    assert.equal(revoked.body.revoked.id, created[0].id);

    const afterRevoke = await call('/api/keys');
    assert.equal(afterRevoke.body.quota.used, 4, 'revoking frees a slot');
    assert.ok(!afterRevoke.body.keys.some((k) => k.id === created[0].id), 'the key is gone from the list');

    // The revoked key no longer authenticates.
    const dead = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${created[0].plaintext}` } });
    assert.equal(dead.status, 401, 'a revoked key must stop working');

    // Its name is free again, and a new key fits in the freed slot.
    const replacement = await call('/api/keys', {
      method: 'POST',
      body: { name: `key 0`, limitWindow: 'unlimited', modelsRestricted: false },
    });
    assert.equal(replacement.status, 201, 'the name and the slot are both reusable');

    // At the cap again, a new key is refused with a note to revoke.
    const full = await call('/api/keys', { method: 'POST', body: { name: 'over' } });
    assert.equal(full.status, 409);
    assert.equal(full.body.code, 'key_limit_reached');
    assert.match(full.body.error, /Revoke one/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('an expired key is kept, refuses requests, and can be revived', async () => {
  /*
   * Expiry is not deletion. The row stays so the dashboard can say when the key ended and what
   * it spent, and it still occupies a slot: a deployment that wants the slot back either extends
   * the key or revokes it, which is the one destructive action. The alternative - quietly deleting
   * the row on the next listing - would erase that history without asking.
   */
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const session = sessionFor(fresh, 'expiry-user');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const call = asUser(base, session);

  try {
    const created = await call('/api/keys', {
      method: 'POST',
      body: {
        name: 'old key',
        limitWindow: 'unlimited',
        modelsRestricted: false,
        expiresAt: Date.now() - 60_000,
      },
    });
    assert.equal(created.status, 201, 'a past expiry is accepted and makes an expired key');
    const key = created.body.key;
    assert.equal(key.status, 'expired');
    assert.ok(key.expiresAt < Date.now());

    const listed = await call('/api/keys');
    assert.ok(listed.body.keys.some((row) => row.id === key.id), 'the expired key is still listed');
    assert.equal(listed.body.quota.used, 1, 'and still holds its slot until it is revoked');

    const refused = await fetch(`${base}/v1/models`, {
      headers: { authorization: `Bearer ${created.body.plaintext}` },
    });
    assert.equal(refused.status, 401, 'an expired key does not authenticate');
    const refusal = await refused.json();
    assert.equal(refusal.error.code, 'key_expired');

    // Extending the date revives the same key; nothing has to be recreated.
    const revived = await call(`/api/keys/${key.id}`, {
      method: 'PATCH',
      body: { expiresAt: Date.now() + 60_000 },
    });
    assert.equal(revived.status, 200);
    assert.equal(revived.body.key.status, 'active');
    assert.ok(revived.body.key.expiresAt > Date.now());

    const after = await call('/api/keys');
    assert.equal(after.body.quota.used, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('the activity trail records key and setting changes', async () => {
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const session = sessionFor(fresh, 'activity-user', { apiKey: 'activity-upstream' });
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const call = asUser(`http://127.0.0.1:${port}`, session);

  try {
    const created = await call('/api/keys', {
      method: 'POST',
      body: { name: 'audit-key', limitWindow: 'unlimited', modelsRestricted: false },
    });
    assert.equal(created.status, 201);

    const renamed = await call(`/api/keys/${created.body.key.id}`, {
      method: 'PATCH',
      body: { name: 'renamed-key' },
    });
    assert.equal(renamed.status, 200);

    const revoked = await call(`/api/keys/${created.body.key.id}/revoke`, { method: 'POST' });
    assert.equal(revoked.status, 200);

    const setting = await call('/api/settings/default-model', {
      method: 'POST',
      body: { model: 'glm-5.3-flash' },
    });
    assert.equal(setting.status, 200);

    const exported = await call('/api/usage/export?range=all&format=json');
    assert.equal(exported.status, 200);
    assert.equal(exported.body.range, 'all');

    const trail = await call('/api/account/events?limit=50');
    assert.equal(trail.status, 200);
    const events = trail.body.events;
    // Newest first, and every action leaves exactly one line.
    assert.deepEqual(
      events.slice(0, 5).map((event) => event.event),
      ['usage.export', 'settings.defaultModel', 'key.revoke', 'key.update', 'key.create'],
    );
    assert.equal(events.find((event) => event.event === 'key.create').detail, 'audit-key');
    assert.equal(events.find((event) => event.event === 'key.update').detail, 'renamed-key');
    assert.equal(events.find((event) => event.event === 'key.revoke').detail, 'renamed-key');
    assert.equal(events.find((event) => event.event === 'settings.defaultModel').detail, 'glm-5.3-flash');

    // Removing the account is its own event, not a second logout.
    const removed = await call('/api/account/forget', { method: 'POST' });
    assert.equal(removed.status, 200);
    const { recentAuthEvents } = await import('../src/store.js');
    const afterRemoval = recentAuthEvents(fresh, 50, 'activity-user');
    assert.equal(afterRemoval[0].event, 'account.remove');
    assert.equal(afterRemoval[0].detail, 'account removed');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('the dashboard returns account, keys, usage and events in one response', async () => {
  /*
   * The overview used to need six requests before it could paint. This endpoint is the one
   * that replaced them, so it has to carry every piece the page reads - and carry nothing
   * for a browser that is not signed in.
   */
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const session = sessionFor(fresh, 'dashboard-user', { apiKey: 'dashboard-deepai-key' });
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const call = asUser(`http://127.0.0.1:${port}`, session);

  try {
    const created = await call('/api/keys', {
      method: 'POST',
      body: { name: 'dashboard-key', limitWindow: 'unlimited', modelsRestricted: false },
    });
    assert.equal(created.status, 201);

    const dashboard = await call('/api/dashboard');
    assert.equal(dashboard.status, 200);
    assert.equal(dashboard.body.account.signedIn, true);
    assert.equal(dashboard.body.account.username, 'dashboard-user');
    assert.equal(dashboard.body.refreshIssue, null);
    assert.equal(dashboard.body.keys.length, 1);
    assert.equal(dashboard.body.keys[0].name, 'dashboard-key');
    assert.equal(dashboard.body.quota.used, 1);
    for (const field of ['today', 'month', 'all', 'daily', 'modelsMonth']) {
      assert.ok(field in dashboard.body.usage, `the payload carries ${field}`);
    }
    assert.ok(Array.isArray(dashboard.body.recent), 'recent requests arrive with it');
    assert.ok(Array.isArray(dashboard.body.events), 'and so does the activity trail');
    assert.ok(dashboard.body.events.some((event) => event.event === 'key.create'),
      'including the key that was just created');

    const anonymous = await call('/api/dashboard', { anonymous: true });
    assert.equal(anonymous.status, 200, 'a signed-out browser can still load the log-in screen');
    assert.equal(anonymous.body.account.signedIn, false);
    assert.ok(!('keys' in anonymous.body), 'but no account data is sent to it');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('a key records its DeepAI owner and unrestricted keys allow everything', async () => {
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const session = sessionFor(fresh, 'owner-user', { apiKey: 'owner-key' });
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const call = asUser(base, session);

  try {
    const response = await call('/api/keys', {
      method: 'POST',
      body: { name: 'owned', limitWindow: 'unlimited', modelsRestricted: false },
    });
    const key = response.body.key;
    assert.equal(key.owner, 'owner-user');
    assert.equal(key.modelsRestricted, false);

    const row = fresh.prepare('SELECT owner_username, owner_key_hash FROM api_keys WHERE id = ?').get(key.id);
    assert.equal(row.owner_username, 'owner-user');
    assert.equal(row.owner_key_hash, hashKey('owner-key'));

    // Logging out ends this browser's session but leaves the account and its key
    // stored, so another signed-in browser keeps working.
    const logout = await call('/api/logout', { method: 'POST' });
    assert.equal(logout.status, 200);
    assert.match(String(logout.headers.get('set-cookie')), /deepai_gateway_session=;/);
    // The browser no longer has a session, so it must send no cookie at all.
    const account = await call('/api/account', { anonymous: true });
    assert.equal(account.body.signedIn, false, 'the cookie no longer resolves to an account');
    assert.equal((await call('/api/keys', { anonymous: true })).status, 401, 'keys are per account');
    assert.notEqual(readAccount(fresh, 'owner-user'), undefined, 'the account row survives a logout');
    assert.equal(destroySession(fresh, session.token), false, 'the session was already destroyed');

    // Signing in again from a browser restores the same keys.
    const again = sessionFor(fresh, 'owner-user', { apiKey: 'owner-key' });
    const still = await asUser(base, again)('/api/keys');
    assert.equal(still.body.keys.length, 1);
    assert.equal(still.body.keys[0].owner, 'owner-user');

    // Sign-out is recorded in the audit trail.
    const events = await asUser(base, again)('/api/account/events');
    assert.ok(events.body.events.some((event) => event.event === 'logout'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('unlimited keys ignore token and request limits', async () => {
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const session = sessionFor(fresh, 'limits-user');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const call = asUser(base, session);

  try {
    const created = await call('/api/keys', {
      method: 'POST',
      // Limits are supplied but the window is unlimited, so they must be dropped.
      body: { name: 'unlimited', limitWindow: 'unlimited', limitTokens: 5, limitRequests: 1 },
    });
    assert.equal(created.body.key.limitTokens, null);
    assert.equal(created.body.key.limitRequests, null);
    assert.equal(created.body.key.limitWindow, 'unlimited');

    // A monthly window keeps the supplied limits.
    const monthly = await call('/api/keys', {
      method: 'POST',
      body: { name: 'monthly', limitWindow: 'month', limitTokens: 1000, limitRequests: 10 },
    });
    assert.equal(monthly.body.key.limitTokens, 1000);
    assert.equal(monthly.body.key.limitRequests, 10);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('a signed-out gateway refuses completions with 503', async () => {
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();

  // A key whose owning DeepAI account is not signed in. Its owner is named so
  // the error can say whose account is missing.
  const key = generateKey();
  fresh.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
                 VALUES ('kx', 'temp', ?, ?, ?, 'month', '[]', 'gone-user')`).run(key.prefix, key.hash, Date.now());

  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key.plaintext}` },
      body: JSON.stringify({ model: 'glm-5.3-flash', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(response.status, 503);
    const failure = await response.json();
    assert.equal(failure.error.code, 'deepai_signed_out');
    // The message names the account so the operator knows where to log in.
    assert.match(failure.error.message, /gone-user/);

    // An ownerless key cannot resolve an account at all, and says so.
    const orphan = generateKey();
    fresh.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
                   VALUES ('ko', 'orphan', ?, ?, ?, 'month', '[]', '')`).run(orphan.prefix, orphan.hash, Date.now());
    const orphaned = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${orphan.plaintext}` },
      body: JSON.stringify({ model: 'glm-5.3-flash', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(orphaned.status, 503);
    assert.match((await orphaned.json()).error.message, /no DeepAI account/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

/* ------------------------------------------------------- v1 model payload */

await checkAsync('/v1/models carries modalities, reasoning levels and names', async () => {
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();

  const key = generateKey();
  fresh.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models)
                 VALUES ('kv', 'v', ?, ?, ?, 'unlimited', '[]')`).run(key.prefix, key.hash, Date.now());

  // The route reads the catalog from DeepAI, so the provider answer is what it gets.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url).includes('deepai_code/models')
    ? new Response(JSON.stringify(CATALOG_PAYLOAD), { status: 200, headers: { 'content-type': 'application/json' } })
    : realFetch(url, init));
  try {
    const response = await realFetch(`http://127.0.0.1:${port}/v1/models`, {
      headers: { authorization: `Bearer ${key.plaintext}` },
    });
    const rawBody = await response.text();
    assert.equal(response.status, 200, `the route answered: ${rawBody.slice(0, 200)}`);
    const payload = JSON.parse(rawBody);

    const free = payload.data.find((model) => model.id === 'glm-5.3-flash');
    assert.equal(free.display_name, 'GLM 5.3 Flash Free');
    assert.equal(free.name, 'GLM 5.3 Flash');
    assert.equal(free.tier, 'free');
    assert.equal(free.premier, false);
    assert.deepEqual(free.input_modalities, ['text', 'image']);
    assert.deepEqual(free.output_modalities, ['text']);
    assert.deepEqual(free.reasoning_levels, ['none', 'low', 'medium', 'high']);
    /*
     * The window published is the one in DeepAI's catalog for this model. It is what the desktop
     * app reads out of the same catalog and compacts against (`contextWindow - reserveTokens`),
     * and it is what this gateway serves. There is no local 320,000 fallback and no separately
     * advertised byte wall: a harness should compact against the same number the app does.
     */
    assert.equal(free.context_window, 1_048_576, 'the window is the catalog\'s own');
    assert.equal(free.context_window_claimed, undefined, 'and there is no second number beside it');
    assert.equal(free.prompt_limit_bytes, undefined, 'no separately enforced byte wall is advertised');
    assert.ok(free.max_output_tokens > 0);
    assert.equal(free.credits_per_request, '0');
    assert.equal(free.rate_label, 'Unmetered');
    assert.ok(free.description.includes('Free tier'));

    /*
     * A text-only model is the one the payload declares as such. The old test named
     * `solar-mini-4`, which only existed because the gateway carried its own model list -
     * that list is gone, so the assertion has to name a model DeepAI actually sent.
     */
    const textOnly = payload.data.find((model) => model.id === 'glm-5.3');
    assert.deepEqual(textOnly.input_modalities, ['text']);

    const premier = payload.data.find((model) => model.id === 'glm-5.3');
    assert.equal(premier.tier, 'premium', 'the public tier name is Premium');
    assert.equal(premier.rate_label, '~ 3 Credits / request');
    assert.equal(Math.round(premier.credits_per_thousand_tokens * 1000), 81, 'and the rate itself rides along');
    assert.equal(premier.credits_per_request, '3', 'next to the list figure per request');
    assert.deepEqual(
      payload.data.filter((model) => model.premier).map((model) => model.id),
      ['glm-5.3', 'gpt-6-astra'],
      'the premium list runs cheapest first',
    );
  } finally {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('publicModel reports the price DeepAI charges, and the levels it exposes', async () => {
  /*
   * DeepAI bills per request now. The thinking levels are still listed - a model that
   * reasons exposes them - but they no longer carry a rate of their own, and inventing one
   * would put a number on the page that DeepAI never sent.
   */
  const models = await catalogFrom(CATALOG_PAYLOAD);
  const model = publicModel(findModel(models, 'glm-5.3'));
  assert.equal(model.reasoningLevels.length, REASONING_LEVELS.length);
  assert.equal(model.reasoningLevels.find((level) => level.id === 'high').name, 'High');
  assert.ok(!('creditsPerSecond' in model), 'no per-second rate is invented');
  assert.equal(model.theosPerRequest, '3');
  assert.equal(model.rateLabel, '~ 3 Credits / request', 'the catalog figure, as DeepAI publishes it');
  assert.equal(rateLabel({ theosPerRequest: null }), 'Unknown',
    'a missing price is unknown, not free');
  assert.equal(rateLabel({ theosPerRequest: '   ' }), 'Unknown',
    'an empty price is unknown too, not zero');

  const free = publicModel(findModel(models, 'glm-5.3-flash'));
  assert.equal(free.rateLabel, 'Unmetered');
  assert.match(free.description, /Free tier/, 'the description is built from what DeepAI sent');
  assert.match(model.description, /Premium tier/, 'the paid tier is called Premium, not Premier');
  assert.doesNotMatch(model.description, /Premier/, 'the old name is gone from the published description');
});

check('premium models are ordered by the price DeepAI publishes', () => {
  const sorted = sortModelsByPrice([
    { id: 'expensive', premier: true, theosPerRequest: '10' },
    { id: 'free', premier: false, theosPerRequest: '0' },
    { id: 'unknown', premier: true },
    { id: 'null-price', premier: true, theosPerRequest: null },
    { id: 'cheap', premier: true, theosPerRequest: '2' },
    { id: 'same-price', premier: true, theosPerRequest: '2' },
    { id: 'middle', premier: true, theosPerRequest: '3' },
  ]);
  assert.deepEqual(sorted.map((model) => model.id),
    ['free', 'cheap', 'same-price', 'middle', 'expensive', 'unknown', 'null-price'],
    'free keep their place, premium climb by price, and a missing price is last');
});

/* ------------------------------------------------------------- hour window */

check('windowStart understands the hour window', () => {
  const now = new Date('2026-10-25T15:47:31').getTime();
  const hour = new Date(startOfHour(now));
  assert.equal(hour.getHours(), 15);
  assert.equal(hour.getMinutes(), 0);
  assert.equal(hour.getSeconds(), 0);
  assert.equal(windowStart('hour', now), hour.getTime());
  assert.ok(windowStart('hour', now) > windowStart('day', now));
});

await checkAsync('a per-hour key is accepted and enforced', async () => {
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const session = sessionFor(fresh, 'hour-user');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const call = asUser(base, session);

  try {
    const created = await call('/api/keys', {
      method: 'POST',
      body: { name: 'hourly', limitWindow: 'hour', limitRequests: 1 },
    });
    assert.equal(created.body.key.limitWindow, 'hour');
    assert.equal(created.body.key.limitRequests, 1);

    // The window is reported by the list endpoint too.
    const listed = await call('/api/keys');
    assert.ok(listed.body.windows.includes('hour'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

/* --------------------------------------------------------------- SSE parser */

check('findEventEnd handles LF, CRLF and partial buffers', () => {
  assert.deepEqual(findEventEnd('data: {}\n\n'), { index: 8, length: 2 });
  assert.deepEqual(findEventEnd('data: {}\r\n\r\n'), { index: 8, length: 4 });
  // A lone CRLF inside the payload must not terminate the event early.
  const mixed = 'data: {"a":"x\r\n"}\n\nrest';
  assert.deepEqual(findEventEnd(mixed), { index: mixed.indexOf('\n\n'), length: 2 });
  assert.deepEqual(findEventEnd('data: {"a":1}'), { index: -1, length: 0 });
  assert.deepEqual(findEventEnd(''), { index: -1, length: 0 });
});

/* ------------------------------------------------------------------ pricing */

check('every priced model has a source, and no source is silently missing', () => {
  /*
   * `MODEL_SOURCES` maps a DeepAI id to the OpenRouter id whose price stands in for it, and
   * this test used to compare it against the gateway's own model list. That list is gone -
   * models come from DeepAI on every call - so the invariant is now about the map itself:
   * every entry is either a source id or an explicit `null` meaning "no public equivalent",
   * never a silent gap, and the public view has one row per entry.
   */
  const ids = Object.keys(MODEL_SOURCES);
  assert.ok(ids.length > 0, 'the map must not be empty');
  for (const id of ids) {
    const source = MODEL_SOURCES[id];
    assert.ok(source === null || (typeof source === 'string' && source.includes('/')),
      `${id} must map to an OpenRouter id or null, saw ${JSON.stringify(source)}`);
  }
  assert.equal(MODEL_SOURCES['deepai-cyber'], null);
  assert.equal(isPriced('deepai-cyber'), false);
  assert.equal(publicPrices().length, ids.length, 'one public row per mapping');
});

check('parsePrice converts per-token USD to per-million without float noise', () => {
  const parsed = parsePrice({
    pricing: {
      prompt: '0.0000002', completion: '0.0000012',
      input_cache_read: '0.00000002', input_cache_write: '0.00000025',
    },
    context_length: 1000000,
  });
  assert.equal(parsed.input, 0.2);
  assert.equal(parsed.output, 1.2);
  assert.equal(parsed.cacheRead, 0.02);
  assert.equal(parsed.cacheWrite, 0.25);
  assert.equal(parsed.contextLength, 1000000);

  // Missing cache fields stay null rather than becoming a silent zero.
  const sparse = parsePrice({ pricing: { prompt: '0.000001', completion: '0.000002' } });
  assert.equal(sparse.cacheRead, null);
  assert.equal(sparse.cacheWrite, null);
  assert.equal(parsePrice({}), null);
  assert.equal(parsePrice({ pricing: { prompt: 'free' } }), null);
});

check('buildPrices maps DeepAI ids and skips batch/alias variants', () => {
  const entries = [
    { id: 'z-ai/glm-5.3-flash', pricing: { prompt: '0.00000015', completion: '0.0000005' } },
    { id: 'z-ai/glm-5.3-flash:batch', pricing: { prompt: '0.00000005', completion: '0.00000018' } },
    { id: '~z-ai/glm-5.3-latest', pricing: { prompt: '0.00000001', completion: '0.00000001' } },
    { id: 'anthropic/claude-opus-5.5', pricing: { prompt: '0.000004', completion: '0.00002', input_cache_read: '0.0000002' } },
  ];
  const { prices, matched, missing } = buildPrices(entries);
  assert.ok(matched.includes('glm-5.3-flash'));
  assert.ok(matched.includes('claude-opus-5-5'));
  // The batch price must never win over the standard one.
  assert.equal(prices['glm-5.3-flash'].input, 0.15);
  assert.equal(prices['claude-opus-5-5'].cacheRead, 0.2);
  assert.equal(prices['deepai-cyber'], null);
  assert.ok(missing.includes('kimi-k3'), 'unmatched models must be reported');
});

check('priceUsage bills each token class at its own published rate', () => {
  resetPricing();
  // claude-opus-5-5: in 4, out 20, cacheRead 0.20, cacheWrite 5.00.
  const cost = priceUsage('claude-opus-5-5', {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
    cacheWriteTokens: 1_000_000,
  });
  assert.ok(Math.abs(cost.inputUsd - 4) < 1e-9);
  assert.ok(Math.abs(cost.outputUsd - 20) < 1e-9);
  // Regression: cached input used to be billed at the full input rate.
  assert.ok(Math.abs(cost.cacheReadUsd - 0.2) < 1e-9, `cacheRead should be 0.2, got ${cost.cacheReadUsd}`);
  assert.ok(Math.abs(cost.cacheWriteUsd - 5) < 1e-9, `cacheWrite should be 5, got ${cost.cacheWriteUsd}`);
  assert.ok(Math.abs(cost.usd - 29.2) < 1e-9, `total should be 29.2, got ${cost.usd}`);

  assert.equal(priceUsage('deepai-cyber', { inputTokens: 10 }), undefined);
});

check('priceUsage falls back to the input rate when no cache rate is published', () => {
  resetPricing();
  // glm-5.3-flash publishes a cacheRead but no cacheWrite.
  const cost = priceUsage('glm-5.3-flash', {
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000,
  });
  assert.ok(Math.abs(cost.cacheReadUsd - 0.03) < 1e-9);
  // Unpublished write rate falls back to input (0.15), overstating rather than
  // understating the cost.
  assert.ok(Math.abs(cost.cacheWriteUsd - 0.15) < 1e-9, `got ${cost.cacheWriteUsd}`);
});

check('estimateSavings totals priced models and reports the rest', () => {
  resetPricing();
  const result = estimateSavings([
    { model: 'glm-5.3-flash', inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 },
    { model: 'deepai-cyber', inputTokens: 500, outputTokens: 500, totalTokens: 1000 },
  ]);
  assert.ok(Math.abs(result.usd - 0.15) < 1e-9);
  assert.equal(result.pricedTokens, 1_000_000);
  assert.equal(result.unpricedTokens, 1000);
  assert.deepEqual(result.unpricedModels, ['deepai-cyber']);
  assert.equal(result.perModel[0].model, 'glm-5.3-flash');
});

check('formatUsd keeps sub-cent amounts readable', () => {
  assert.equal(formatUsd(0), '$0.00');
  assert.equal(formatUsd(0.0023), '$0.0023');
  assert.equal(formatUsd(0.42), '$0.420');
  assert.equal(formatUsd(12.5), '$12.50');
});

await checkAsync('refreshPrices adopts a live catalogue and ignores junk', async () => {
  resetPricing();
  const live = {
    data: [
      { id: 'z-ai/glm-5.3-flash', pricing: { prompt: '0.0000009', completion: '0.0000019', input_cache_read: '0.0000001' } },
      { id: 'openai/gpt-6-astra', pricing: { prompt: '0.00002', completion: '0.00006' } },
      { id: 'broken/entry', pricing: null },
    ],
  };
  const fetchImpl = async () => new Response(JSON.stringify(live), { status: 200, headers: { 'content-type': 'application/json' } });

  const result = await refreshPrices({ fetchImpl, log: () => {} });
  assert.equal(result.ok, true);
  assert.equal(result.source, 'live');
  assert.ok(result.matched.includes('glm-5.3-flash'));

  // The live numbers replaced the bundled ones.
  const price = priceOf('glm-5.3-flash');
  assert.equal(price.input, 0.9);
  assert.equal(price.cacheRead, 0.1);
  assert.equal(pricingStatus().source, 'live');

  // A failed refresh keeps the last good table instead of blanking it.
  const failing = async () => new Response('nope', { status: 503 });
  const failed = await refreshPrices({ fetchImpl: failing, log: () => {} });
  assert.equal(failed.ok, false);
  assert.equal(priceOf('glm-5.3-flash').input, 0.9, 'a failed refresh must not lose prices');
  assert.equal(pricingStatus().source, 'live');
  resetPricing();
});

await checkAsync('refreshPrices rejects an empty or unusable catalogue', async () => {
  resetPricing();
  const empty = async () => new Response(JSON.stringify({ data: [] }), { status: 200 });
  const result = await refreshPrices({ fetchImpl: empty, log: () => {} });
  assert.equal(result.ok, false);
  assert.ok(result.error.includes('empty'));
  // The bundled snapshot is still in place.
  assert.equal(priceOf('glm-5.3-flash').input, 0.15);
});

await checkAsync('initPricing loads a disk cache and readCache tolerates junk', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'deepai-pricing-'));

  const cachePath = join(dir, 'pricing.json');
  writeFileSync(cachePath, JSON.stringify({
    capturedAt: '2026-01-02T03:04:05.000Z',
    fetchedAt: Date.parse('2026-01-02T03:04:05.000Z'),
    prices: { 'glm-5.3-flash': { input: 7, output: 8, cacheRead: 1, cacheWrite: null, source: 'x' }, 'deepai-cyber': null },
  }));
  assert.equal(readCache(cachePath).capturedAt, '2026-01-02T03:04:05.000Z');

  initPricing({ cachePath, log: () => {} });
  assert.equal(priceOf('glm-5.3-flash').input, 7);
  assert.equal(pricingStatus().source, 'cache');
  assert.equal(pricingStatus().capturedAt, '2026-01-02T03:04:05.000Z');

  // Malformed cache files are ignored, not fatal.
  writeFileSync(cachePath, '{not json');
  assert.equal(readCache(cachePath), undefined);
  writeFileSync(cachePath, JSON.stringify({ nope: true }));
  assert.equal(readCache(cachePath), undefined);

  resetPricing();
  initPricing({ cachePath: join(dir, 'missing.json'), log: () => {} });
  assert.equal(pricingStatus().source, 'bundled');
  assert.equal(priceOf('glm-5.3-flash').input, FALLBACK_PRICES['glm-5.3-flash'].input);
});

await checkAsync('the summary endpoint reports savings and pricing status', async () => {
  resetPricing();
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const session = sessionFor(fresh, 'savings-user');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const call = asUser(base, session);

  try {
    record(fresh, {
      keyId: null, keyName: 'k', owner: 'savings-user', model: 'glm-5.3-flash',
      inputTokens: 1_000_000, outputTokens: 1_000_000, totalTokens: 2_000_000, ok: true,
    });
    const payload = (await call('/api/usage/summary')).body;
    assert.ok(payload.savings, 'summary must carry savings');
    assert.ok(Math.abs(payload.savings.month.usd - 0.65) < 1e-9, `got ${payload.savings.month.usd}`);
    assert.ok(payload.savings.pricing, 'summary must report where prices came from');
    assert.equal(typeof payload.savings.pricing.source, 'string');

    const pricing = (await call('/api/pricing')).body;
    // One row per mapping: the price table is the map, not the catalog.
    assert.equal(pricing.prices.length, Object.keys(MODEL_SOURCES).length);
    assert.equal(typeof pricing.status.capturedAt, 'string');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    resetPricing();
  }
});

/* ------------------------------------------------------------- usage export */

await checkAsync('usage export produces CSV and JSON with every row', async () => {
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const session = sessionFor(fresh, 'export-user');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const call = asUser(base, session);

  try {
    // A real key row, because usage.key_id is a foreign key.
    const key = generateKey();
    fresh.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
                   VALUES ('k1', 'comma, name', ?, ?, ?, 'unlimited', '[]', 'export-user')`)
      .run(key.prefix, key.hash, Date.now());

    record(fresh, {
      keyId: 'k1', keyName: 'comma, name', owner: 'export-user', model: 'glm-5.3-flash',
      inputTokens: 10, outputTokens: 5, totalTokens: 15, ok: true, status: 200,
    });
    record(fresh, {
      keyId: 'k1', keyName: 'failed', owner: 'export-user', model: 'deepseek-v4.1-flash',
      totalTokens: 0, ok: false, status: 500, errorCode: 'PROVIDER_ERROR',
    });

    const csv = await call('/api/usage/export?format=csv');
    assert.match(String(csv.headers.get('content-type')), /text\/csv/);
    assert.match(String(csv.headers.get('content-disposition')), /attachment; filename="deepai-usage-\d{4}-\d{2}-\d{2}\.csv"/);
    const csvText = csv.body;
    const lines = csvText.trim().split('\n');
    assert.equal(lines.length, 3, 'header plus two rows');
    assert.match(lines[0], /^id,created_at,key_id,key_name,owner_username,model/);
    // A name containing a comma must be quoted, not split into two fields.
    assert.ok(csvText.includes('"comma, name"'), 'CSV must quote fields with commas');

    const json = (await call('/api/usage/export?format=json')).body;
    assert.equal(json.rows.length, 2);
    assert.equal(json.rows[0].model, 'glm-5.3-flash');
    assert.equal(json.rows[1].ok, false);
    assert.equal(json.rows[1].errorCode, 'PROVIDER_ERROR');
    assert.match(json.rows[0].createdAtIso, /^\d{4}-\d{2}-\d{2}T/);

    // The export honours the range filter.
    const today = (await call('/api/usage/export?format=json&range=today')).body;
    assert.equal(today.rows.length, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('usage rows survive reopening the same database file', async () => {
  // Durability of usage, not just keys: write, close, reopen, read back.
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const file = join(mkdtempSync(join(tmpdir(), 'deepai-usage-')), 'usage.db');

  const first = openDatabase(file);
  record(first, { keyId: null, keyName: 'k', model: 'glm-5.3-flash', inputTokens: 42, outputTokens: 7, totalTokens: 49, ok: true });
  first.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  first.close();

  const second = openDatabase(file);
  const total = totals(second, 0);
  assert.equal(total.requests, 1, 'the recorded request must survive a reopen');
  assert.equal(total.totalTokens, 49);
  assert.equal(total.inputTokens, 42);
  const exported = [...exportRows(second, {})];
  assert.equal(exported.length, 1);
  assert.equal(exported[0].model, 'glm-5.3-flash');
  second.close();
});

/* ------------------------------------------------------------- hidden fields */

await checkAsync('the dashboard shell names versioned assets and is never cached', async () => {
  /*
   * Shipping new code under the same `/app.js` URL let a browser keep serving the copy
   * it already had - a rewritten sign-in screen stayed invisible after it had deployed.
   * The shell is now always revalidated and the assets it names carry a version taken
   * from their own bytes, so a deploy changes the URL.
   */
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = new URL('..', import.meta.url).pathname;
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const versionIn = async () => {
    const response = await fetch(base);
    const html = await response.text();
    return {
      cache: response.headers.get('cache-control'),
      html,
      js: /src="(\/app\.js\?v=([0-9a-f]{12}))"/.exec(html),
      css: /href="(\/app\.css\?v=([0-9a-f]{12}))"/.exec(html),
    };
  };

  const appPath = join(root, 'public', 'app.js');
  const original = readFileSync(appPath, 'utf8');
  try {
    const first = await versionIn();
    assert.equal(first.cache, 'no-store', 'the shell must never be served stale');
    assert.ok(first.js !== null, 'app.js must be referenced with a version');
    assert.ok(first.css !== null, 'app.css must be referenced with a version');

    // The versioned URL is real and answers with the current code.
    const asset = await fetch(`${base}${first.js[1]}`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), /javascript/);
    // Any marker that only the current code carries; the ids are prefixed now, so the
    // test anchors on the shared route block instead of one exact id.
    assert.ok((await asset.text()).includes('signInRoutes'), 'the asset must be the new code');

    // A deep link is answered with the same shell, so a client-side route survives.
    const deep = await fetch(`${base}/keys`);
    assert.equal(deep.status, 404);
    assert.equal(deep.headers.get('cache-control'), 'no-store');
    assert.ok((await deep.text()).includes(first.js[1]), 'the shell is the one with versions');

    // The point of the version: change the bytes and the URL changes with them.
    writeFileSync(appPath, `${original}\n// version probe\n`);
    const changed = await versionIn();
    assert.notEqual(changed.js[2], first.js[2], 'a changed asset must get a new URL');
    writeFileSync(appPath, original);
    assert.equal((await versionIn()).js[2], first.js[2], 'and the original version comes back');
  } finally {
    writeFileSync(appPath, original);
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('the project notice opens on arrival, not on a dashboard tab switch', async () => {
  /*
   * The home and keys tabs are hash routes, but Models is a separate document. That
   * made a tab click look like a fresh arrival and reopened the notice. The guard reads
   * a one-shot marker written by the nav, and keeps a same-origin referrer as a fallback
   * for browsers where storage is unavailable. A reload still means opening the page.
   */
  const vm = await import('node:vm');
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('const PROJECT_NOTICE_SKIP_KEY');
  const end = source.indexOf('/**\n * Point a visitor', start);
  assert.ok(start >= 0 && end > start, 'the notice guard must be recognizable');

  const due = ({ flag = '1', referrer = '', nav = 'navigate', marker = null } = {}) => {
    const store = new Map();
    if (marker) store.set('deepai-gateway-project-notice-skip', marker);
    const sandbox = {
      URL,
      document: { body: { dataset: flag === '1' ? { githubNotice: '1' } : {} }, referrer },
      location: { origin: 'https://gateway.example' },
      performance: { getEntriesByType: () => [{ type: nav }] },
      sessionStorage: {
        getItem: (key) => store.get(key) ?? null,
        removeItem: (key) => store.delete(key),
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(source.slice(start, end), sandbox);
    return {
      due: vm.runInContext('projectNoticeDue()', sandbox),
      marker: store.get('deepai-gateway-project-notice-skip') ?? null,
    };
  };

  assert.equal(due().due, true, 'a direct arrival opens the notice');
  assert.equal(due({ flag: '0' }).due, false, 'GITHUB_NOTICE=0 keeps it closed');
  assert.equal(due({ referrer: 'https://gateway.example/' }).due, false,
    'a dashboard link is a tab switch, not an arrival');
  assert.equal(due({ referrer: 'https://elsewhere.example/' }).due, true,
    'coming from another site is an arrival');
  assert.equal(due({ nav: 'reload', referrer: 'https://gateway.example/' }).due, true,
    'reloading the page opens it again');
  assert.equal(due({ nav: 'back_forward' }).due, false,
    'browser history is a tab switch too');
  assert.deepEqual(due({ marker: '1' }), { due: false, marker: null },
    'the nav marker suppresses one load and is consumed');
});

await checkAsync('the stylesheet carries no dead classes or variables', async () => {
  /*
   * This replaces a check that pinned the order of a rule which no longer exists, and it
   * guards the thing that actually accumulates: after a rewrite, selectors and custom
   * properties are left behind with nothing referencing them. Both audits are
   * deliberately permissive - a name is only reported when nothing in the client
   * mentions it at all - so a false report means genuinely dead CSS, not a live rule
   * that happens to be built dynamically.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = new URL('..', import.meta.url).pathname;
  const css = readFileSync(join(root, 'public', 'app.css'), 'utf8');
  const js = readFileSync(join(root, 'public', 'app.js'), 'utf8');
  const html = readFileSync(join(root, 'public', 'index.html'), 'utf8');
  const serverJs = readFileSync(join(root, 'src', 'web', 'render.js'), 'utf8');

  const classes = new Set([...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]));
  const deadClasses = [...classes].filter((name) => {
    const inHtml = new RegExp(`class="[^"]*\\b${name}\\b`).test(html);
    return !inHtml && !js.includes(name) && !serverJs.includes(name);
  });
  assert.deepEqual(deadClasses, [], `unused CSS classes: ${deadClasses.join(', ')}`);

  const variables = new Set([...css.matchAll(/^\s*(--[a-z0-9-]+):/gm)].map((m) => m[1]));
  const deadVariables = [...variables].filter((name) => {
    const used = (css.match(new RegExp(`var\\(${name}\\)`, 'g')) ?? []).length;
    return used === 0 && !js.includes(name) && !html.includes(name);
  });
  assert.deepEqual(deadVariables, [], `unused CSS variables: ${deadVariables.join(', ')}`);

  // And the client must not carry ids the markup never defines, which is how the
  // replaced controls left their listeners behind.
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  const deadIds = [...ids].filter((id) => !js.includes(id));
  assert.deepEqual(deadIds, [], `ids in the shell that nothing uses: ${deadIds.join(', ')}`);
});

await checkAsync('the stylesheet makes the hidden attribute win', async () => {
  // Regression: `.field { display: flex }` used to override `[hidden]`, so
  // "hidden" form fields still rendered and still took clicks.
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important/, 'missing the [hidden] override');
  assert.match(css, /prefers-color-scheme:\s*dark/, 'the OS dark palette must be present');
  assert.match(css, /:root:not\(\[data-theme\]\)/, 'a stored theme must stay authoritative');
});

/* --------------------------------------------------------------- migration */

await checkAsync('a pre-multi-user database migrates without losing anything', async () => {
  // Build a v3 database exactly as the previous release left it.
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const file = join(mkdtempSync(join(tmpdir(), 'deepai-migrate-')), 'old.db');

  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES ('schema_version', '3');
    CREATE TABLE account (
      id INTEGER PRIMARY KEY CHECK (id = 1), api_key TEXT NOT NULL,
      username TEXT NOT NULL DEFAULT '', is_pro INTEGER NOT NULL DEFAULT 0,
      balance TEXT, granted TEXT, refresh_at TEXT, checked_at INTEGER, created_at INTEGER NOT NULL);
    CREATE TABLE api_keys (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER, expires_at INTEGER,
      limit_tokens INTEGER, limit_requests INTEGER, limit_window TEXT NOT NULL DEFAULT 'month',
      allowed_models TEXT NOT NULL DEFAULT '[]',
      owner_username TEXT NOT NULL DEFAULT '', owner_key_hash TEXT, models_restricted INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT, key_id TEXT, key_name TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL, requested_model TEXT NOT NULL DEFAULT '', endpoint TEXT NOT NULL DEFAULT 'chat.completions',
      status INTEGER NOT NULL DEFAULT 200, ok INTEGER NOT NULL DEFAULT 1, input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER NOT NULL DEFAULT 0, first_token_ms INTEGER,
      streamed INTEGER NOT NULL DEFAULT 0, error_code TEXT, created_at INTEGER NOT NULL,
      owner_username TEXT NOT NULL DEFAULT '');
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE auth_events (id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL,
      username TEXT NOT NULL DEFAULT '', detail TEXT, created_at INTEGER NOT NULL);
  `);
  old.prepare('INSERT INTO account VALUES (1, ?, ?, 1, ?, ?, ?, ?, ?)')
    .run('legacy-deepai-key', 'legacy-user', '12.5', '50', '2026-11-01T00:00:00Z', Date.now(), 1700000000000);
  old.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
               VALUES ('k-old', 'legacy key', 'sk-legacy', 'hash-old', ?, 'unlimited', '[]', 'legacy-user')`).run(Date.now());
  // One usage row owned by the user, one whose owner was never recorded.
  old.prepare(`INSERT INTO usage (key_id, key_name, model, owner_username, total_tokens, created_at)
               VALUES ('k-old', 'legacy key', 'glm-5.3-flash', 'legacy-user', 111, ?)`).run(Date.now());
  old.prepare(`INSERT INTO usage (key_id, key_name, model, owner_username, total_tokens, created_at)
               VALUES (NULL, 'ghost', 'kimi-k3', '', 22, ?)`).run(Date.now());
  old.close();

  // Opening it must migrate in place, all the way to the current schema.
  const upgraded = openDatabase(file);
  const { SCHEMA_VERSION: CURRENT } = await import('../src/db.js');
  assert.equal(
    Number(upgraded.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value),
    CURRENT,
    'the database must reach the current schema',
  );
  assert.equal(upgraded.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='account'").get().n, 0, 'the old table is gone');
  // v9 leaves no local conversation state behind.
  assert.equal(upgraded.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='conversation_sessions'").get().n, 0,
    'and no conversation table remains');

  // The account survived, key and balance included.
  const account = readAccount(upgraded, 'legacy-user');
  assert.equal(account.apiKey, 'legacy-deepai-key');
  assert.equal(account.isPro, true);
  assert.equal(account.allowance.balance, '12.5');
  assert.equal(account.allowance.granted, '50');

  // The key survived and is still owned.
  assert.equal(upgraded.prepare('SELECT owner_username FROM api_keys WHERE id = ?').get('k-old').owner_username, 'legacy-user');
  // All usage rows survived, including the unattributable one.
  assert.equal(upgraded.prepare('SELECT COUNT(*) AS n FROM usage').get().n, 2);
  assert.equal(upgraded.prepare('SELECT total_tokens FROM usage WHERE key_name = ?').get('ghost').total_tokens, 22);

  // A new session can be created against the migrated account.
  const session = createSession(upgraded, 'legacy-user');
  assert.equal(sessionAccount(upgraded, session.token).username, 'legacy-user');
  upgraded.close();
});

await checkAsync('the rewrite branch\'s schema migrates into the current one', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const { createHash } = await import('node:crypto');
  const { SCHEMA_VERSION: CURRENT } = await import('../src/db.js');
  const file = join(mkdtempSync(join(tmpdir(), 'deepai-rewrite-')), 'v3.db');

  // Exactly the shape the rewrite branch left behind: a users table, a key and a usage
  // row that point at it by id, and an old sessions table with a different token.
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES ('schema_version', '3');
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT NOT NULL UNIQUE, upstream_key TEXT NOT NULL,
      is_pro INTEGER NOT NULL DEFAULT 0, balance TEXT, created_at INTEGER NOT NULL, last_seen_at INTEGER
    );
    CREATE TABLE api_keys (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL REFERENCES users (id), created_at INTEGER NOT NULL, last_used_at INTEGER,
      revoked_at INTEGER, expires_at INTEGER, limit_tokens INTEGER, limit_requests INTEGER,
      limit_window TEXT NOT NULL DEFAULT 'month', allowed_models TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT, key_id TEXT, key_name TEXT NOT NULL DEFAULT '',
      user_id INTEGER NOT NULL, model TEXT NOT NULL, requested_model TEXT NOT NULL DEFAULT '',
      endpoint TEXT NOT NULL DEFAULT 'chat.completions', status INTEGER NOT NULL DEFAULT 200,
      ok INTEGER NOT NULL DEFAULT 1, input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL REFERENCES users (id), created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE auth_events (id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL,
      username TEXT NOT NULL DEFAULT '', detail TEXT, created_at INTEGER NOT NULL);
  `);
  old.prepare('INSERT INTO users (id, subject, upstream_key, is_pro, balance, created_at) VALUES (1, ?, ?, 0, ?, ?)')
    .run('rewrite-user', 'rewrite-upstream-key', '12.5', 1700000000000);
  old.prepare("INSERT INTO api_keys (id, name, prefix, key_hash, user_id, created_at) VALUES ('kr', 'rewrite key', 'sk-rewr', 'hash-r', 1, 1700000000000)").run();
  old.prepare("INSERT INTO usage (key_id, key_name, user_id, model, total_tokens, created_at) VALUES ('kr', 'rewrite key', 1, 'glm-5.3-flash', 7, 1700000000000)").run();
  old.prepare("INSERT INTO sessions (id, token_hash, user_id, created_at, expires_at) VALUES ('s-old', 'old-token-hash', 1, 1, 2)").run();
  old.close();

  const upgraded = openDatabase(file);
  assert.equal(
    Number(upgraded.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value),
    CURRENT,
    'the rewrite database must reach the current schema',
  );
  assert.equal(upgraded.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='users_rewrite_v3'").get().n, 0,
    'the old users table is gone');
  assert.equal(upgraded.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0, 'old sessions cannot become sessions here');

  const account = readAccount(upgraded, 'rewrite-user');
  assert.equal(account.apiKey, 'rewrite-upstream-key', 'the upstream key came across');
  assert.equal(account.allowance.balance, '12.5', 'the balance came across');

  const key = upgraded.prepare('SELECT owner_username, owner_key_hash FROM api_keys WHERE id = ?').get('kr');
  assert.equal(key.owner_username, 'rewrite-user', 'the key is owned by the migrated account');
  assert.equal(key.owner_key_hash, createHash('sha256').update('rewrite-upstream-key', 'utf8').digest('hex'),
    'the key carries the digest the current code matches on');

  assert.equal(upgraded.prepare('SELECT owner_username FROM usage WHERE key_id = ?').get('kr').owner_username,
    'rewrite-user', 'the usage row is attributed to its owner');
  upgraded.close();
});

check('revoking deletes the key and usage keeps its history', () => {
  const fresh = openDatabase(':memory:');
  saveAccount(fresh, { apiKey: 'k', username: 'u', isPro: false });
  const key = generateKey();
  fresh.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
                 VALUES ('kv', 'to revoke', ?, ?, ?, 'unlimited', '[]', 'u')`)
    .run(key.prefix, key.hash, Date.now());
  record(fresh, { keyId: 'kv', keyName: 'to revoke', owner: 'u', model: 'glm-5.3-flash', totalTokens: 7, ok: true });

  fresh.prepare('DELETE FROM api_keys WHERE id = ?').run('kv');

  assert.equal(fresh.prepare('SELECT COUNT(*) AS n FROM api_keys').get().n, 0, 'the key row is gone');
  // The foreign key nulls key_id, and key_name survives, so the spend is still
  // attributable to the name the key had.
  const row = fresh.prepare('SELECT key_id, key_name, total_tokens FROM usage').get();
  assert.equal(row.key_id, null);
  assert.equal(row.key_name, 'to revoke');
  assert.equal(row.total_tokens, 7);
  // And it still shows up under the owner's usage.
  assert.equal(totals(fresh, 0, 'u').totalTokens, 7);
});

await checkAsync('a database with revoked tombstones is cleaned up on upgrade', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const file = join(mkdtempSync(join(tmpdir(), 'deepai-v5-')), 'v4.db');

  // A v4 database in the old shape: one live key and one revoked tombstone.
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES ('schema_version', '4');
    CREATE TABLE accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE,
      api_key TEXT NOT NULL, is_pro INTEGER NOT NULL DEFAULT 0, balance TEXT, granted TEXT,
      refresh_at TEXT, checked_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
      account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE api_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_used_at INTEGER,
      revoked_at INTEGER, expires_at INTEGER, limit_tokens INTEGER, limit_requests INTEGER,
      limit_window TEXT NOT NULL DEFAULT 'month', allowed_models TEXT NOT NULL DEFAULT '[]',
      owner_username TEXT NOT NULL DEFAULT '', owner_key_hash TEXT, models_restricted INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE usage (id INTEGER PRIMARY KEY AUTOINCREMENT, key_id TEXT REFERENCES api_keys (id) ON DELETE SET NULL,
      key_name TEXT NOT NULL DEFAULT '', model TEXT NOT NULL, requested_model TEXT NOT NULL DEFAULT '',
      endpoint TEXT NOT NULL DEFAULT 'chat.completions', status INTEGER NOT NULL DEFAULT 200,
      ok INTEGER NOT NULL DEFAULT 1, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0, first_token_ms INTEGER, streamed INTEGER NOT NULL DEFAULT 0,
      error_code TEXT, created_at INTEGER NOT NULL, owner_username TEXT NOT NULL DEFAULT '');
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE auth_events (id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL,
      username TEXT NOT NULL DEFAULT '', detail TEXT, created_at INTEGER NOT NULL);
  `);
  old.prepare('INSERT INTO accounts (username, api_key, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('legacy', 'deepai-key', 1, 1);
  const live = generateKey();
  const dead = generateKey();
  old.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username, revoked_at)
               VALUES ('live', 'live key', ?, ?, ?, 'unlimited', '[]', 'legacy', NULL)`).run(live.prefix, live.hash, Date.now());
  old.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username, revoked_at)
               VALUES ('dead', 'old tombstone', ?, ?, ?, 'unlimited', '[]', 'legacy', ?)`).run(dead.prefix, dead.hash, Date.now(), Date.now());
  old.prepare(`INSERT INTO usage (key_id, key_name, model, total_tokens, created_at) VALUES ('dead', 'old tombstone', 'glm-5.3-flash', 42, ?)`).run(Date.now());
  old.close();

  const upgraded = openDatabase(file);
  const { SCHEMA_VERSION: LATEST } = await import('../src/db.js');
  assert.equal(Number(upgraded.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value), LATEST);
  assert.deepEqual(upgraded.prepare('SELECT id FROM api_keys').all().map((r) => r.id), ['live'], 'only the tombstones are removed');
  // The tombstone's usage row survives, unattributed but named.
  const row = upgraded.prepare('SELECT key_id, key_name FROM usage').get();
  assert.equal(row.key_id, null);
  assert.equal(row.key_name, 'old tombstone');
  upgraded.close();
});

await checkAsync('the backup script writes a complete copy, not a WAL-stale one', async () => {
  // Regression: `cp deepai.db` misses committed rows still in the WAL, so a
  // backup could silently capture older state than the live database.
  const { mkdtempSync, readdirSync, statSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { execFileSync } = await import('node:child_process');
  const { DatabaseSync } = await import('node:sqlite');
  const root = fileURLToPath(new URL('..', import.meta.url));
  const { SCHEMA_VERSION: CURRENT } = await import('../src/db.js');

  const dir = mkdtempSync(join(tmpdir(), 'deepai-backup-'));
  const live = join(dir, 'live.db');
  const out = join(dir, 'out');

  // A WAL-mode database with uncommitted-to-checkpoint state, exactly like the
  // gateway's own file.
  const db = openDatabase(live);
  saveAccount(db, { apiKey: 'k', username: 'bk-user', isPro: false });
  const key = generateKey();
  db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
              VALUES ('kb', 'backup-probe', ?, ?, ?, 'unlimited', '[]', 'bk-user')`)
    .run(key.prefix, key.hash, Date.now());
  db.close();

  execFileSync(process.execPath, [join(root, 'scripts', 'backup.js'), '--out', out], {
    env: { ...process.env, DATABASE: live },
    encoding: 'utf8',
  });

  const files = readdirSync(out).filter((name) => name.endsWith('.db'));
  assert.equal(files.length, 1, 'exactly one backup');
  const copy = new DatabaseSync(join(out, files[0]));
  assert.equal(copy.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value, String(CURRENT));
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM accounts').get().n, 1);
  assert.equal(copy.prepare('SELECT name FROM api_keys').get().name, 'backup-probe');
  copy.close();
  assert.ok(statSync(join(out, files[0])).size > 0);
});

check('keyQuota refuses to count globally by accident', () => {
  const fresh = openDatabase(':memory:');
  saveAccount(fresh, { apiKey: 'k', username: 'alice', isPro: false });
  saveAccount(fresh, { apiKey: 'k2', username: 'bob', isPro: false });
  for (const [id, owner] of [['ka', 'alice'], ['kb', 'bob']]) {
    fresh.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
                   VALUES (?, ?, 'sk-x', ?, 1, 'unlimited', '[]', ?)`)
      .run(id, id, `h-${id}`, owner);
  }

  // Regression: an omitted owner used to mean "count every account's keys", so
  // a caller that lost a username silently read a deployment-wide total - and an
  // anonymous request leaked how many keys existed across the whole install.
  for (const missing of [undefined, '', null, 0, false]) {
    assert.throws(() => keyQuota(fresh, missing), /needs an owner/, `owner ${String(missing)} must be refused`);
  }

  assert.equal(keyQuota(fresh, 'alice').used, 1);
  assert.equal(keyQuota(fresh, 'bob').used, 1);
  assert.equal(keyQuota(fresh, 'nobody').used, 0);
  // A global count needs an explicit, differently named call.
  assert.equal(totalKeyCount(fresh), 2);
});

await checkAsync('/api/account never reports another account\'s key count', async () => {
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const session = sessionFor(fresh, 'account-user');
  // Two more accounts with keys this session must never count.
  for (const [name, id] of [['other-1', 'ko1'], ['other-2', 'ko2']]) {
    saveAccount(fresh, { apiKey: `k-${name}`, username: name, isPro: false });
    fresh.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
                   VALUES (?, ?, 'sk-o', ?, 1, 'unlimited', '[]', ?)`).run(id, id, `h-${id}`, name);
  }
  fresh.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
                 VALUES ('kmine', 'mine', 'sk-m', 'h-m', 1, 'unlimited', '[]', 'account-user')`).run();

  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Regression: the anonymous shape used to be built with `keyQuota(db, undefined)`,
    // which counted every key in the database.
    const anon = await (await fetch(`${base}/api/account`)).json();
    assert.equal(anon.signedIn, false);
    assert.equal(anon.keyQuota.used, 0, 'an anonymous caller must not see a key count');

    const mine = await asUser(base, session)('/api/account');
    assert.equal(mine.body.keyQuota.used, 1, 'a session sees only its own keys');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('a cache hit reaches the client in both streaming and not', async () => {
  /*
   * The gateway's own accounting has always split cache reads out, but that is not the
   * question a caller asks: they ask whether *their* client is told. OpenAI reports it as
   * `prompt_tokens_details.cached_tokens`, so a caller can see how much of their prompt
   * was served from cache - and it has to survive both response shapes, because a client
   * that streams gets its usage from the final chunk and nothing else.
   *
   * The upstream is stubbed with a real DeepAI usage payload, so this checks the whole
   * path: normalize upstream -> attach to the response -> serialize for the caller.
   */
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const { hashKey } = await import('../src/keys.js');
  saveAccount(fresh, { apiKey: 'k', username: 'cache-user', isPro: false });
  const plaintext = 'sk-' + 'b'.repeat(40);
  fresh.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
                 VALUES ('kcache', 'cache', 'sk-bbbb', ?, 1, 'unlimited', '[]', 'cache-user')`)
    .run(hashKey(plaintext));

  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const realFetch = globalThis.fetch;
  const http = (...args) => realFetch(...args);

  /** The usage DeepAI sends when part of the prompt was a cache hit. */
  const upstreamUsage = {
    prompt_tokens: 1000,
    completion_tokens: 20,
    prompt_tokens_details: { cached_tokens: 900, cache_write_tokens: 0 },
  };

  const sse = (chunks) => new Response(
    chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

  const call = (stream) => http(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${plaintext}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }], stream }),
  });

  try {
    /*
     * The upstream is always called in streaming mode - `stream_options.include_usage` is
     * what makes DeepAI report usage at all - so both cases below stub an SSE stream. The
     * difference under test is only what the *caller* asked for.
     */
    /*
     * The handler reads the catalog before it resolves a model, so the stub answers that
     * request with a catalog and everything else with the stream.
     */
    /*
     * A `Response` body can be read once, so the catalog is built fresh for every call -
     * a shared one works for the first request and silently yields nothing for the next.
     */
    const catalog = () => new Response(JSON.stringify(CATALOG_PAYLOAD),
      { status: 200, headers: { 'content-type': 'application/json' } });
    globalThis.fetch = async (url) => (String(url).includes('deepai_code/models')
      ? catalog()
      : sse([
      { choices: [{ index: 0, delta: { content: 'ok' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: upstreamUsage },
    ]));

    const plainResponse = await call(false);
    const plain = await plainResponse.json();
    assert.equal(plain.usage.prompt_tokens_details.cached_tokens, 900,
      'a non-streaming caller must see the cache hit');
    // The gateway re-inflates prompt_tokens to include the cached part, as OpenAI does.
    assert.equal(plain.usage.prompt_tokens, 1000, 'prompt_tokens must stay the full prompt');
    assert.equal(plain.usage.completion_tokens, 20);
    // Context usage is the same real numbers, with the window attached. The cached 900 is
    // already inside prompt_tokens, so adding it again would double-count the context.
    assert.equal(plain.context.used_tokens, 1020);
    assert.equal(plain.context.prompt_tokens, 1000);
    assert.equal(plain.context.completion_tokens, 20);
    assert.equal(plain.context.cached_tokens, 900);
    assert.equal(plain.context.window_tokens, 1_048_576);
    assert.equal(plain.context.remaining_tokens, 1_047_556);
    assert.equal(plain.context.used_percent, 0.1);
    const contextHeader = plainResponse.headers.get('x-gateway-context');
    assert.match(contextHeader, /used=1020; prompt=1000; completion=20; cached=900/);
    assert.match(contextHeader, /window=1048576; remaining=1047556; percent=0\.1/);

    // --- Streaming: the only place usage can appear is the final chunk.
    globalThis.fetch = async (url) => (String(url).includes('deepai_code/models')
      ? catalog()
      : sse([
      { choices: [{ index: 0, delta: { content: 'ok' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: upstreamUsage },
    ]));

    const body = await (await call(true)).text();
    const chunks = body.split('\n\n')
      .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
      .map((line) => JSON.parse(line.slice(6)));
    const withUsage = chunks.filter((c) => c.usage !== undefined);
    assert.equal(withUsage.length, 1, 'exactly one chunk may carry usage');
    assert.equal(withUsage[0].usage.prompt_tokens_details.cached_tokens, 900,
      'a streaming caller must see the cache hit in the final chunk');
    assert.equal(withUsage[0].usage.prompt_tokens, 1000);
    assert.equal(withUsage[0].context.used_tokens, 1020,
      'a streaming caller gets the same real context usage in the final chunk');
    assert.equal(withUsage[0].context.window_tokens, 1_048_576);
    // And the gateway asked upstream for it: without this the chunk never arrives.
    assert.ok(body.includes('"content":"ok"'), 'the text still streams');

    // --- A prompt with no cache hit must not invent the field.
    globalThis.fetch = async (url) => (String(url).includes('deepai_code/models')
      ? catalog()
      : sse([
      { choices: [{ index: 0, delta: { content: 'ok' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 100, completion_tokens: 5 } },
    ]));
    const miss = await (await call(false)).json();
    assert.equal(miss.usage.prompt_tokens_details, undefined,
      'no cache hit means no cached_tokens field, not a zero that looks like one');

    // --- The Responses transport reports it under input_tokens_details.
    globalThis.fetch = async (url) => (String(url).includes('deepai_code/models')
      ? catalog()
      : sse([
      { type: 'response.output_text.delta', delta: 'ok' },
      { type: 'response.completed', response: {
        status: 'completed',
        usage: { input_tokens: 1000, output_tokens: 20, input_tokens_details: { cached_tokens: 900 } },
      } },
    ]));
    const responsesBody = await (await http(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${plaintext}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6-astra', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    })).text();
    assert.match(responsesBody, /"cached_tokens":900/,
      'the Responses transport must report its cache hit too');
  } finally {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('missing upstream usage stays unknown instead of being estimated', async () => {
  /*
   * The gateway used to fall back to characters / 4 when DeepAI sent no usage. That number
   * looked exact in the response and silently became the caller's context meter, so a bad
   * approximation was indistinguishable from real accounting. The honest answer is absence:
   * no `usage`, no `context`, no header. DeepAI normally sends usage because the gateway asks
   * for `stream_options.include_usage`, which is the case the test above covers.
   */
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const { hashKey } = await import('../src/keys.js');
  saveAccount(fresh, { apiKey: 'k', username: 'unknown-user', isPro: false });
  const plaintext = 'sk-' + 'u'.repeat(40);
  fresh.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
                 VALUES ('kunknown', 'unknown', 'sk-uuuu', ?, 1, 'unlimited', '[]', 'unknown-user')`)
    .run(hashKey(plaintext));

  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const realFetch = globalThis.fetch;
  const catalog = () => new Response(JSON.stringify(CATALOG_PAYLOAD),
    { status: 200, headers: { 'content-type': 'application/json' } });
  const sse = (chunks) => new Response(
    chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
  const upstream = () => sse([
    { choices: [{ index: 0, delta: { content: 'ok' } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ]);
  globalThis.fetch = async (url) => (String(url).includes('deepai_code/models') ? catalog() : upstream());

  const call = (stream) => realFetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${plaintext}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }], stream }),
  });

  try {
    const response = await call(false);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal('usage' in body, false, 'no upstream usage means no invented usage');
    assert.equal('context' in body, false, 'and no invented context object');
    assert.equal(response.headers.get('x-gateway-context'), null, 'and no invented header');

    const streamed = await (await call(true)).text();
    const chunks = streamed.split('\n\n')
      .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
      .map((line) => JSON.parse(line.slice(6)));
    assert.equal(chunks.some((c) => c.usage !== undefined || c.context !== undefined), false,
      'the final chunk may not carry a guess either');
  } finally {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('a streaming failure is still framed as an event stream', async () => {
  // Regression: the error path wrote `data: {...}` bytes without ever setting
  // the SSE content type, so a client parsing the response as an event stream
  // received an untyped body it could not classify.
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const { hashKey } = await import('../src/keys.js');
  saveAccount(fresh, { apiKey: 'k', username: 'sse-user', isPro: false });
  const plaintext = 'sk-' + 'a'.repeat(40);
  fresh.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
                 VALUES ('ksse', 'sse', 'sk-aaaa', ?, 1, 'unlimited', '[]', 'sse-user')`)
    .run(hashKey(plaintext));

  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // The catalog read is stubbed: it now needs an account key, and letting it go upstream
    // meant this case failed at the catalog - before the stream it is about was opened.
    const restore = stubCatalog();
    // This reaches DeepAI, which rejects the unknown model. The point under test
    // is the response framing, not the upstream verdict, so any non-2xx proves
    // the failure path was taken.
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${plaintext}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'definitely-not-a-real-model',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      }),
    });

    assert.notEqual(response.status, 200, 'the request must have failed');
    assert.match(
      String(response.headers.get('content-type')),
      /text\/event-stream/,
      'a failed stream must still declare the event-stream content type',
    );
    assert.match(String(response.headers.get('cache-control')), /no-cache/);
    const body = await response.text();
    restore();
    assert.match(body, /^data: /, 'the body is SSE');
    assert.match(body, /"error"/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

/* --------------------------------------------------- bugs found in review */

await checkAsync('amounts are converted in the browser, and stay in dollars when they cannot be', async () => {
  /*
   * The server deals only in USD: that is the unit the OpenRouter price table is published
   * in, and storing a converted figure would make the same row mean something different
   * depending on when it was read. The currency is a display choice, made and priced here,
   * so the rate has to be fetched by the browser and the view has to survive not getting it.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const vm = await import('node:vm');
  const root = new URL('..', import.meta.url).pathname;
  const app = readFileSync(join(root, 'public', 'app.js'), 'utf8');

  const TODAY = new Date().toISOString().slice(0, 10);

  /**
   * Boot the client with a chosen currency already stored.
   *
   * @param {string} currency
   * @param {{date?: string, rates?: object, fail?: boolean}|undefined} feed
   */
  const boot = async (currency, feed) => {
    const stored = new Map([['deepai-gateway-currency', currency]]);
    const nodes = new Map();
    const node = () => {
      const n = {
        innerHTML: '', textContent: '', hidden: false, disabled: false, className: '',
        dataset: {}, style: {}, value: '', children: [],
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        addEventListener() {}, appendChild(c) { n.children.push(c); },
        append(...c) { n.children.push(...c); }, remove() {},
        setAttribute(k, v) { n[k] = v; }, getAttribute: (k) => n[k] ?? null,
        closest: () => null, focus() {}, select() {}, insertAdjacentHTML() {}, scrollIntoView() {},
      };
      n.replaceChildren = (...c) => { n.children = Array.from(c); };
      n.querySelector = () => n.children[0] ?? null;
      n.querySelectorAll = () => [];
      return n;
    };
    for (const id of ['view', 'toasts', 'modal', 'modal-title', 'modal-body', 'modal-close',
      'account-badge', 'account-badge-text', 'nav', 'theme-toggle', 'auth-button',
      'locale-button', 'locale-menu', 'locale-flag',
      'currency-button', 'currency-menu', 'currency-sign']) nodes.set(id, node());

    const calls = [];
    const sandbox = {
      document: {
        getElementById: (id) => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); },
        createElement: () => node(), querySelector: () => null, querySelectorAll: () => [],
        addEventListener() {}, documentElement: { lang: '', dataset: {} },
        visibilityState: 'visible', body: node(),
      },
      window: { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), location: { assign() {} } },
      location: { search: '', pathname: '/', hash: '', port: '8787', protocol: 'http:' },
      history: { replaceState() {} },
      localStorage: {
        getItem: (k) => (stored.has(k) ? stored.get(k) : null),
        setItem: (k, v) => stored.set(k, String(v)),
        removeItem: (k) => stored.delete(k),
      },
      navigator: { language: 'en-GB', languages: ['en-GB'] },
      fetch: async (url) => {
        const target = String(url);
        calls.push(target);
        const json = (body, status = 200) => new Response(JSON.stringify(body),
          { status, headers: { 'content-type': 'application/json' } });
        if (target.includes('frankfurter')) {
          if (feed?.fail === true) return new Response('nope', { status: 503 });
          return json({ amount: 1, base: 'USD', date: feed?.date ?? TODAY, rates: feed?.rates ?? {} });
        }
        if (target.includes('/locales/')) return localeResponse();
        if (target.includes('/account')) {
          return json({ ok: true, signedIn: false, username: '', displayName: '', allowance: null,
            balanceLow: false, keyQuota: { used: 0, max: 5, remaining: 5, atLimit: false } });
        }
        return json({ ok: true, models: [] });
      },
      setInterval: () => 0, setTimeout: () => 0, clearInterval() {},
      console, Intl, URLSearchParams, Response, Error, JSON, Math, Number, String, Array,
      Object, Boolean, Date, RegExp, Promise, isNaN, parseInt, parseFloat,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    new vm.Script(app, { filename: 'app.js' }).runInContext(sandbox);
    await new Promise((resolve) => setTimeout(resolve, 80));
    return { sandbox, nodes, stored, calls, rateCalls: () => calls.filter((c) => c.includes('frankfurter')) };
  };

  // --- Dollars need no rate, so the feed is never contacted.
  const dollars = await boot('USD', undefined);
  assert.deepEqual(dollars.rateCalls(), [], 'USD must not fetch a rate');
  assert.equal(vm.runInContext('money(10)', dollars.sandbox), '$10.00');
  assert.equal(vm.runInContext("moneyNote()", dollars.sandbox), '', 'and nothing is said about rates');

  // --- A chosen currency converts the server's dollars.
  const euro = await boot('EUR', { rates: { EUR: 0.9, PLN: 3.95, CHF: 0.83 } });
  assert.equal(euro.rateCalls().length, 1, 'a non-USD currency fetches today\'s rate once');
  assert.equal(vm.runInContext('money(10)', euro.sandbox), '\u20ac9.00', '10 USD becomes 9 EUR');
  assert.equal(vm.runInContext('money(0.005)', euro.sandbox), '\u20ac0.0045', 'sub-cent stays precise');
  assert.match(vm.runInContext('moneyNote()', euro.sandbox), new RegExp(TODAY),
    'and the view says which day\'s rate was used');

  /*
   * Where the sign goes is a property of the currency, not of the language. Polish,
   * Swedish and Czech write the amount first - `21 zl`, never `zl21` - while the others
   * lead with the sign. A sign that is a word rather than a symbol takes a space.
   */
  const shown = (code, amount) => {
    vm.runInContext(`state.currency = '${code}'`, euro.sandbox);
    return vm.runInContext(`money(${amount})`, euro.sandbox);
  };
  assert.equal(shown('PLN', 10), '39.50 z\u0142', 'a trailing currency follows the amount');
  assert.equal(shown('CHF', 10), 'Fr 8.30', 'a currency written as a word is spaced');
  assert.equal(shown('EUR', 10), '\u20ac9.00', 'a leading symbol is not');
  // The amount itself is written the way the reader's language writes numbers.
  vm.runInContext('state.locale = "pl"', euro.sandbox);
  assert.equal(shown('PLN', 10), '39,50 z\u0142',
    'and the decimal separator comes from the language, not from the server');

  // --- A rate from an earlier day is not trusted.
  const stale = await boot('EUR', { date: '2020-01-01', rates: { EUR: 0.9 } });
  assert.equal(vm.runInContext('rateFor("EUR")', stale.sandbox), 0.9,
    'the fetched rate is used, not a stored one from another day');
  assert.equal(stale.rateCalls().length, 1, 'because a stale copy is refetched');

  // --- Without a rate the amounts stay in the dollars the server sent, and it says so.
  const offline = await boot('EUR', { fail: true });
  assert.equal(vm.runInContext('money(10)', offline.sandbox), '$10.00',
    'an unpriceable amount stays in the unit the server used');
  assert.equal(vm.runInContext('ratesUnavailable()', offline.sandbox), true);
  assert.ok(vm.runInContext('moneyNote()', offline.sandbox).includes(LOCALES.en['currency.unavailable']),
    'and the view explains why');

  // --- Switching stores the choice, and the menu offers every currency by sign and code.
  const picker = await boot('USD', { rates: { EUR: 0.9 } });
  await vm.runInContext("setCurrency('EUR')", picker.sandbox);
  assert.equal(picker.stored.get('deepai-gateway-currency'), 'EUR', 'the choice is remembered');
  assert.equal(picker.nodes.get('currency-sign').textContent, '\u20ac', 'the picker shows its sign');
  vm.runInContext('renderCurrencyMenu()', picker.sandbox);
  const options = picker.nodes.get('currency-menu').children.map((child) => child.dataset.currency);
  assert.ok(options.includes('USD') && options.includes('EUR') && options.includes('PLN')
    && options.includes('INR'), 'every currency is offered');
  assert.equal(options.length, vm.runInContext('CURRENCIES.length', picker.sandbox));

  // Like the language menu, an entry is its sign alone; the code is the tooltip, which is
  // what keeps ¥ JPY apart from ¥ CNY without widening the menu.
  const entries = picker.nodes.get('currency-menu').children;
  const euroEntry = entries.find((child) => child.dataset.currency === 'EUR');
  assert.deepEqual(euroEntry.children.map((child) => child.textContent), ['\u20ac'],
    'a currency entry is its sign');
  assert.equal(euroEntry.title, 'EUR Euro', 'with the code and name as a tooltip');
  assert.equal(euroEntry.getAttribute('aria-label'), 'EUR Euro');

  // --- And the server side has no currency at all: one unit, named in the payload.
  const server = readFileSync(join(root, 'src', 'usage.js'), 'utf8')
    + readFileSync(join(root, 'src', 'pricing.js'), 'utf8')
    + readFileSync(join(root, 'src', 'api', 'admin.js'), 'utf8');
  assert.ok(!/\b(EUR|GBP|PLN|INR)\b/.test(server), 'no currency code appears server-side');
  assert.ok(!/frankfurter/.test(server), 'and the gateway never contacts the rate feed');
});

await checkAsync('a balance that was never read does not look like one that was', async () => {
  /*
   * Two things the dashboard got wrong about a failed allowance, both visible to the visitor:
   *
   *  - the top bar fell back to the *label* ("Credits balance"), so an unread balance sat
   *    where a number belongs and read as a value;
   *  - the refresh toast printed the server's internal sentence - "the key was rejected" -
   *    which is English, unexplained, and untranslated in four of the five languages.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const vm = await import('node:vm');
  const root = new URL('..', import.meta.url).pathname;
  const app = readFileSync(join(root, 'public', 'app.js'), 'utf8');

  const boot = async (account) => {
    const nodes = new Map();
    const node = () => {
      const n = {
        innerHTML: '', textContent: '', hidden: false, disabled: false, className: '',
        dataset: {}, style: {}, value: '', children: [], attrs: {},
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        addEventListener() {}, appendChild(c) { n.children.push(c); },
        append(...c) { n.children.push(...c); }, remove() {},
        setAttribute(k, v) { n.attrs[k] = v; n[k] = v; }, getAttribute(k) { return n.attrs[k] ?? null; },
        closest: () => null, focus() {}, select() {}, insertAdjacentHTML() {}, scrollIntoView() {},
      };
      n.replaceChildren = (...c) => { n.children = Array.from(c); };
      n.querySelector = () => n.children[0] ?? null;
      n.querySelectorAll = () => [];
      return n;
    };
    for (const id of ['view', 'toasts', 'modal', 'modal-title', 'modal-body', 'modal-close',
      'account-badge', 'account-badge-text', 'nav', 'theme-toggle', 'auth-button',
      'locale-button', 'locale-menu', 'locale-flag', 'currency-button', 'currency-menu', 'currency-sign']) nodes.set(id, node());
    const sandbox = {
      document: {
        getElementById: (id) => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); },
        createElement: () => node(), querySelector: () => null, querySelectorAll: () => [],
        addEventListener() {}, documentElement: { lang: '', dataset: {} },
        visibilityState: 'visible', body: node(),
      },
      window: { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), location: { assign() {} } },
      location: { search: '', pathname: '/', hash: '' },
      history: { replaceState() {} },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      navigator: { language: 'en-GB', languages: ['en-GB'] },
      fetch: async (url) => {
        // The strings have to be the real ones: this test is about what the visitor reads.
        if (String(url).includes('/locales/')) return localeResponse();
        const payload = String(url).includes('/dashboard')
          ? { account, keys: [], events: [], recent: [], refreshIssue: null }
          : { ok: true, models: [] };
        return new Response(JSON.stringify(payload),
          { status: 200, headers: { 'content-type': 'application/json' } });
      },
      setInterval: () => 0, setTimeout: () => 0, clearInterval() {},
      console, Intl, URLSearchParams, Response, Error, JSON, Math, Number, String, Array,
      Object, Boolean, Date, RegExp, Promise, isNaN, parseInt, parseFloat,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    new vm.Script(app, { filename: 'app.js' }).runInContext(sandbox);
    await new Promise((resolve) => setTimeout(resolve, 60));
    return { sandbox, nodes };
  };

  const base = { ok: true, signedIn: true, username: 'key-abc', allowance: null, balanceLow: false,
    keyQuota: { used: 0, max: 5, remaining: 5, atLimit: false } };

  // --- No balance: a dash and an explanation, never the label.
  const unread = await boot({ ...base, allowance: null });
  vm.runInContext('renderAccountBadge()', unread.sandbox);
  const text = unread.nodes.get('account-badge-text').textContent;
  const label = LOCALES.en['account.credits'];
  assert.notEqual(text, label, `the badge must not show the label "${label}" as a value`);
  assert.equal(text, '-', 'an unread balance is shown as a plain hyphen');
  // The banned characters must not be here, in any spelling - including as an escape, which
  // is how this one got in. The character is built from its code point so that the check
  // itself does not contain it.
  const emDash = String.fromCodePoint(0x2014);
  assert.ok(!app.includes(emDash), 'and not spelled as an escape either');
  assert.equal(unread.nodes.get('account-badge').className, 'badge badge--gray',
    'and is not painted as an active account');
  assert.equal(unread.nodes.get('account-badge').attrs.title, LOCALES.en['account.balanceUnknown'],
    'with a tooltip saying how to read it');

  // --- A balance is shown, and the account reads as active.
  const read = await boot({ ...base, allowance: { balance: '4.5', granted: '10' } });
  vm.runInContext('renderAccountBadge()', read.sandbox);
  assert.equal(read.nodes.get('account-badge-text').textContent, '4.5 Credits');
  assert.equal(read.nodes.get('account-badge').className, 'badge badge--green');

  // --- A refusal is translated, whatever the server's wording was.
  const error = (result) => vm.runInContext(`refreshError(${JSON.stringify(result)})`, read.sandbox);
  for (const code of ['rejected', 'invalidated', 'lane-outdated', 'unreachable', 'http', 'no-key', 'no-account',
    'machine-required', 'social-login-required', 'code-access-missing', 'network-blocked']) {
    const shown = error({ code, error: 'internal english sentence' });
    assert.equal(shown, LOCALES.en[`account.refreshError.${code}`], `${code} must be translated`);
    assert.ok(!shown.includes('internal english sentence'), `${code} must not leak the server wording`);
  }
  /*
   * A sign-in ends with the balance being read, and a failure there is said out loud. This
   * is the case the whole path was built around: the key stores fine, DeepAI refuses the
   * allowance, and the account used to appear with a dash and no explanation.
   */
  assert.match(app, /async function afterSignIn\(\)/, 'sign-in finishes by checking the balance');
  assert.match(app, /await loadAccount\(\);/, 'with a real read, not a guess');
  assert.match(app, /\/dashboard\$\{refresh \? '\?refresh=1' : ''\}/,
    'the dashboard bundles the live balance read into its one request');
  /*
   * The failure is translated from its *code*, not from its message. `api()` throws for
   * `ok:false` with the server's English sentence as the message, which is how "the key was
   * rejected" reached the screen: the code rode along unused and the sentence was shown.
   */
  assert.match(app, /toast\(refreshError\(\{ code: state\.refreshIssue \}\), 'error'\)/,
    'and reports a failure in the visitor\'s language');
  assert.match(app, /toast\(failureMessage\(error\), 'error'\)/, 'other failures go through the same translator');
  assert.match(app, /function failureMessage\(error\)/, 'through one translator for both shapes of failure');
  assert.match(app, /const translated = t\(key\);\n    if \(translated !== key\) return translated;/,
    'which prefers a translated code over the server wording');
  assert.match(app, /return t\('error\.signin'\)/, 'and calls an unknown sign-in failure a sign-in failure');
  assert.match(app, /this\.code = code/, 'and the code survives being thrown');
  // The callback completion is the only sign-in left, and it ends the same way.
  const at = app.indexOf("api('/login/complete'");
  assert.match(app.slice(at, at + 600), /afterSignIn\(\)/, 'the callback sign-in ends in afterSignIn');

  // An unknown code gets a translated line, never the server's own wording: the detail
  // belongs in the log, not in a toast written in the wrong language.
  assert.equal(error({ code: 'brand-new', error: 'internal sentence' }), LOCALES.en['error.refresh']);
  assert.ok(!error({ code: 'brand-new', error: 'internal sentence' }).includes('internal sentence'),
    'the server sentence must not reach the screen at all');
  // No result at all is the request itself having failed, which is the unreachable case.
  assert.equal(error(undefined), LOCALES.en['account.refreshError.unreachable']);

  /*
   * A sign-in failure is not a refresh failure. An unknown code used to fall through to
   * `error.refresh` ("Could not refresh"), which named the wrong operation and made a 403
   * on the login request look like a balance problem.
   */
  const signInError = (failure) => vm.runInContext(`failureMessage(${JSON.stringify(failure)})`, read.sandbox);
  assert.equal(signInError({ code: 'brand-new', message: 'internal sentence' }),
    LOCALES.en['error.signin'], 'an unknown sign-in code gets the sign-in fallback');
  assert.equal(signInError({ message: 'network down' }), LOCALES.en['error.signin'],
    'a request with no code gets the sign-in fallback too');
  assert.ok(!signInError({ code: 'brand-new', message: 'internal sentence' }).includes('internal sentence'),
    'the server sentence must not reach a sign-in toast');
});

await checkAsync('a retired key is told apart from a lane the key still owns', async () => {
  /*
   * DeepAI issues a fresh key on every sign-in and stops accepting the previous one, so a
   * key stored here can be retired by a sign-in that happened somewhere else entirely - the
   * desktop app on the same machine, another browser. Both states used to read as "the key
   * was rejected", which sent the reader to sign in again they had just done.
   *
   * The plain website endpoint answers the same key, so it is the witness: a key it also
   * refuses is retired everywhere, and a key it still accepts points at the Code lane.
   */
  const { checkKey } = await import('../src/deepai/account.js');
  const realFetch = globalThis.fetch;
  const answer = (status, body) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
  });
  let theosStatus = 401;
  // The lane's own answer about the key, which is not the same question the counter answers.
  let laneCatalog = 401;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('/deepai_code/theos')) return answer(theosStatus, { error: { code: 'auth_required' } });
    if (target.includes('/deepai_code/models')) {
      return laneCatalog === 200
        ? answer(200, { models: [{ id: 'glm-5.3-flash' }] })
        : answer(laneCatalog, { error: { code: 'auth_required' } });
    }
    if (target.includes('/get_usage_summary')) return answer(200, { is_authenticated: siteAuthenticated });
    throw new Error(`unexpected upstream: ${target}`);
  };
  let siteAuthenticated = false;

  try {
    const retired = await checkKey('retired-key', AbortSignal.timeout(5000));
    assert.equal(retired.ok, false);
    assert.equal(retired.reason, 'invalidated', 'a key refused by the website too is retired everywhere');

    siteAuthenticated = true;
    const alive = await checkKey('lane-refused-key', AbortSignal.timeout(5000));
    assert.equal(alive.reason, 'code-access-missing',
      'a key the website accepts is alive but is not a DeepAI Code key - its own state, not "rejected"');

    /*
     * And the catalog is not a witness. Measured on a real account: `/models` answers 200 with
     * the full list for an address that `/chat/completions` refuses outright, so a key that
     * can read the catalog may still be unable to send a single request. Nothing is concluded
     * from it.
     */
    laneCatalog = 200;
    const catalogOnly = await checkKey('catalog-only-key', AbortSignal.timeout(5000));
    assert.equal(catalogOnly.ok, false, 'a key the lane refuses is refused, catalog or not');
    laneCatalog = 401;

    // The witness itself failing is not a second reason to invent: the generic refusal stands.
    globalThis.fetch = async (url) => (String(url).includes('/deepai_code/theos')
      ? answer(401, { error: { code: 'auth_required' } })
      : Promise.reject(new Error('network down')));
    const silentWitness = await checkKey('unwitnessed-key', AbortSignal.timeout(5000));
    assert.equal(silentWitness.reason, 'rejected', 'no witness means the old wording, not a guess');

    /*
     * A hosted gateway can complete the browser sign-in and still be refused by the edge
     * before any key is read: measured from a datacenter or Tor exit, the same key that reads
     * 200 from a home connection gets a plain HTML 403 here. It is not a key refusal, and
     * saying it is sends the reader to sign in again for no reason.
     */
    globalThis.fetch = async (url) => {
      assert.ok(String(url).includes('/deepai_code/theos'),
        'an edge refusal is final; the site witness is not asked');
      return new Response('<html><head><title>403 Forbidden</title></head></html>', {
        status: 403, headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    };
    const edgeRefusal = await checkKey('hosted-key', AbortSignal.timeout(5000));
    assert.equal(edgeRefusal.ok, false);
    assert.equal(edgeRefusal.reason, 'network-blocked',
      'a plain HTML 403 describes the network, not the key');

    // The same condition comes back as JSON from some egress addresses.
    globalThis.fetch = async (url) => {
      assert.ok(String(url).includes('/deepai_code/theos'));
      return answer(401, { error: { code: 'not_available' } });
    };
    const noRoute = await checkKey('hosted-key', AbortSignal.timeout(5000));
    assert.equal(noRoute.ok, false);
    assert.equal(noRoute.reason, 'network-blocked',
      'not_available is about the route, not the account');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await checkAsync('a refused balance is explained in the visitor\'s language', async () => {
  /*
   * The whole path, end to end, because this is where the bug lived.
   *
   * `api()` throws for `{ok: false}` - it does not return it - and it threw with the
   * server's English sentence as the message. So every handler that checked `result.ok`
   * had a dead branch, the `code` the server sent was dropped on the floor, and the toast
   * read "the key was rejected": an internal phrase, in one language, with no advice.
   *
   * The code now rides along on the error and is what gets translated.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const vm = await import('node:vm');
  const root = new URL('..', import.meta.url).pathname;
  const app = readFileSync(join(root, 'public', 'app.js'), 'utf8');

  const nodes = new Map();
  const node = () => {
    const n = {
      innerHTML: '', textContent: '', hidden: false, disabled: false, className: '',
      dataset: {}, style: {}, value: '', children: [], attrs: {},
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener() {}, appendChild(c) { n.children.push(c); },
      append(...c) { n.children.push(...c); }, remove() {},
      setAttribute(k, v) { n.attrs[k] = v; }, getAttribute(k) { return n.attrs[k] ?? null; },
      closest: () => null, focus() {}, select() {}, insertAdjacentHTML() {}, scrollIntoView() {},
    };
    n.replaceChildren = (...c) => { n.children = Array.from(c); };
    n.querySelector = () => n.children[0] ?? null;
    n.querySelectorAll = () => [];
    return n;
  };
  for (const id of ['view', 'toasts', 'modal', 'modal-title', 'modal-body', 'modal-close',
    'account-badge', 'account-badge-text', 'nav', 'theme-toggle', 'auth-button',
    'locale-button', 'locale-menu', 'locale-flag', 'currency-button', 'currency-menu', 'currency-sign']) nodes.set(id, node());

  const sandbox = {
    document: {
      getElementById: (id) => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); },
      createElement: () => node(), querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, documentElement: { lang: '', dataset: {} },
      visibilityState: 'visible', body: node(),
    },
    window: { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), location: { assign() {} } },
    location: { search: '', pathname: '/', hash: '', port: '8787', protocol: 'http:' },
    history: { replaceState() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { language: 'en-GB', languages: ['en-GB'] },
    fetch: async (url) => {
      const target = String(url);
      const json = (body, status = 200) => new Response(JSON.stringify(body),
        { status, headers: { 'content-type': 'application/json' } });
      if (target.includes('/locales/')) return localeResponse();
      if (target.includes('/login/complete')) return json({ ok: true, username: 'someone' });
      // The server answers 200 with `ok: false`, exactly as `/account/refresh` does.
      if (target.includes('/account/refresh')) {
        return json({ ok: false, code: 'rejected', error: 'the key was rejected by DeepAI' });
      }
      if (target.includes('/dashboard')) {
        return json({
          account: { ok: true, signedIn: true, username: 'someone', allowance: null, balanceLow: false,
            keyQuota: { used: 0, max: 5, remaining: 5, atLimit: false } },
          refreshIssue: 'rejected', keys: [], events: [], recent: [],
        });
      }
      if (target.includes('/account')) {
        return json({ ok: true, signedIn: true, username: 'someone', allowance: null, balanceLow: false,
          keyQuota: { used: 0, max: 5, remaining: 5, atLimit: false } });
      }
      return json({ ok: true, models: [] });
    },
    setInterval: () => 0, setTimeout: () => 0, clearInterval() {},
    console, Intl, URLSearchParams, Response, Error, JSON, Math, Number, String, Array,
    Object, Boolean, Date, RegExp, Promise, isNaN, parseInt, parseFloat,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  new vm.Script(app, { filename: 'app.js' }).runInContext(sandbox);
  await vm.runInContext('loadLocale("en")', sandbox);

  // The threw-not-returned shape is the one that must be handled.
  const thrown = await vm.runInContext(
    'api("/account/refresh", { method: "POST" }).then(() => null, (e) => ({ code: e.code, message: e.message }))',
    sandbox,
  );
  assert.equal(thrown.code, 'rejected', 'the code survives being thrown');
  assert.equal(thrown.message, 'the key was rejected by DeepAI', 'and the server wording is kept for the log');
  assert.equal(vm.runInContext('failureMessage({ code: "rejected", message: "internal" })', sandbox),
    LOCALES.en['account.refreshError.rejected'], 'which is what the visitor is shown');

  // And through the real sign-in path, which is where it was visible.
  vm.runInContext("$('browser-paste').value = 'http://127.0.0.1:8787/callback?code=x&state=y';", sandbox);
  await vm.runInContext('finishBrowserLogin()', sandbox);
  const shown = nodes.get('toasts').children.map((c) => c.textContent).filter(Boolean);
  assert.ok(shown.includes(LOCALES.en['account.refreshError.rejected']),
    'a sign-in whose balance cannot be read says so, translated');
  assert.ok(!shown.some((m) => m.includes('the key was rejected')),
    'and never shows the server\'s internal sentence');
});

await checkAsync('the key checker tells the three refusals apart', async () => {
  /*
   * `scripts/check-key.js` exists because three different answers - the key is unknown, the
   * key is real but not enabled for DeepAI Code, and the gateway speaks a retired lane
   * revision - all read as "no" from the dashboard, and each needs a different fix. It talks
   * to DeepAI, so what is checked here is that it refuses to run without a key and that the
   * verdicts it can print are the three documented ones; the requests themselves are
   * exercised by hand against the live service.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const root = new URL('..', import.meta.url).pathname;
  const script = join(root, 'scripts', 'check-key.js');
  const source = readFileSync(script, 'utf8');

  // `--account` reads the stored key, so a secret does not have to be pasted into a terminal.
  assert.match(source, /--account/, 'the checker can read the key from the database');
  assert.match(source, /DATABASE/, 'using the same variable the server does');
// A key pasted as an argument is visible in `ps`; the checker only reads stdin.
assert.match(source, /--stdin/, 'a key can be piped in without entering argv');
assert.ok(!/key = args\[0\]/.test(source), 'and an argument is never treated as a key');

  // No key: a usage message rather than a request.
  const bare = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(bare.status, 2, 'running it with no key must fail');
  assert.match(bare.stderr, /Usage: node scripts\/check-key\.js/, 'and say how to run it');
  assert.match(bare.stderr, /deepai\.org\/dashboard\/profile/, 'and where a key comes from');

  // The three verdicts, each reachable.
  for (const verdict of ['the gateway lane revision is retired', 'the key works for DeepAI Code',
    'the key is real, but DeepAI Code does not accept it', 'DeepAI does not know this key at all']) {
    assert.ok(source.includes(verdict), `missing verdict: ${verdict}`);
  }
  // And it must never print the key it was given.
  assert.ok(!/console\.log\([^)]*\bkey\b\s*\)/.test(source), 'the key must not be printed');
  assert.match(source, /LANE_VERSION/, 'and it reports the revision it sent, not a guessed one');
});

await checkAsync('every Code-lane request identifies the machine, as the app does', async () => {
  /*
   * Read out of the DeepAI Code app itself (0.3.18, `app.asar`), because it is documented
   * nowhere else:
   *
   *   const DEEPAI_MACHINE_HEADER = "X-DeepAI-Code-Machine";   // sha256(machine uuid)
   *
   * and its own comment says the server "withholds the grant from a build that omits it".
   * A gateway without it is such a build, so every request to `/deepai_code` carries it
   * beside the lane revision.
   */
  const { LANE_HEADERS, LANE_VERSION, requestHeaders } = await import('../src/deepai/wire.js');
  const { MACHINE_HEADER, machineHeaders, machineId } = await import('../src/deepai/machine.js');

  assert.equal(MACHINE_HEADER, 'X-DeepAI-Code-Machine', 'the header name the app uses');
  assert.equal(LANE_HEADERS['X-DeepAI-Code-Theos'], LANE_VERSION);

  // The identifier is hashed, never sent raw, and the digest is what goes on the wire.
  const fake = machineHeaders({ DEEPAI_MACHINE_ID: 'a-named-machine' });
  assert.equal(fake[MACHINE_HEADER], 'a-named-machine',
    'an operator naming the machine gets exactly that value');
  assert.equal(machineId({ DEEPAI_MACHINE_ID: 'a-named-machine' }), 'a-named-machine');

  // Detected values are digests: 64 hex characters, or nothing when a host has no id.
  const detected = machineId({});
  assert.ok(detected === '' || /^[0-9a-f]{64}$/.test(detected),
    `a detected id must be a sha256 digest or empty, saw ${detected.slice(0, 16)}`);

  /*
   * A host with no identifier sends no header rather than an empty one - which is what the
   * app does, and what makes the server answer `machine_required` instead of guessing.
   */
  assert.deepEqual(machineHeaders({ DEEPAI_MACHINE_ID: 'x' }), { [MACHINE_HEADER]: 'x' });

  // And it reaches the streaming request headers too, not only the JSON ones.
  const streaming = requestHeaders({ apiKey: 'k', sessionId: 's' });
  for (const name of ['X-DeepAI-Code-Theos', MACHINE_HEADER]) {
    if (name === MACHINE_HEADER && machineId() === '') continue;
    assert.ok(streaming[name] !== undefined, `${name} must be on a streaming request`);
  }
  assert.equal(streaming[MACHINE_HEADER], machineId(),
    'and be the same value the other requests carry');

  /*
   * The identity must survive a host that has none. A container routinely lacks both
   * `/sys/class/dmi/id/product_uuid` and `/etc/machine-id`, and DeepAI then answers
   * `machine_required` - which is what a deployment saw, reading as a key problem.
   *
   * The gateway has what the app does not: a database that outlives it. The digest is
   * generated once and kept in `meta`, so the identity survives restarts without anyone
   * setting a variable.
   */
  const { openDatabase } = await import('../src/db.js');
  const { storedMachineId, installMachineId } = await import('../src/deepai/machine.js');
  const fresh = openDatabase(':memory:');
  const first = storedMachineId(fresh);
  assert.match(first, /^[0-9a-f]{64}$/, 'a generated identity has the digest shape the app sends');
  assert.equal(storedMachineId(fresh), first, 'and is reused, not regenerated, on every read');
  assert.equal(fresh.prepare('SELECT value FROM meta WHERE key = ?').get('machine_id').value, first,
    'because it is stored in the database');

  // A second database is a different gateway, and gets its own identity.
  const other = openDatabase(':memory:');
  assert.notEqual(storedMachineId(other), first, 'two gateways are two machines');

  // And the installed value is what the headers then carry.
  installMachineId('named-by-the-operator');
  assert.equal(machineId(), 'named-by-the-operator');
  installMachineId('');
  assert.equal(machineId(), '', 'an installed empty value is respected, not silently replaced');
  /*
   * And the whole chain the server runs, because the pieces working separately is not the
   * same as them working together: something must *install* the value, or every header
   * keeps using whatever detection found - which on the host this matters for is nothing.
   */
  const { installMachineIdFromDatabase } = await import('../src/deepai/machine.js');
  const { codeHeaders } = await import('../src/deepai/wire.js');
  const wired = openDatabase(':memory:');
  const installed = installMachineIdFromDatabase(wired, () => {});
  assert.ok(installed !== '', 'the server resolves an identity');
  assert.equal(codeHeaders()[MACHINE_HEADER], installed,
    'and the headers carry the one it resolved, not a stale detection');

  // Cleared, so the value does not leak into whatever runs after this test.
  installMachineId(undefined);
});

await checkAsync('a retired lane revision is reported as the gateway problem it is', async () => {
  /*
   * DeepAI reads one version from the request: `X-DeepAI-Code-Theos`. It is the lane
   * protocol revision, not this gateway's version, and a retired one is refused with
   * `426 lane_version_unsupported` - before the key is read, and with a body that tells the
   * reader to "update the app", which a client of this gateway does not have.
   *
   * Sending `1` stopped working exactly that way. The header therefore comes from one named
   * constant, and a 426 is turned into a message that names the cause.
   */
  const { LANE_HEADERS, LANE_VERSION, errorFor } = await import('../src/deepai/wire.js');

  assert.equal(LANE_HEADERS['X-DeepAI-Code-Theos'], LANE_VERSION, 'the header carries the constant');
  // `1` and `2` were retired by DeepAI; anything at or below them would send every request
  // into the 426 path, which is the outage this guards against.
  assert.ok(Number(LANE_VERSION) >= 3, `lane revision ${LANE_VERSION} is retired`);

  // The mapping: a 426 is the lane, and says so rather than repeating "update the app".
  const retired = await errorFor(new Response(
    JSON.stringify({ error: { message: 'This version of DeepAI Code is no longer supported. Please update the app.', code: 'lane_version_unsupported' } }),
    { status: 426 },
  ), 'DeepAI Code');
  assert.equal(retired.status, 426, 'the status is passed through');
  assert.equal(retired.code, 'LANE_OUTDATED', 'with a code that names the cause');
  assert.match(retired.message, /retired lane revision/, 'and a message that names it');
  assert.match(retired.message, /not a problem with the request or the key/,
    'so the reader does not go looking for a bad key');

  // Other statuses keep their meanings: this must not become a catch-all.
  const auth = await errorFor(new Response('{}', { status: 401 }), 'DeepAI Code');
  assert.equal(auth.code, 'AUTH');
  const limited = await errorFor(new Response('{}', { status: 429 }), 'DeepAI Code');
  assert.equal(limited.code, 'RATE_LIMIT');
  const broken = await errorFor(new Response('{}', { status: 500 }), 'DeepAI Code');
  assert.equal(broken.code, 'PROVIDER_ERROR');
});

await checkAsync('the text stays inside the characters a keyboard can reach', async () => {
  /*
   * The line, written down so it does not have to be remembered:
   *
   * Forbidden are the typographic tells of machine-written prose - the em dash, the
   * ellipsis character, arrows, non-breaking spaces, the multiplication sign - and every
   * decorative quotation mark: the curly ones, the low-high ones Polish and German use, the
   * Spanish guillemets, the typographic apostrophe. Quotes are plain in every language.
   *
   * Allowed are the characters a language cannot do without: the diacritics AltGr produces,
   * and the inverted question and exclamation marks Spanish writes at the start of a
   * sentence. There is no plain equivalent of `¿`, so removing it would be correcting a
   * language rather than cleaning it.
   *
   * The flag emoji are the one deliberate exception: the language switcher shows a flag.
   */
  const { readFileSync, readdirSync, statSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = new URL('..', import.meta.url).pathname;

  const TYPEABLE = new Set([...'~`1234567890!@#$%^&*()-=_+qwertyuiop[]\\{}|asdfghjkl:";\'zxcvbnm,./<>?QWERTYUIOPLKJHGFDSAZXCVBNM']);
  const WHITESPACE = new Set([' ', '\t', '\n', '\r']);
  // Orthography with no plain equivalent: the marks Spanish opens a sentence with, and
  // the danda that ends a Hindi sentence in place of a full stop.
  const LANGUAGE_PUNCTUATION = new Set(['\u00bf', '\u00a1', '\u0964', '\u0965']);
  /*
   * Currency signs, for the same reason: `EUR` has no plain spelling of its sign, and the
   * picker exists to show one. Each is a currency the rate feed publishes, so the list
   * cannot drift from the conversions the dashboard offers.
   */
  const CURRENCY_SIGNS = new Set(['\u20ac', '\u00a3', '\u00a5', '\u20b9']);
  /*
   * A script is letters plus the marks that attach to them. Devanagari writes its vowels as
   * combining signs, so `\p{L}` alone would report `हिन्दी` as untypeable - they are the
   * Hindi equivalent of the diacritics AltGr produces.
   */
  const isScript = (char) => /[\p{L}\p{M}]/u.test(char);
  const isFlag = (code) => code >= 0x1f1e6 && code <= 0x1f1ff;

  const walk = (dir, out = []) => {
    for (const entry of readdirSync(dir)) {
      if (['node_modules', '.git', 'data', 'backups', 'assets'].includes(entry)) continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full, out);
      else if (!/\.(png|ico|jpg|jpeg|gif|webp)$/i.test(full)) out.push(full);
    }
    return out;
  };

  const offences = [];
  for (const file of walk(root)) {
    const text = readFileSync(file, 'utf8');
    const lines = text.split('\n');
    lines.forEach((line, index) => {
      /*
       * Escapes are decoded before the scan.
       *
       * A `\u`-escaped character is six ASCII characters to this reader and one character
       * to the browser, so an escaped em dash used to pass a scan meant to keep em dashes out,
       * which is how one got into the balance placeholder after this test was written to
       * keep it out: the raw line passed, and the page rendered the dash. Decoding first
       * means an escape is judged by what it becomes, not by how it is spelled.
       */
      const decoded = line.replace(/\\u\{?([0-9a-fA-F]{4,6})\}?/g,
        (_match, hex) => String.fromCodePoint(parseInt(hex, 16)));
      for (const [text, escaped] of [[line, false], [decoded, decoded !== line]]) {
        let column = 0;
        for (const char of text) {
          const code = char.codePointAt(0);
          if (TYPEABLE.has(char) || WHITESPACE.has(char) || code < 0x80) { column += 1; continue; }
          if (isScript(char) || LANGUAGE_PUNCTUATION.has(char) || CURRENCY_SIGNS.has(char) || isFlag(code)) { column += 1; continue; }
          if (offences.length < 20) {
            const how = escaped ? ' (as an escape)' : '';
            offences.push(`${file.replace(root, '')}:${index + 1}:${column} ${JSON.stringify(char)} U+${code.toString(16).toUpperCase()}${how}`);
          }
          column += 1;
        }
      }
    });
  }

  assert.deepEqual(offences, [], 'characters outside the typeable set');
});

await checkAsync('the defaults a fresh clone gets are the documented ones', async () => {
  /*
   * A clone with no `.env` has to work and has to behave the way the README says. The
   * notable default is `HOST`: a gateway exists to be reached from other machines, so it
   * binds every interface - which is also why the README says plainly that this exposes the
   * dashboard, and why `.env.example` explains how to keep it local.
   */
  const { readFileSync, readdirSync, statSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { config } = await import('../server.js');
  const root = new URL('..', import.meta.url).pathname;

  const defaults = config({});
  assert.equal(defaults.host, '0.0.0.0', 'a fresh clone must be reachable from the network');
  assert.equal(defaults.port, 8787);
  // There is no `callbackLogin` default any more: DeepAI's sign-in is the only way in, so it
  // is always served and there is nothing to opt into.
  assert.ok(!('callbackLogin' in defaults), 'the sign-in is not a setting');
  assert.equal(defaults.forgetAccountAfterDays, 0, 'retention is opt-in');
  assert.equal(defaults.logRequests, true);
  assert.equal(defaults.githubNotice, true, 'the GitHub notice is on unless asked off');
  assert.equal(config({ GITHUB_NOTICE: '0' }).githubNotice, false, 'GITHUB_NOTICE=0 turns it off');

  // Every setting the code reads is offered in `.env.example`, and nothing else is: an
  // example that drifts is worse than none, because it looks authoritative.
  const example = readFileSync(join(root, '.env.example'), 'utf8');
  /*
   * Every source file, not just `server.js`: a setting is read where it is used, and the
   * machine identity is read in `src/deepai/machine.js`. Scanning one file made a documented
   * variable look invented.
   */
  const sources = new Set();
  const collect = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) collect(full);
      else if (full.endsWith('.js')) sources.add(readFileSync(full, 'utf8'));
    }
  };
  collect(join(root, 'src'));
  sources.add(readFileSync(join(root, 'server.js'), 'utf8'));
  const read = new Set([...sources].flatMap((text) => [...text.matchAll(/env\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1])));
  const offered = new Set([...example.matchAll(/^#?([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));

  assert.deepEqual([...read].filter((name) => !offered.has(name)).sort(), [],
    'settings the code reads but the example omits');
  assert.deepEqual([...offered].filter((name) => !read.has(name)).sort(), [],
    'settings the example offers that nothing reads');

  // And it must be committable, or the clone instructions cannot be followed.
  const ignore = readFileSync(join(root, '.gitignore'), 'utf8');
  assert.ok(!/^\.env\.example$/m.test(ignore), '.env.example must not be ignored');
});

await checkAsync('inactive accounts are forgotten only when a deployment asks for it', async () => {
  /*
   * This is the one setting that deletes data on its own, so the tests are about what it
   * must *not* do as much as what it does: off by default, off for anything unparsable,
   * and never a way to lose an account that is still being used.
   */
  const { openDatabase } = await import('../src/db.js');
  const { forgetInactiveAccounts, saveAccount, touchAccount, readAccount, listAccounts } = await import('../src/store.js');
  const { record } = await import('../src/usage.js');
  const { config } = await import('../server.js');

  const DAY = 24 * 60 * 60_000;
  const now = Date.now();

  // --- The setting is off unless a positive whole number of days is given.
  for (const [value, expected] of [
    [undefined, 0], ['', 0], ['   ', 0], ['0', 0], ['-1', 0], ['-30', 0],
    ['abc', 0], ['1.5', 1], ['30', 30], [' 90 ', 90],
  ]) {
    assert.equal(config({ FORGET_ACCOUNT_AFTER_DAYS: value }).forgetAccountAfterDays, expected,
      `FORGET_ACCOUNT_AFTER_DAYS=${JSON.stringify(value)} must read as ${expected}`);
  }

  // --- A fresh database lands on the current schema version, whatever it is.
  const older = openDatabase(':memory:');
  const { SCHEMA_VERSION: OPENED_VERSION } = await import('../src/db.js');
  assert.equal(older.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version').value,
    String(OPENED_VERSION));
  const columns = older.prepare('PRAGMA table_info(accounts)').all().map((row) => row.name);
  assert.ok(columns.includes('last_seen_at'), 'the accounts table must carry last_seen_at');
  saveAccount(older, { apiKey: 'k-old', username: 'backfilled', isPro: false });
  assert.equal(
    typeof older.prepare('SELECT last_seen_at FROM accounts WHERE username = ?').get('backfilled').last_seen_at,
    'number',
    'a new account is stamped with activity, never left NULL',
  );

  // --- The sweep itself.
  const db = openDatabase(':memory:');
  saveAccount(db, { apiKey: 'k1', username: 'idle-40d', isPro: false });
  saveAccount(db, { apiKey: 'k2', username: 'idle-2d', isPro: false });
  saveAccount(db, { apiKey: 'k3', username: 'fresh', isPro: false });

  // A key owned by the idle account, to prove keys go with it.
  db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
              VALUES ('kold', 'old key', 'sk-old', 'hash', 1, 'unlimited', '[]', 'idle-40d')`).run();
  // Usage history for that key: it must survive the account being forgotten.
  record(db, { keyId: 'kold', keyName: 'old key', owner: 'idle-40d', model: 'glm-5.3-flash', totalTokens: 42, ok: true });

  const setSeen = (username, ms) => db.prepare('UPDATE accounts SET last_seen_at = ? WHERE username = ?').run(ms, username);
  setSeen('idle-40d', now - 40 * DAY);
  setSeen('idle-2d', now - 2 * DAY);
  setSeen('fresh', now - 60_000);

  // Off: nothing is removed, however idle.
  assert.deepEqual(forgetInactiveAccounts(db, { days: 0, now }), [], 'zero days must remove nothing');
  assert.equal(listAccounts(db).length, 3, 'and must not touch the table');

  // Thirty days: only the account idle for longer than that.
  const removed = forgetInactiveAccounts(db, { days: 30, now });
  assert.deepEqual(removed.map((r) => r.username), ['idle-40d']);
  assert.equal(removed[0].keys, 1, 'the report says how many keys went with it');
  assert.equal(removed[0].idleDays, 40, 'and how long it had been idle');

  const survivors = listAccounts(db).map((a) => a.username).sort();
  assert.deepEqual(survivors, ['fresh', 'idle-2d'], 'an account used inside the window stays');
  assert.equal(readAccount(db, 'idle-40d'), undefined, 'the forgotten account is gone');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM api_keys WHERE owner_username = ?').get('idle-40d').n, 0,
    'its gateway keys are gone too');
  // History is what a bill is read from, so it outlives the account.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage WHERE owner_username = ?').get('idle-40d').n, 1,
    'usage history survives the account being forgotten');

  // --- Activity keeps an account alive: a touch moves it out of the window.
  saveAccount(db, { apiKey: 'k4', username: 'revived', isPro: false });
  setSeen('revived', now - 40 * DAY);
  assert.equal(touchAccount(db, 'revived', now), true, 'an old timestamp is written');
  assert.equal(touchAccount(db, 'revived', now + 1000), false, 'and a recent one is not written again');
  assert.deepEqual(forgetInactiveAccounts(db, { days: 30, now }).map((r) => r.username), [],
    'an account touched just now must not be swept');

  // A touch for an account that does not exist is not an error, just nothing to do.
  assert.equal(touchAccount(db, 'nobody', now), false);
});

await checkAsync('every language is complete and agrees on its placeholders', async () => {
  /*
   * The translations are data, so the failure mode is silent: a missing key renders as the
   * key itself, and a translation that drops `{source}` renders a sentence with a hole in
   * it. Neither shows up as an error at runtime, so both are checked here.
   */
  const english = LOCALES.en;
  assert.ok(english !== undefined, 'the English strings must exist: they are the fallback');
  assert.ok(Object.keys(english).length > 100, `expected a full set of strings, saw ${Object.keys(english)?.length}`);

  /*
   * A value is a string, or - for a phrase whose wording depends on the number - an object
   * of plural forms. Both are compared as a *set* of placeholders and tags across every
   * form, because Polish legitimately has more forms than English does.
   */
  const formsOf = (value) => (typeof value === 'string' ? [value] : Object.values(value ?? {}));
  const placeholdersIn = (value) => [...new Set(formsOf(value)
    .flatMap((form) => [...String(form).matchAll(/\{(\w+)\}/g)].map((m) => m[1])))].sort().join(',');
  const tagsIn = (value) => [...new Set(formsOf(value)
    .flatMap((form) => [...String(form).matchAll(/<\/?([a-z]+)>/g)].map((m) => m[1])))].sort().join(',');

  for (const code of LOCALE_CODES) {
    const strings = LOCALES[code];
    assert.ok(strings !== undefined, `${code}.json must exist`);

    const missing = Object.keys(english).filter((key) => !(key in strings));
    const extra = Object.keys(strings).filter((key) => !(key in english));
    assert.deepEqual(missing, [], `${code}.json is missing keys`);
    assert.deepEqual(extra, [], `${code}.json has keys English does not`);

    for (const [key, value] of Object.entries(strings)) {
      const forms = formsOf(value);
      assert.ok(forms.length > 0, `${code}.${key} must have at least one form`);
      assert.ok(
        forms.every((form) => typeof form === 'string' && form.trim() !== ''),
        `${code}.${key} must not be empty`,
      );
      if (typeof value === 'object') {
        // A plural entry must carry the fallback every language falls back to.
        assert.ok(typeof value.other === 'string', `${code}.${key} must have an \`other\` form`);
      }
      // A dropped placeholder is a sentence that renders with a gap; a dropped tag is
      // markup shown as text.
      assert.equal(placeholdersIn(value), placeholdersIn(english[key]),
        `${code}.${key} must keep the same placeholders as English`);
      assert.equal(tagsIn(value), tagsIn(english[key]),
        `${code}.${key} must keep the same HTML tags as English`);
    }
  }

  /*
   * Every key must be reachable from the code.
   *
   * This is not tidiness: an unreferenced key is how a lost edit looks. A conversion that
   * was never applied leaves the English hardcoded in the markup *and* the key unused, and
   * that pair is what this catches - it found the account badge still rendering a literal
   * "Credits" after the conversion had been dropped by a failed script.
   */
  const { join } = await import('node:path');
  const root = new URL('..', import.meta.url).pathname;
  const app = readFileSync(join(root, 'public', 'app.js'), 'utf8');
  const html = readFileSync(join(root, 'public', 'index.html'), 'utf8');
  /*
   * The Models page is drawn by the server, so its labels are named in `src/web/render.js`
   * rather than in the client or the shell. Those keys are just as live as the rest.
   */
  const server = readFileSync(join(root, 'src', 'web', 'render.js'), 'utf8');
  const sources = [app, server];
  const used = new Set();
  /*
   * Any string literal in the client that names a key the locale file has.
   *
   * The obvious pattern - the key right after `t(` - misses the ways a key can be *chosen*
   * rather than typed in place, and `t(model.premier ? 'a' : 'b')` was a real key it read as
   * an orphan. Rather than teach this a little grammar, any literal that matches a key in the
   * locale file counts as referenced. It is generous on purpose: the question is whether
   * anything can ask for the key, and a key named in the client - in a call, in a ternary, in
   * a table - can be asked for.
   *
   * It still catches what it is for: a key that nothing names at all is still unnamed, which
   * is how the abandoned `common.logIn` was found.
   */
  for (const source of sources) {
    for (const m of source.matchAll(/'([a-z][a-zA-Z]*\.[a-zA-Z][\w.]*)'/g)) {
      if (english[m[1]] !== undefined) used.add(m[1]);
    }
  }
  /*
   * Keys built at runtime from a stable family: `t(`status.${status}`)`. The family is read
   * out of the source rather than listed here, because a list has to be remembered - and the
   * first draft of this check flagged a whole family of legitimate keys for that reason.
   */
  for (const m of app.matchAll(/([a-zA-Z][\w.]*)\.\$\{/g)) {
    for (const key of Object.keys(english)) if (key.startsWith(`${m[1]}.`)) used.add(key);
  }
  for (const m of html.matchAll(/data-i18n(?:-attr)?="([^"]+)"/g)) {
    for (const pair of m[1].split(',')) {
      for (const part of pair.split(':')) {
        const value = part.trim();
        if (value.includes('.')) used.add(value);
      }
    }
  }
  const orphaned = Object.keys(english).filter((key) => !used.has(key));
  assert.deepEqual(orphaned, [], 'locale keys nothing references');

  // English must not have been translated into itself for any key a translator touched.
  assert.notEqual(LOCALES.pl['common.cancel'], english['common.cancel'],
    'a translation must actually differ from English');
});

await checkAsync('a dialog and a tooltip speak the visitor\'s language too', async () => {
  /*
   * Reported from the page: clicking "Usuń" on a key opened a confirmation written in English.
   *
   * Five sentences were hardcoded in the client rather than asked of the locale file, so the
   * dialog was English in every language - and because the text never reached the locale file,
   * nothing in the test suite could see it either. The same was true of the model pill tooltip.
   *
   * Currency names were the third case, and were deliberate: the code said a currency "says the
   * same thing in every language the dashboard speaks". It does not - "British Pound" is
   * English, and it was what a Polish visitor read. `Intl.DisplayNames` answers with the right
   * name in whatever language is loaded, so no table is needed.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = new URL('..', import.meta.url).pathname;
  const app = readFileSync(join(root, 'public', 'app.js'), 'utf8');

  // The sentences are gone from the source: asking for them is the only way to show them.
  for (const gone of ['Revoke this key?', 'is deleted and stops working immediately',
    'This cannot be undone', 'Usage already recorded is kept', 'Revoke key',
    'Premium - billed in Credits', 'Free - unmetered']) {
    assert.ok(!app.includes(gone), `${JSON.stringify(gone)} must not be hardcoded in the client`);
  }

  // And they are asked for, with the key name as a parameter rather than joined into the text,
  // so a translation can put it where its own grammar wants it.
  for (const key of ['keys.revokeTitle', 'keys.revokeLine1', 'keys.revokeLine2',
    'keys.revokeLine3', 'keys.revokeConfirm', 'models.pillPremium', 'models.pillFree']) {
    assert.ok(app.includes(`'${key}'`), `${key} must be referenced by the client`);
  }
  assert.match(app, /t\('keys\.revokeLine1', \{ name: key\.name \}\)/,
    'the key name is a placeholder, not concatenation');

  // Currency names come from the browser, which knows them in every language.
  assert.match(app, /new Intl\.DisplayNames\(\[state\.locale\], \{ type: 'currency' \}\)/,
    'currency names are localised through Intl.DisplayNames');
  assert.match(app, /function currencyName\(entry\)/, 'behind one helper');
  // The English name in the table is the fallback, so a browser without the API still names it.
  assert.match(app, /currencyName\(entry\)/, 'and the tooltip uses it');
  assert.ok(!/\$\{entry\.label\}/.test(app), 'the English label must no longer be shown directly');

  // Every language carries them, and the one with a placeholder carries it everywhere.
  const locales = Object.fromEntries(['en', 'pl', 'de', 'es', 'hi'].map((code) =>
    [code, JSON.parse(readFileSync(join(root, 'public', 'locales', `${code}.json`), 'utf8'))]));
  for (const [code, strings] of Object.entries(locales)) {
    for (const key of ['keys.revokeTitle', 'keys.revokeLine1', 'keys.revokeLine2',
      'keys.revokeLine3', 'keys.revokeConfirm', 'models.pillPremium', 'models.pillFree']) {
      assert.equal(typeof strings[key], 'string', `${code} is missing ${key}`);
      assert.ok(strings[key].trim() !== '', `${code} has an empty ${key}`);
    }
    assert.ok(strings['keys.revokeLine1'].includes('{name}'),
      `${code} must keep the name placeholder in the first line`);
    /*
     * A translated dialog must not have picked up the decorative characters this project bans.
     * The characters are built from their code points rather than written as escapes: the
     * character test decodes escapes before judging them, so spelling one here would make this
     * file fail the very rule it is checking.
     */
    const banned = [0x2018, 0x2019, 0x201c, 0x201d, 0x2014, 0x2026].map((cp) => String.fromCodePoint(cp));
    for (const key of ['keys.revokeTitle', 'keys.revokeLine1', 'keys.revokeLine2',
      'keys.revokeLine3', 'keys.revokeConfirm']) {
      assert.ok(!banned.some((character) => strings[key].includes(character)),
        `${code}.${key} contains a character the project bans`);
    }
  }
});

await checkAsync('the language switcher offers every language and remembers the choice', async () => {
  /*
   * The switcher sits to the right of the theme toggle, shows the active language as a
   * flag, and opens a menu of all of them. It has to work from the JSON files on disk
   * rather than from anything baked into the page.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const vm = await import('node:vm');
  const root = new URL('..', import.meta.url).pathname;
  const app = readFileSync(join(root, 'public', 'app.js'), 'utf8');
  const html = readFileSync(join(root, 'public', 'index.html'), 'utf8');
  const css = readFileSync(join(root, 'public', 'app.css'), 'utf8');

  /*
   * The menus are sized to what they hold. Both show one character per entry, so a width
   * guessed in CSS - `min-width: 168px` was the first attempt - left a column of empty
   * space beside a flag, and looked wrong next to the button it hangs from.
   */
  const menuBlock = /\.picker__menu \{[^}]*\}/.exec(css)?.[0] ?? '';
  assert.match(menuBlock, /width:\s*fit-content/, 'the menu is as wide as its contents');
  assert.ok(!/min-width/.test(menuBlock), 'and does not also insist on a minimum');
  assert.ok(!/\.picker__name/.test(css), 'no rule is left for a label that is gone');

  // The markup: a flag button and its menu, after the theme toggle.
  assert.match(html, /id="theme-toggle"[\s\S]*id="locale-button"[\s\S]*id="locale-menu"/,
    'the switcher must come after the theme toggle');
  assert.match(html, /id="locale-flag"/, 'it shows the active language as a flag');
  assert.match(html, /id="locale-menu" role="listbox" hidden/, 'the menu starts closed');
  // The currency picker is the same control, one position to the right of the language one.
  assert.match(html, /id="locale-menu"[\s\S]*id="currency-button"[\s\S]*id="currency-menu"/,
    'the currency picker sits to the right of the language picker');
  assert.match(html, /id="currency-sign"/, 'it shows the active currency as a sign');

  const stored = new Map();
  const nodes = new Map();
  const node = () => ({
    innerHTML: '', textContent: '', hidden: false, disabled: false, className: '',
    dataset: {}, style: {}, value: '', children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, appendChild(c) { this.children.push(c); },
    append(...c) { this.children.push(...c); }, remove() {},
    replaceChildren(...c) { this.children = Array.from(c); },
    /*
     * A method, not an arrow: an arrow does not bind `this`, so reading `this.children`
     * inside one throws. That went unnoticed because nothing called the menu toggles,
     * which are the only code that looks a child up.
     */
    querySelector(sel) {
      const key = sel === '[data-locale]' ? 'locale' : (sel === '[data-currency]' ? 'currency' : undefined);
      if (key === undefined) return this.children[0] ?? null;
      return this.children.find((child) => child.dataset[key] !== undefined) ?? null;
    },
    querySelectorAll: () => [], setAttribute(k, v) { this[k] = v; },
    getAttribute(k) { return this[k] ?? null; }, closest: () => null,
    focus() {}, select() {}, insertAdjacentHTML() {}, scrollIntoView() {},
  });
  for (const id of ['view', 'toasts', 'modal', 'modal-title', 'modal-body', 'modal-close',
    'account-badge', 'account-badge-text', 'nav', 'theme-toggle', 'auth-button',
    'locale-button', 'locale-menu', 'locale-flag', 'currency-button', 'currency-menu', 'currency-sign']) nodes.set(id, node());

  const sandbox = {
    document: {
      getElementById: (id) => nodes.get(id) ?? null,
      createElement: () => node(), querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, documentElement: { lang: '', dataset: {} },
      visibilityState: 'visible', body: node(),
    },
    window: {
      addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }),
      location: { assign() {} },
    },
    location: { search: '', pathname: '/', hash: '' },
    history: { replaceState() {} },
    localStorage: {
      getItem: (k) => stored.get(k) ?? null,
      setItem: (k, v) => stored.set(k, v),
      removeItem: (k) => stored.delete(k),
    },
    // A Polish browser: the first visit should follow it without being asked.
    navigator: { language: 'pl-PL', languages: ['pl-PL', 'en'] },
    fetch: async (url) => {
      const code = /\/locales\/([a-z]{2})\.json/.exec(String(url))?.[1] ?? 'en';
      assert.ok(LOCALES[code] !== undefined, `the client asked for ${code}.json`);
      return localeResponse(code);
    },
    setInterval: () => 0, setTimeout: () => 0, clearInterval() {},
    console, Intl, URLSearchParams, Response, Error, JSON, Math, Number, String, Array,
    Object, Boolean, Date, RegExp, Promise, isNaN, parseInt, parseFloat,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  new vm.Script(app, { filename: 'app.js' }).runInContext(sandbox);
  await new Promise((resolve) => setTimeout(resolve, 80));

  // It followed the browser's language, and showed that language's flag.
  assert.equal(vm.runInContext('state.locale', sandbox), 'pl', 'a Polish browser gets Polish');
  assert.equal(nodes.get('locale-flag').textContent, '🇵🇱', 'and the Polish flag is shown');

  // Every language is offered, each with its own flag.
  // Copied into host arrays: `LOCALES` lives in the sandbox's realm, and `deepStrictEqual`
  // compares realms as well as contents.
  const options = Array.from(vm.runInContext('LOCALES', sandbox), (entry) => ({ ...entry }));
  assert.equal(options.length, LOCALE_CODES.length, 'every language on the list is offered');
  assert.deepEqual(options.map((o) => o.code), LOCALE_CODES, 'and it is the list the files are named after');

  // The menu lists all of them: flag and the language's own name, one entry each.
  vm.runInContext('renderLocaleMenu()', sandbox);
  const entries = nodes.get('locale-menu').children;
  assert.equal(entries.length, LOCALE_CODES.length, 'one entry per language');
  assert.deepEqual(entries.map((e) => e.dataset.locale), LOCALE_CODES);
  const flat = (entry) => {
    const out = [];
    const walk = (list) => { for (const child of list) { if (child.textContent) out.push(child.textContent); walk(child.children ?? []); } };
    walk([entry]);
    return out;
  };
  /*
   * The entry shows only the flag: a menu of flags is narrower than a menu of flags and
   * names, which is what the picker is for. The name has not gone anywhere - it is the
   * tooltip and the accessibility label, so the flag does not have to be recognised.
   */
  assert.deepEqual(flat(entries[1]), ['🇵🇱'], 'each entry is a flag');
  assert.equal(entries[1].title, 'Polski', 'and carries its own name as a tooltip');
  assert.equal(entries[1].getAttribute('aria-label'), 'Polski', 'which a screen reader reads too');

  /*
   * Only one picker is open at a time: they sit in the same corner and two open panels
   * overlap. The invariant belongs to the toggles, and it was missing from the language
   * one, so the currency menu stayed open behind it.
   *
   * The stub starts every node visible, so the state the markup declares - both menus
   * `hidden` - is set here first.
   */
  nodes.get('locale-menu').hidden = true;
  nodes.get('currency-menu').hidden = true;
  vm.runInContext('toggleCurrencyMenu()', sandbox);
  assert.equal(nodes.get('currency-menu').hidden, false, 'the currency menu opens');
  vm.runInContext('toggleLocaleMenu()', sandbox);
  assert.equal(nodes.get('locale-menu').hidden, false, 'opening the language menu works');
  assert.equal(nodes.get('currency-menu').hidden, true, 'and closes the currency one');
  // And the other way round, from the state the bug started in.
  vm.runInContext('toggleCurrencyMenu()', sandbox);
  assert.equal(nodes.get('currency-menu').hidden, false, 'the currency menu opens again');
  assert.equal(nodes.get('locale-menu').hidden, true, 'and closes the language one');
  // Closing the open one does not touch the closed one.
  vm.runInContext('closeCurrencyMenu()', sandbox);
  assert.equal(nodes.get('currency-menu').hidden, true, 'closing it leaves the other closed');
  assert.equal(nodes.get('locale-menu').hidden, true, 'which it already was');

  // Switching stores the choice and swaps the strings.
  await vm.runInContext("setLocale('de')", sandbox);
  assert.equal(stored.get('deepai-gateway-locale'), 'de', 'the choice is remembered');
  assert.equal(nodes.get('locale-flag').textContent, '🇩🇪', 'and the flag follows');
  const german = vm.runInContext("t('common.cancel')", sandbox);
  assert.equal(german, LOCALES.de['common.cancel'], 'the strings come from the German file');
  assert.notEqual(german, 'common.cancel', 'and are not left as the key');

  /*
   * Plural selection. English has two forms and Polish has four, chosen by rules rather
   * than by a count comparison - Polish needs "few" for 2-4 and "many" for 5+, which is
   * exactly what `Intl.PluralRules` implements. Getting this wrong is invisible in English
   * and glaring in Polish ("1 żądań" instead of "1 żądanie").
   */
  const plural = (code, key, count) => {
    vm.runInContext(`state.locale = '${code}'; state.strings = ${JSON.stringify(LOCALES[code])};`, sandbox);
    return vm.runInContext(`counted('${key}', ${count})`, sandbox);
  };

  assert.equal(plural('en', 'home.sparkTokens', 1), '1 token', 'English singular');
  assert.equal(plural('en', 'home.sparkTokens', 2), '2 tokens', 'English plural');

  assert.equal(plural('pl', 'home.sparkTokens', 1), '1 token', 'Polish singular');
  assert.equal(plural('pl', 'home.sparkTokens', 2), '2 tokeny', 'Polish few');
  assert.equal(plural('pl', 'home.sparkTokens', 5), '5 tokenów', 'Polish many');
  assert.equal(plural('pl', 'home.sparkRequests', 1), '1 żądanie', 'Polish singular for requests');
  assert.equal(plural('pl', 'home.sparkRequests', 3), '3 żądania', 'Polish few for requests');
  assert.equal(plural('pl', 'home.sparkRequests', 12), '12 żądań', 'Polish many for requests');

  // Numbers are formatted the way the language writes them, not the way English does.
  vm.runInContext(`state.locale = 'de'; state.strings = ${JSON.stringify(LOCALES.de)};`, sandbox);
  assert.equal(vm.runInContext("counted('home.sparkTokens', 1234)", sandbox), '1.234 Tokens',
    'German groups thousands with a dot');

  // Without a count there is no form to choose, so the key is returned rather than a guess.
  vm.runInContext(`state.locale = 'pl'; state.strings = ${JSON.stringify(LOCALES.pl)};`, sandbox);
  assert.equal(vm.runInContext("t('home.sparkTokens')", sandbox), 'home.sparkTokens',
    'a plural entry with no count cannot be resolved');

  // An unknown language falls back to English rather than to a blank page.
  assert.equal(vm.runInContext("localeOf('xx').code", sandbox), 'en', 'an unknown code is English');
  // A missing key is visible as the key, never as an empty string.
  assert.equal(vm.runInContext("t('nope.missing')", sandbox), 'nope.missing', 'a missing key is visible');
});

await checkAsync('a malformed cookie cannot take the whole server down', async () => {
  // Regression: `decodeURIComponent` threw inside the session middleware, which
  // runs before every route, so one bad cookie made *every* response a 500 -
  // including /healthz - and the browser was never told to drop it.
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    for (const bad of ['%ZZ', '%E0%A4%A', '%', 'abc%']) {
      for (const path of ['/healthz', '/api/account', '/api/pricing']) {
        const response = await fetch(`${base}${path}`, {
          headers: { cookie: `${SESSION_COOKIE}=${bad}` },
        });
        assert.notEqual(response.status, 500, `${path} must survive cookie ${bad}`);
      }
    }
    // The bad cookie resolves to no session, so it is treated as logged out.
    const account = await fetch(`${base}/api/account`, { headers: { cookie: `${SESSION_COOKIE}=%ZZ` } });
    assert.equal((await account.json()).signedIn, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('a newer database is refused rather than stamped downwards', async () => {
  // Regression: `if (current !== SCHEMA_VERSION)` wrote this build's version
  // into a database written by a newer one. The migrations are one-way and v5 is
  // destructive, so a later run of the newer build would re-apply them.
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const file = join(mkdtempSync(join(tmpdir(), 'deepai-newer-')), 'newer.db');

  const newer = new DatabaseSync(file);
  newer.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  newer.prepare('INSERT INTO meta VALUES (?, ?)').run('schema_version', '99');
  newer.close();

  assert.throws(() => openDatabase(file), /schema is v99/, 'a future schema must be refused');

  // The version is untouched, not rewritten.
  const after = new DatabaseSync(file);
  assert.equal(after.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '99');
  after.close();
});

await checkAsync('the v5 index is created even with no tombstones to clean', async () => {
  // Regression: the CREATE INDEX sat inside `if (removed.changes > 0)`, so the
  // common upgrade path - a database that never held a revoked key - ended up
  // without it, making the schema depend on data rather than on version.
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const file = join(mkdtempSync(join(tmpdir(), 'deepai-v5idx-')), 'v4.db');

  const v4 = new DatabaseSync(file);
  v4.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES ('schema_version', '4');
    CREATE TABLE accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE,
      api_key TEXT NOT NULL, is_pro INTEGER NOT NULL DEFAULT 0, balance TEXT, granted TEXT,
      refresh_at TEXT, checked_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
      account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE api_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_used_at INTEGER,
      revoked_at INTEGER, expires_at INTEGER, limit_tokens INTEGER, limit_requests INTEGER,
      limit_window TEXT NOT NULL DEFAULT 'month', allowed_models TEXT NOT NULL DEFAULT '[]',
      owner_username TEXT NOT NULL DEFAULT '', owner_key_hash TEXT, models_restricted INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE usage (id INTEGER PRIMARY KEY AUTOINCREMENT, key_id TEXT REFERENCES api_keys (id) ON DELETE SET NULL,
      key_name TEXT NOT NULL DEFAULT '', model TEXT NOT NULL, requested_model TEXT NOT NULL DEFAULT '',
      endpoint TEXT NOT NULL DEFAULT 'chat.completions', status INTEGER NOT NULL DEFAULT 200,
      ok INTEGER NOT NULL DEFAULT 1, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0, first_token_ms INTEGER, streamed INTEGER NOT NULL DEFAULT 0,
      error_code TEXT, created_at INTEGER NOT NULL, owner_username TEXT NOT NULL DEFAULT '');
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE auth_events (id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL,
      username TEXT NOT NULL DEFAULT '', detail TEXT, created_at INTEGER NOT NULL);
  `);
  v4.prepare('INSERT INTO accounts (username, api_key, created_at, updated_at) VALUES (?,?,?,?)').run('u', 'k', 1, 1);
  // Deliberately no revoked keys.
  v4.close();

  const upgraded = openDatabase(file);
  const names = upgraded.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((row) => row.name);
  assert.ok(names.includes('api_keys_active'), 'the index is part of the schema, not a side effect of the DELETE');
  upgraded.close();
});

check('usage survives the key being revoked mid-request', () => {
  // Regression: `key_id` was bound directly, so deleting the key while its
  // completion was still streaming made the usage INSERT fail the foreign key
  // and the row was lost - even though the request had reached DeepAI.
  const fresh = openDatabase(':memory:');
  saveAccount(fresh, { apiKey: 'k', username: 'u', isPro: false });
  fresh.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
                 VALUES ('k1', 'gone', 'sk-g', 'h-g', 1, 'unlimited', '[]', 'u')`).run();
  fresh.prepare('DELETE FROM api_keys WHERE id = ?').run('k1');

  record(fresh, { keyId: 'k1', keyName: 'gone', owner: 'u', model: 'glm-5.3-flash', totalTokens: 42, ok: true });
  const row = fresh.prepare('SELECT key_id, key_name, total_tokens FROM usage').get();
  assert.equal(row.key_id, null, 'the id resolves to NULL rather than failing the insert');
  assert.equal(row.key_name, 'gone');
  assert.equal(row.total_tokens, 42);
  assert.equal(totals(fresh, 0, 'u').totalTokens, 42, 'the owner still sees the spend');
});

await checkAsync('two accounts on one gateway never see each other', async () => {
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const alice = sessionFor(fresh, 'alice', { apiKey: 'alice-deepai-key' });
  const bob = sessionFor(fresh, 'bob', { apiKey: 'bob-deepai-key' });
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const asAlice = asUser(base, alice);
  const asBob = asUser(base, bob);
  const createKey = (call, name) => call('/api/keys', {
    method: 'POST',
    body: { name, limitWindow: 'unlimited', modelsRestricted: false },
  });

  try {
    // Both accounts exist at the same time - this is what multi-user means.
    assert.equal(listAccounts(fresh).length, 2);

    const alice1 = await createKey(asAlice, 'alice-1');
    const alice2 = await createKey(asAlice, 'alice-2');
    const bob1 = await createKey(asBob, 'bob-1');
    assert.equal(alice1.body.key.owner, 'alice');
    assert.equal(bob1.body.key.owner, 'bob');

    // Each session sees only its own keys and its own quota.
    const aliceKeys = await asAlice('/api/keys');
    assert.deepEqual(aliceKeys.body.keys.map((k) => k.name).sort(), ['alice-1', 'alice-2']);
    assert.equal(aliceKeys.body.quota.used, 2);

    const bobKeys = await asBob('/api/keys');
    assert.deepEqual(bobKeys.body.keys.map((k) => k.name), ['bob-1']);
    assert.equal(bobKeys.body.quota.used, 1, 'the quota is per account');

    // Another account's key is invisible, not merely forbidden.
    assert.equal((await asBob(`/api/usage/keys/${alice1.body.key.id}`)).status, 404);
    assert.equal((await asBob(`/api/keys/${alice1.body.key.id}`, { method: 'DELETE' })).status, 404);
    assert.equal((await asBob(`/api/keys/${alice1.body.key.id}/revoke`, { method: 'POST' })).status, 404);
    assert.equal((await asBob(`/api/keys/${alice1.body.key.id}`, { method: 'PATCH', body: { name: 'hijacked' } })).status, 404);

    // Another account cannot revoke Alice's key.
    assert.equal((await asBob(`/api/keys/${alice1.body.key.id}/revoke`, { method: 'POST' })).status, 404);
    assert.equal((await asBob(`/api/keys/${alice1.body.key.id}`, { method: 'PATCH', body: { name: 'x' } })).status, 404);

    // Alice revoking her own key deletes it.
    const revoked = await asAlice(`/api/keys/${alice1.body.key.id}/revoke`, { method: 'POST' });
    assert.equal(revoked.status, 200);
    const aliceAfter = await asAlice('/api/keys');
    assert.deepEqual(aliceAfter.body.keys.map((k) => k.name).sort(), ['alice-2']);

    // There is no restore or separate delete route any more.
    assert.equal((await asAlice(`/api/keys/${alice1.body.key.id}/restore`, { method: 'POST' })).status, 404);
    assert.equal((await asAlice(`/api/keys/${alice1.body.key.id}`, { method: 'DELETE' })).status, 404);

    // Usage is scoped too: one row per owner. `alice-1` was deleted above, so
    // attribute the rows to keys that still exist.
    record(fresh, { keyId: alice2.body.key.id, keyName: 'alice-2', owner: 'alice', model: 'glm-5.3-flash', inputTokens: 100, outputTokens: 10, totalTokens: 110, ok: true });
    record(fresh, { keyId: bob1.body.key.id, keyName: 'bob-1', owner: 'bob', model: 'kimi-k3', inputTokens: 7, outputTokens: 3, totalTokens: 10, ok: true });

    const aliceSummary = (await asAlice('/api/usage/summary')).body;
    assert.equal(aliceSummary.all.requests, 1);
    assert.equal(aliceSummary.all.totalTokens, 110);
    assert.deepEqual(aliceSummary.modelsAll.map((m) => m.model), ['glm-5.3-flash']);

    const aliceRecent = (await asAlice('/api/usage/recent')).body.requests;
    assert.equal(aliceRecent.length, 1);
    assert.equal(aliceRecent[0].model, 'glm-5.3-flash');

    const bobSummary = (await asBob('/api/usage/summary')).body;
    assert.equal(bobSummary.all.totalTokens, 10);
    assert.deepEqual(bobSummary.modelsAll.map((m) => m.model), ['kimi-k3']);

    // The export is scoped as well.
    const bobExport = await asBob('/api/usage/export?format=json');
    assert.equal(bobExport.body.rows.length, 1);
    assert.equal(bobExport.body.rows[0].owner, 'bob');
    assert.equal(bobExport.body.rows[0].model, 'kimi-k3');

    // The audit trail is per account.
    const aliceEvents = (await asAlice('/api/account/events')).body.events;
    assert.ok(aliceEvents.every((event) => event.username === 'alice'), 'no other account may appear');

    // Default model is a per-account setting.
    await asAlice('/api/settings/default-model', { method: 'POST', body: { model: 'kimi-k3' } });
    assert.equal((await asAlice('/api/account')).body.defaultModel, 'kimi-k3');
    assert.equal((await asBob('/api/account')).body.defaultModel, 'glm-5.3-flash', "Bob's default is unchanged");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('a key is billed to the account that created it', async () => {
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const alice = sessionFor(fresh, 'alice', { apiKey: 'alice-deepai-key' });
  sessionFor(fresh, 'bob', { apiKey: 'bob-deepai-key' });
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const created = await asUser(base, alice)('/api/keys', {
      method: 'POST',
      body: { name: 'alice-key', limitWindow: 'unlimited', modelsRestricted: false },
    });
    // The key remembers which DeepAI key paid for it at creation time.
    const row = fresh.prepare('SELECT owner_username, owner_key_hash FROM api_keys WHERE id = ?')
      .get(created.body.key.id);
    assert.equal(row.owner_username, 'alice');
    assert.equal(row.owner_key_hash, hashKey('alice-deepai-key'));

    // Rotating Alice's DeepAI key must not repoint her existing gateway key: the
    // hash is a record of what it was created with, not a live binding.
    saveAccount(fresh, { apiKey: 'alice-rotated-key', username: 'alice', isPro: false });
    const unchanged = fresh.prepare('SELECT owner_key_hash FROM api_keys WHERE id = ?').get(created.body.key.id);
    assert.equal(unchanged.owner_key_hash, hashKey('alice-deepai-key'));
    // And the account now holds the new key, so calls use it.
    assert.equal(readAccount(fresh, 'alice').apiKey, 'alice-rotated-key');

    // Removing Alice's account takes only her keys.
    const bob = sessionFor(fresh, 'bob', { apiKey: 'bob-deepai-key' });
    await asUser(base, bob)('/api/keys', {
      method: 'POST',
      body: { name: 'bob-key', limitWindow: 'unlimited', modelsRestricted: false },
    });
    assert.equal(fresh.prepare('SELECT COUNT(*) AS n FROM api_keys').get().n, 2);

    const removed = await asUser(base, alice)('/api/account/forget', { method: 'POST' });
    assert.equal(removed.status, 200);
    assert.equal(readAccount(fresh, 'alice'), undefined);
    const remaining = fresh.prepare('SELECT name, owner_username FROM api_keys').all();
    assert.deepEqual(remaining.map((k) => k.name), ['bob-key']);
    assert.notEqual(readAccount(fresh, 'bob'), undefined, "Bob's account is untouched");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('an ownerless key cannot be created and nothing leaks without a session', async () => {
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  // An account exists, but this browser has no session for it.
  saveAccount(fresh, { apiKey: 'k', username: 'someone', isPro: false });
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const json = (path, init) => fetch(`${base}${path}`, init).then(async (res) => ({ status: res.status, body: await res.json().catch(() => null) }));

  try {
    // Regression: creating a key while logged out used to succeed with owner '',
    // which then vanished from the per-user dashboard.
    const created = await json('/api/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'orphan', limitWindow: 'unlimited', modelsRestricted: false }),
    });
    assert.equal(created.status, 401);
    assert.equal(created.body.code, 'not_logged_in');
    assert.equal(fresh.prepare('SELECT COUNT(*) AS n FROM api_keys').get().n, 0, 'no key may be stored');

    // Regression: an existing account used to be enough. Every per-account read
    // must refuse without a session, even though someone is signed in globally.
    assert.equal((await json('/api/account')).body.signedIn, false, 'no cookie means no account');
    for (const path of ['/api/keys', '/api/usage/summary', '/api/usage/recent', '/api/usage/models', '/api/account/events']) {
      assert.equal((await json(path)).status, 401, `${path} must require a session`);
    }
    assert.equal((await fetch(`${base}/api/usage/export`)).status, 401);
    assert.equal((await fetch(`${base}/api/account/forget`, { method: 'POST' })).status, 401);

    // A forged cookie is not a session.
    const forged = await fetch(`${base}/api/keys`, { headers: { cookie: `${SESSION_COOKIE}=deadbeef` } });
    assert.equal(forged.status, 401);
    // ...and the bad cookie is cleared so the browser stops sending it.
    assert.match(String(forged.headers.get('set-cookie')), /deepai_gateway_session=;/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

check('usage rows carry the owner so history outlives the key', () => {
  const fresh = openDatabase(':memory:');
  record(fresh, { keyId: null, keyName: 'gone', owner: 'alice', model: 'glm-5.3-flash', totalTokens: 5, ok: true });
  const rows = [...exportRows(fresh, { owner: 'alice' })];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].owner_username, 'alice');
  // And it is invisible to anyone else.
  assert.equal([...exportRows(fresh, { owner: 'bob' })].length, 0);
});

/* --------------------------------------------------------------- auth screen */

await checkAsync('the auth screen styles its buttons by class, not by element', async () => {
  /*
   * Regression: the rule was `a.btn`, which never matched a `<button>`, so the control
   * kept its box but lost every visual style. The landing page that carried its own copy
   * of these rules is gone with the browser flow; the panel's stylesheet is the one that
   * matters now.
   */
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');

  assert.match(css, /\.btn\s*\{/, 'the button rule must be class-based');
  assert.ok(!/a\.btn\s*\{/.test(css), 'a.btn would miss a <button> element');
  assert.match(css, /\.btn[^{]*\{[^}]*cursor: pointer/, 'interactive elements need a pointer cursor');

  // And the dashboard must not try to close a tab it did not open: browsers refuse it,
  // and the removed flow did it as a matter of course.
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.ok(!app.includes('window.close'), 'the page must not try to close itself');
  assert.ok(!app.includes('close-tab'), 'there is no second window to close');
});

await checkAsync('booting the server does not crash and says what it is doing', async () => {
  /*
   * The suite mounts `createApp` everywhere, which never runs `start()` - and that is
   * how a `ReferenceError` in the listen callback reached production: the runtime
   * object built inside `createApp` is not in scope in `start()`, and nothing here
   * had ever executed that line. This boots the real thing.
   */
  const { start } = await import('../server.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const scratch = mkdtempSync(join(tmpdir(), 'deepai-boot-'));

  const realFetch = globalThis.fetch;
  const realLog = console.log;
  const lines = [];
  // No network during a boot test: the catalog prefetch and the price refresh are
  // both real calls in production.
  globalThis.fetch = async () => new Response('{"data":[]}', {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  console.log = (...args) => lines.push(args.join(' '));

  let booted;
  try {
    booted = start({
      port: 0,
      host: '127.0.0.1',
      database: ':memory:',
      pricingCache: join(scratch, 'pricing.json'),
      logRequests: false,
    });
    // `listen` was already called, so wait for the address rather than the event.
    await new Promise((resolve) => {
      const poll = () => (booted.server.address() === null ? setTimeout(poll, 10) : resolve());
      poll();
    });

    const said = lines.join('\n');
    assert.match(said, /pricing: .+ \(\d+\/\d+ models, captured /, 'prices are reported first');
    assert.match(said, /database: :memory:/, 'then the database in use');
    assert.match(said, /stored API keys: 0/, 'and how many keys are stored');
    assert.match(said, /API key limit per account: 5 \(MAX_KEYS\)/, 'the cap is stated even at its default');
    assert.match(said, /no DeepAI accounts yet/, 'a fresh database is worth reporting');
    assert.match(said, /listening on http:\/\/127\.0\.0\.1:\d+/, 'the boot banner must be printed');
    assert.match(said, /OpenAI base URL: http:\/\/127\.0\.0\.1:\d+\/v1/, 'and the endpoint to point a client at');
    assert.ok(!said.includes('machine identity'), 'no machine-identity debug line');
    assert.ok(!said.includes('upstream channel'), 'no keep-alive pool debug line');
    assert.ok(!said.includes('not loopback'), 'no exposure note');
    assert.ok(!said.includes('cannot open it'), 'no workaround to explain for a flow that no longer exists');
  } finally {
    console.log = realLog;
    globalThis.fetch = realFetch;
    if (booted !== undefined) {
      await new Promise((resolve) => booted.server.close(resolve));
      try { booted.db.close(); } catch { /* already closed */ }
    }
    rmSync(scratch, { recursive: true, force: true });
  }
});

await checkAsync('a non-loopback boot keeps the same short summary', async () => {
  const { start } = await import('../server.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const scratch = mkdtempSync(join(tmpdir(), 'deepai-boot2-'));

  const realFetch = globalThis.fetch;
  const realLog = console.log;
  const lines = [];
  globalThis.fetch = async () => new Response('{"data":[]}', {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  console.log = (...args) => lines.push(args.join(' '));

  let booted;
  try {
    booted = start({
      port: 0,
      host: '0.0.0.0',
      database: ':memory:',
      pricingCache: join(scratch, 'pricing.json'),
      logRequests: false,
    });
    await new Promise((resolve) => {
      const poll = () => (booted.server.address() === null ? setTimeout(poll, 10) : resolve());
      poll();
    });

    const said = lines.join('\n');
    assert.match(said, /listening on http:\/\/0\.0\.0\.0:\d+/, 'the host it actually bound is printed');
    assert.match(said, /API key limit per account: 5 \(MAX_KEYS\)/);
    assert.ok(!said.includes('machine identity'), 'no machine-identity debug line');
    assert.ok(!said.includes('upstream channel'), 'no keep-alive pool debug line');
    assert.ok(!said.includes('not loopback'), 'no exposure note');
    // Nothing may promise a workaround for the sign-in flow that was removed.
    assert.ok(!said.includes('cannot open it'), 'no advice about a flow that no longer exists');
  } finally {
    console.log = realLog;
    globalThis.fetch = realFetch;
    if (booted !== undefined) {
      await new Promise((resolve) => booted.server.close(resolve));
      try { booted.db.close(); } catch { /* already closed */ }
    }
    rmSync(scratch, { recursive: true, force: true });
  }
});

await checkAsync('request logs cover gateway traffic, not the dashboard', async () => {
  const { createApp } = await import('../server.js');
  const db = openDatabase(':memory:');
  const lines = [];
  const app = createApp(db, { log: (message) => lines.push(message), logRequests: true });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await (await fetch(`${base}/`)).text();
    await (await fetch(`${base}/api/dashboard`)).text();
    await (await fetch(`${base}/v1/models`)).text();
    // `finish` follows the body, so the lines are there by the time the reads settle.
    assert.ok(lines.some((line) => line.includes('GET /v1/models')), 'gateway traffic is logged');
    assert.ok(!lines.some((line) => line.includes('/api/dashboard')), 'dashboard polling is not logged');
    assert.ok(!lines.some((line) => line.includes('GET / ')), 'the dashboard document is not logged');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});
await checkAsync('the project presents one consistent identity', async () => {
  const { readFileSync, readdirSync, statSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = new URL('..', import.meta.url).pathname;

  // Walk the shipped sources and fail on any leftover of the old name.
  const walk = (dir, out = []) => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === 'data' || entry === '.git') continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full, out);
      else out.push(full);
    }
    return out;
  };
  const needle = ['deepai', 'to', 'api'].join('-');
  const stale = [];
  for (const file of walk(root)) {
    if (!/\.(js|json|md|css|html|yml|yaml)$/.test(file)) continue;
    if (file.endsWith('package-lock.json')) continue;
    // This test file assembles the needle at runtime, so it never matches itself.
    const text = readFileSync(file, 'utf8');
    if (text.includes(needle)) stale.push(file.slice(root.length));
  }
  assert.deepEqual(stale, [], 'no shipped file may mention the old project name');

  // The identity strings the outside world sees.
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'deepai-gateway');
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  assert.equal(lock.name, 'deepai-gateway');
  assert.equal(lock.packages[''].name, 'deepai-gateway');

  const { USER_AGENT } = await import('../src/deepai/wire.js');
  assert.equal(USER_AGENT, 'deepai-gateway/1.0');

  const dashboard = readFileSync(join(root, 'public/index.html'), 'utf8');
  assert.match(dashboard, /<title>DeepAI Gateway<\/title>/);
  assert.match(dashboard, /DeepAI Gateway/);
});

await checkAsync('upstream traffic goes through one kept-alive pool', async () => {
  /*
   * Measured on the live deployment: `catalog=962ms` and `catalog=270ms` on consecutive
   * turns. The difference was not DeepAI being slow, it was a fresh TCP handshake and TLS
   * negotiation, because the built-in client closes an idle connection after four seconds
   * and a gateway serves turns minutes apart. The pool is what removes that.
   *
   * The window is pinned rather than left to a default: the whole point is that it outlives
   * the gap between turns, and a value of a few seconds would silently bring the handshake
   * back while every other behaviour stayed correct.
   */
  const transport = await import('../src/deepai/transport.js');
  const { getGlobalDispatcher, setGlobalDispatcher } = await import('undici');

  const originalFetch = globalThis.fetch;
  const originalDispatcher = getGlobalDispatcher();
  try {
    assert.ok(transport.KEEP_ALIVE_TIMEOUT_MS >= 60_000,
      `the idle window must outlast a pause between turns (got ${transport.KEEP_ALIVE_TIMEOUT_MS}ms)`);

    const direct = transport.installUpstreamPool({ env: {} });
    assert.equal(direct.constructor.name, 'Agent', 'a direct connection uses the plain agent');
    assert.equal(typeof direct.dispatch, 'function', 'and it is an agent, not one request');
    assert.notEqual(globalThis.fetch, originalFetch,
      'the process fetches through the pool and nothing else');
    assert.equal(typeof globalThis.fetch, 'function', 'which stays a working fetch');

    // A deployment behind an egress proxy keeps that path: the agent follows the same
    // variables the built-in client does, and the same switch turns it off.
    const proxied = transport.installUpstreamPool({ env: { HTTPS_PROXY: 'http://127.0.0.1:3128' } });
    assert.equal(proxied.constructor.name, 'EnvHttpProxyAgent', 'a proxy in the environment is used');
    const off = transport.installUpstreamPool({
      env: { HTTPS_PROXY: 'http://127.0.0.1:3128', NODE_USE_ENV_PROXY: '0' },
    });
    assert.equal(off.constructor.name, 'Agent', 'and NODE_USE_ENV_PROXY=0 turns it off, as upstream does');
  } finally {
    globalThis.fetch = originalFetch;
    setGlobalDispatcher(originalDispatcher);
  }
});

/* ------------------------------------------- deepai sign-in callback address */

/*
 * DeepAI builds the sign-in callback host itself and always picks `127.0.0.1`;
 * `port` is the only input it accepts, and it must be a plain integer. A browser
 * on any other machine therefore cannot open the redirect, so the gateway keeps
 * the address to show the visitor and accepts it back through
 * `POST /api/login/complete`. These checks pin both halves of that.
 */

await checkAsync('an image is not sent to a model that cannot take one', async () => {
  /*
   * Reported from two directions for the same request: one model answered "completed with no
   * content", another passed DeepAI's backend error through -
   *
   *   ValueError: Received multimodal data but multimodal processing is not enabled.
   *
   * DeepAI itself forwards whatever parts it is given; the model that lacks vision then
   * either says nothing or fails in its worker. The DeepAI Code app does not send an image to
   * a model that does not declare one - its source replaces the part with a placeholder - and
   * this makes the same decision before the request leaves the gateway.
   *
   * The empty reply is caught too, because "completed, no content" is not a completed turn:
   * it is reported as a failure that names which of the two causes applied.
   */
  const { countImages, withoutImages, acceptsImages, OMITTED_IMAGE_TEXT } = await import('../src/deepai/images.js');

  const withImage = (extra = []) => [
    { role: 'user', content: [{ type: 'text', text: 'co jest na tym?' }, { type: 'image_url', image_url: { url: 'data:x' } }, ...extra] },
  ];

  // Counting both spellings a client may use.
  assert.equal(countImages(withImage()), 1);
  assert.equal(countImages([{ role: 'user', content: [{ type: 'input_image', image_url: 'u' }] }]), 1);
  assert.equal(countImages([{ role: 'user', content: 'plain text' }]), 0);
  assert.equal(countImages([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]), 0);
  assert.equal(countImages([]), 0);
  // A malformed part is not an image, and must not throw.
  assert.equal(countImages([{ role: 'user', content: [null, { type: 'nonsense' }] }]), 0);

  // Removing: the image goes, a note takes its place, everything else keeps its order.
  const filtered = withoutImages(withImage([{ type: 'text', text: 'a potem to' }]));
  assert.equal(countImages(filtered), 0, 'no image survives the filter');
  assert.deepEqual(filtered[0].content.map((part) => part.type), ['text', 'text', 'text']);
  assert.equal(filtered[0].content[0].text, 'co jest na tym?', 'the prompt is untouched');
  assert.equal(filtered[0].content[1].text, OMITTED_IMAGE_TEXT, 'and the gap is marked');
  assert.equal(filtered[0].content[2].text, 'a potem to', 'in place');

  // A message with no image is the same object, not a copy: nothing to rewrite.
  const plain = [{ role: 'user', content: 'text' }];
  assert.equal(withoutImages(plain)[0], plain[0]);

  // The catalog decides, and an unknown model is treated as unable rather than guessed at.
  assert.equal(acceptsImages({ input: ['text', 'image'] }), true);
  assert.equal(acceptsImages({ input: ['text'] }), false);
  assert.equal(acceptsImages(undefined), false, 'an unknown model must not be sent an image');

  /*
   * End to end: the request that leaves the gateway has no image part, and the reply that
   * came back empty is reported as a failure rather than as a silent empty turn.
   */
  const { openDatabase } = await import('../src/db.js');
  const { saveAccount } = await import('../src/store.js');
  const { generateKey } = await import('../src/keys.js');
  const { createApp } = await import('../server.js');

  const db = openDatabase(':memory:');
  saveAccount(db, { apiKey: 'upstream', username: 'img-user', isPro: false });
  const key = generateKey();
  db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
    VALUES ('k1', 'k', 'sk-x', ?, 1, 'unlimited', '[]', 'img-user')`).run(key.hash);

  const realFetch = globalThis.fetch;
  let upstreamBody;
  const app = createApp(db, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    globalThis.fetch = async (url, init) => {
      if (!String(url).includes('api.deepai.org')) return realFetch(url, init);
      // The catalog is read first; text-only `glm-5.3` is what this test needs from it.
      if (String(url).includes('deepai_code/models')) {
        return new Response(JSON.stringify(CATALOG_PAYLOAD),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (init?.body) upstreamBody = JSON.parse(init.body);
      // A model without vision: a completed answer with nothing in it.
      return new Response('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const response = await realFetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key.plaintext}` },
      // `glm-5.3` is text-only in the payload, so the image must not be sent to it.
      body: JSON.stringify({ model: 'glm-5.3', messages: withImage() }),
    });
    const payload = await response.json();
    assert.equal(response.status, 502, 'an empty completion is a failure, not a 200');
    assert.equal(payload.error.code, 'image_not_supported');
    assert.match(payload.error.message, /does not accept images/,
      'and says which of the two causes it was');
    assert.match(payload.error.message, /glm-5\.3/, 'naming the model');
    assert.ok(upstreamBody !== undefined, 'the request was still attempted');
    const parts = upstreamBody.messages[0].content;
    assert.ok(!parts.some((part) => part.type === 'image_url'),
      'but no image part left the gateway');
    assert.ok(parts.some((part) => part.text === OMITTED_IMAGE_TEXT), 'with a note in its place');
  } finally {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('an image the backend refuses is retried as text, not reported as a failure', async () => {
  /*
   * Reported from a live gateway: a request with an image came back as
   *
   *   DeepAI Code error: ValueError: Received multimodal data but multimodal processing is
   *   not enabled. Use --enable-multimodal flag to enable multimodal processing.
   *
   * The model's catalog declares `input: ["text", "image"]`, so filtering by the catalog does
   * not help - which is the case the DeepAI Code app names in its own source: "A backend may
   * reject images even when its catalog advertises vision." The app remembers that across
   * turns. A gateway has no turn, so the refusal is remembered across requests.
   *
   * Two behaviours follow, and the first is the one that matters to a caller: the prompt is
   * asked again without the images, so a question that could be answered as text gets an
   * answer instead of an error about somebody else's server flag.
   */
  const multimodal = await import('../src/deepai/multimodal.js');
  /*
   * The memory is per process, and an earlier test in this file records a refusal for the
   * same model - so it is cleared first, or this test starts from a state no fresh gateway
   * would have.
   */
  multimodal.forgetRejections();

  assert.equal(multimodal.isMultimodalRejection(
    'DeepAI Code error: ValueError: Received multimodal data but multimodal processing is not enabled.'), true);
  assert.equal(multimodal.isMultimodalRejection('RECEIVED MULTIMODAL DATA BUT MULTIMODAL PROCESSING IS NOT ENABLED'), true,
    'case does not matter');
  assert.equal(multimodal.isMultimodalRejection('rate limited'), false);
  assert.equal(multimodal.isMultimodalRejection(undefined), false);

  multimodal.noteMultimodalRejection('m1');
  assert.equal(multimodal.rejectsImages('m1'), true);
  assert.equal(multimodal.rejectsImages('m2'), false);
  multimodal.forgetRejections();
  assert.equal(multimodal.rejectsImages('m1'), false, 'and can be forgotten');

  /*
   * It expires, which is the half of this that a caller can see. A bare HTTP 400 is the
   * usual evidence and a long conversation produces one just as easily as an image does, so
   * a refusal must not cost a model its images for the life of the process: the caller's
   * answer is "wait a while", not "restart the gateway".
   */
  multimodal.noteMultimodalRejection('m3', 1_000);
  assert.equal(multimodal.rejectsImages('m3', 1_000 + multimodal.REJECTION_TTL_MS - 1), true,
    'remembered while it is fresh');
  assert.equal(multimodal.rejectsImages('m3', 1_000 + multimodal.REJECTION_TTL_MS), false,
    'and forgotten when it is not, so the image is tried again');
  multimodal.forgetRejections();

  const { openDatabase } = await import('../src/db.js');
  const { saveAccount } = await import('../src/store.js');
  const { generateKey } = await import('../src/keys.js');
  const { createApp } = await import('../server.js');

  const db = openDatabase(':memory:');
  saveAccount(db, { apiKey: 'upstream', username: 'mm-user', isPro: false });
  const key = generateKey();
  db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
    VALUES ('k1', 'k', 'sk-x', ?, 1, 'unlimited', '[]', 'mm-user')`).run(key.hash);

  // Cleared again: the unit assertions above recorded and forgot entries of their own.
  multimodal.forgetRejections();

  const realFetch = globalThis.fetch;
  /** What each upstream call carried: 'image' or 'text'. */
  const sent = [];
  const app = createApp(db, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const ask = () => realFetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key.plaintext}` },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'what is in this picture?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } },
        ],
      }],
    }),
  }).then((response) => response.json());

  try {
    globalThis.fetch = async (url, init) => {
      if (!String(url).includes('api.deepai.org')) return realFetch(url, init);
      // The handler reads the catalog first; without this answer there is no model to look up.
      if (String(url).includes('deepai_code/models')) {
        return new Response(JSON.stringify(CATALOG_PAYLOAD),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const body = JSON.parse(init.body);
      const hasImage = body.messages.some((message) => Array.isArray(message.content)
        && message.content.some((part) => part.type === 'image_url'));
      sent.push(hasImage ? 'image' : 'text');
      if (hasImage) {
        const refusal = { error: {
          message: 'DeepAI Code error: ValueError: Received multimodal data but multimodal processing is not enabled. Use --enable-multimodal flag to enable multimodal processing.',
          type: 'api_error',
          code: 'PROVIDER_ERROR',
        } };
        return new Response(`data: ${JSON.stringify(refusal)}\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response('data: {"choices":[{"delta":{"content":"An answer in words."}}]}\n\n'
        + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    // The first request is retried, and the caller sees an answer rather than the ValueError.
    const first = await ask();
    assert.deepEqual(sent, ['image', 'text'], 'the first request is retried without the image');
    assert.equal(first.error, undefined, `the caller gets an answer, not an error: ${JSON.stringify(first.error)}`);
    assert.equal(first.choices?.[0]?.message?.content, 'An answer in words.');

    // And the model is known to refuse images now, so the next request never sends one.
    sent.length = 0;
    const second = await ask();
    assert.deepEqual(sent, ['text'], 'a remembered refusal is filtered before the request');
    assert.equal(second.choices?.[0]?.message?.content, 'An answer in words.');
  } finally {
    globalThis.fetch = realFetch;
    multimodal.forgetRejections();
    await new Promise((resolve) => server.close(resolve));
  }
});


/*
 * ------------------------------------------------- stateless forwarding
 *
 * No prompt is refused for its size and no prompt is compacted or replayed here. The endpoint's
 * real body limit is not the catalog's token window, so a pre-flight byte estimate can only
 * reject healthy conversations or let a silently shortened one through. A request goes as
 * written, and the answer is judged afterwards from the usage DeepAI reports.
 *
 * There is no transcript store. Every call gets a new upstream cache key, and the caller's
 * session headers are ignored rather than continued.
 */

/**
 * A gateway with a stubbed DeepAI behind it.
 *
 * Records every completion body that reached upstream - bytes, parsed payload, cache key - so a
 * case can ask both "was it forwarded whole" and "was the call standalone", and keeps the request
 * log lines so a case can read what an operator would see.
 *
 * Several accounts can be signed in at once, which is how the isolation cases get two keys on one
 * gateway.
 */
async function deepaiGateway({ usernames = ['prompt-user'], usage, respond } = {}) {
  const { openDatabase } = await import('../src/db.js');
  const { saveAccount } = await import('../src/store.js');
  const { generateKey } = await import('../src/keys.js');
  const { createApp } = await import('../server.js');

  const db = openDatabase(':memory:');
  const keys = new Map();
  for (const username of usernames) {
    saveAccount(db, { apiKey: `upstream-${username}`, username, isPro: false });
    const key = generateKey();
    db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
      VALUES (?, 'k', 'sk-x', ?, 1, 'unlimited', '[]', ?)`).run(`k-${username}`, key.hash, username);
    keys.set(username, key);
  }

  const sent = [];
  const lines = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('api.deepai.org')) return realFetch(url, init);
    if (String(url).includes('deepai_code/models')) {
      return new Response(JSON.stringify(CATALOG_PAYLOAD),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const raw = String(init.body);
    const payload = JSON.parse(raw);
    sent.push({ raw, bytes: Buffer.byteLength(raw, 'utf8'), payload, session: String(init.headers?.session_id ?? '') });
    /*
     * A case can answer a particular upstream request itself - the needle test writes a summary
     * that carries a fact from the middle of the transcript - while every other request keeps the
     * default `ok` answer.
     */
    if (typeof respond === 'function') {
      const custom = respond({ url: String(url), raw, payload });
      if (custom !== undefined) return custom;
    }
    /*
     * A usage object only when a test asks for one: the endpoint does not always send usage in a
     * stream, and a case that says nothing about usage must look like that, not like a zero.
     */
    const usageChunk = usage === undefined ? '' : `data: ${JSON.stringify({ choices: [], usage })}\n\n`;
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'
      + usageChunk
      + 'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const app = createApp(db, { log: (message) => lines.push(message) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    db,
    keys,
    sent,
    lines,
    base,
    /**
     * One chat completion. `username` picks which account's key pays for it, `headers` are added
     * to the request, and `body` merges into the JSON body.
     */
    ask: (messages, { username = usernames[0], headers = {}, body = {} } = {}) => realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keys.get(username).plaintext}`,
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({ model: 'glm-5.3-flash', messages, stream: false, ...body }),
    }),
    async close() {
      globalThis.fetch = realFetch;
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** The `x-gateway-prompt` header as fields. */
function gatewayPrompt(response) {
  const fields = {};
  for (const pair of String(response.headers.get('x-gateway-prompt')).split('; ')) {
    const [name, value] = pair.split('=');
    fields[name] = value === 'yes' || value === 'no' ? value : Number(value);
  }
  return fields;
}

await checkAsync('a large prompt is forwarded whole instead of being refused by size', async () => {
  /*
   * The endpoint's body limit is not the catalog's token window. A gateway that multiplies the
   * window by an average bytes-per-token and refuses above it rejects conversations DeepAI would
   * have read, and the caller cannot see which number was used. Size alone is never a refusal now:
   * the request goes as written, and the answer is judged from the usage DeepAI returns.
   */
  const gateway = await deepaiGateway();
  try {
    const cold = [{ role: 'user', content: 'x'.repeat(400_000) }];
    const answered = await gateway.ask(cold);

    assert.equal(answered.status, 200, 'a large body is answered, not refused');
    assert.equal(gateway.sent.length, 1, 'it reached upstream');
    assert.equal(gateway.sent[0].payload.messages[0].content.length, 400_000,
      'and it reached upstream whole');

    const header = gatewayPrompt(answered);
    assert.equal(header.sent, 400_000, 'the prompt text is reported');
    assert.ok(header.body > header.sent, `the serialized body is larger: ${header.body}`);
    assert.equal(header.window, 1_048_576, 'the catalog window rides along');
    assert.equal(header.budget, undefined, 'there is no byte budget to report');
    assert.equal(header['budget-bytes'], undefined, 'and no enforced override');
    assert.equal(header.fresh, undefined, 'there is no cache estimate to report');
    assert.equal(header.reused, undefined, 'and no cache state');
    assert.equal(header.trim, undefined, 'there is no shortened prompt to report');

    const streaming = await gateway.ask(cold, { body: { stream: true } });
    assert.equal(streaming.status, 200, 'a streaming caller is not refused either');
    assert.equal(gateway.sent.length, 2, 'the streaming body also reached upstream');
  } finally {
    await gateway.close();
  }
});

await checkAsync('a large tool catalog is forwarded whole', async () => {
  /*
   * The endpoint reads the tools too, so a body can be large with a tiny message list. The catalog
   * is part of the request and is reported in the body size, but it is not a pre-flight refusal:
   * the gateway cannot know the endpoint's real limit, so it forwards the tools it was given.
   */
  const tools = [{
    type: 'function',
    function: {
      name: 'probe',
      description: 'd'.repeat(120_000),
      parameters: { type: 'object', properties: {} },
    },
  }];
  const gateway = await deepaiGateway();
  try {
    const answered = await gateway.ask([{ role: 'user', content: 'hi' }], { body: { tools } });
    assert.equal(answered.status, 200, 'the catalog is not a refusal');
    assert.equal(gateway.sent.length, 1);
    assert.deepEqual(gateway.sent[0].payload.tools, tools, 'it reached upstream whole');
    const header = gatewayPrompt(answered);
    assert.ok(header.body > 120_000, `the serialized body includes the catalog: ${header.body}`);
  } finally {
    await gateway.close();
  }
});

await checkAsync('a completion is forwarded whole and never replayed from an earlier turn', async () => {
  /*
   * The gateway keeps no transcript. Session headers are accepted as HTTP but ignored, and
   * each upstream call gets a new cache key, so a client that sends only its newest turn
   * gets an answer to that turn - not to a remembered conversation.
   */
  const gateway = await deepaiGateway();
  try {
    const firstMessages = [{ role: 'user', content: 'remember this' }];
    const first = await gateway.ask(firstMessages, { headers: { 'x-session-id': 'caller-chat' } });
    assert.equal(first.status, 200);
    assert.equal(gateway.sent.length, 1);
    assert.deepEqual(gateway.sent[0].payload.messages, firstMessages, 'the first body is forwarded as sent');
    const firstSession = gateway.sent[0].session;
    assert.match(firstSession, /^[0-9a-f]{32}$/, 'the upstream cache key is a fresh opaque id');
    assert.notEqual(firstSession, 'caller-chat', 'a caller session header is not forwarded');

    const secondMessages = [{ role: 'user', content: 'what now?' }];
    const second = await gateway.ask(secondMessages, {
      headers: { 'x-session-id': 'caller-chat', 'x-gateway-history': 'required' },
    });
    assert.equal(second.status, 200, 'the removed history header cannot force a refusal');
    assert.equal(gateway.sent.length, 2);
    assert.deepEqual(gateway.sent[1].payload.messages, secondMessages,
      'no earlier transcript is prepended to the new turn');
    assert.notEqual(gateway.sent[1].session, firstSession, 'each call gets a new upstream cache key');

    const full = [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'second' },
    ];
    const third = await gateway.ask(full, {
      headers: { session_id: 'same', 'x-session-affinity': 'same' },
    });
    assert.equal(third.status, 200);
    assert.deepEqual(gateway.sent[2].payload.messages, full, 'a full transcript is forwarded unchanged');
    assert.notEqual(gateway.sent[2].session, gateway.sent[1].session,
      'a caller-supplied affinity id is still not reused upstream');
  } finally {
    await gateway.close();
  }
});

await checkAsync('the old session routes are gone', async () => {
  const gateway = await deepaiGateway();
  try {
    const key = gateway.keys.get('prompt-user').plaintext;
    const mint = await fetch(`${gateway.base}/v1/sessions`, {
      method: 'POST', headers: { authorization: `Bearer ${key}` },
    });
    assert.equal(mint.status, 404, 'there is no mint route');
    const send = await fetch(`${gateway.base}/v1/sessions/whatever/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3-flash', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(send.status, 404, 'there is no session send route');
    assert.equal(gateway.sent.length, 0, 'neither route calls DeepAI');
  } finally {
    await gateway.close();
  }
});

await checkAsync('the catalog window is reported but never enforced as a byte budget', async () => {
  /*
   * The catalog entry declares 1,048,576 tokens of context. That number is useful in the response
   * and in `x-gateway-prompt`, but turning it into bytes and refusing above them would cut a body
   * the endpoint might have read. A 200 KB prompt goes out untouched, and no budget field claims
   * otherwise.
   */
  const gateway = await deepaiGateway();
  try {
    const answer = await gateway.ask([{ role: 'user', content: 'x'.repeat(200_000) }]);
    assert.equal(answer.status, 200, 'the catalog window does not refuse the body');
    const header = gatewayPrompt(answer);
    assert.equal(header.window, 1_048_576, 'the catalog window rides along');
    assert.equal(header.budget, undefined, 'no byte budget is derived from it');
    assert.equal(header['budget-bytes'], undefined, 'and no override is enforced');
    assert.equal(gateway.sent.length, 1, 'exactly one request reaches upstream');
  } finally {
    await gateway.close();
  }
});

await checkAsync('PROMPT_BUDGET_BYTES is not a setting any more', async () => {
  /*
   * The environment variable used to cap the serialized prompt. It is deliberately gone: an
   * operator cannot know DeepAI's real body limit from here, and the setting only made the gateway
   * reject conversations. The environment key is ignored rather than kept as a dead override.
   */
  const { config } = await import('../server.js');

  assert.equal(config({}).promptBudgetBytes, undefined, 'there is no budget option');
  for (const value of ['200000', '', '   ', 'abc', '0', '-1', '176400.5', '12 bytes']) {
    assert.equal(config({ PROMPT_BUDGET_BYTES: value }).promptBudgetBytes, undefined,
      'PROMPT_BUDGET_BYTES is ignored');
  }
});

await checkAsync('the reasoning effort reaches DeepAI however the caller spells it', async () => {
  /*
   * Reported as "effort is not sent". Three separate reasons it could be, and all were real:
   *
   *  - `minimal` and `xhigh` were not in the map at all, so a client using either had its
   *    field dropped without a word;
   *  - the comparison was case- and whitespace-sensitive, so `HIGH` was dropped too;
   *  - only `reasoning_effort` was read, while clients also send `thinking_level` and a
   *    nested `reasoning.effort`.
   *
   * DeepAI accepts `none|low|medium|high`, so the levels above `high` collapse onto it, as in
   * the app's own map.
   */
  const { effortOf, requestedEffort } = await import('../src/openai.js');

  const expected = {
    none: 'none', off: 'none',
    minimal: 'low', low: 'low', medium: 'medium',
    high: 'high', xhigh: 'high', max: 'high',
  };
  for (const [input, wire] of Object.entries(expected)) {
    assert.equal(effortOf(input), wire, `${input} must become ${wire}`);
    assert.equal(effortOf(input.toUpperCase()), wire, `${input.toUpperCase()} too`);
    assert.equal(effortOf(`  ${input}  `), wire, `whitespace around ${input} must not matter`);
  }
  // A value that is not a level is not a level; and no field at all is not a value.
  for (const junk of ['ludicrous', '', null, undefined, 42, {}]) {
    assert.equal(effortOf(junk), undefined, `${String(junk)} must not become an effort`);
  }

  // Every spelling a client may use is read, and the OpenAI field wins when several are sent.
  assert.equal(requestedEffort({ reasoning_effort: 'high' }), 'high');
  assert.equal(requestedEffort({ thinking_level: 'medium' }), 'medium');
  assert.equal(requestedEffort({ reasoning: { effort: 'low' } }), 'low');
  assert.equal(requestedEffort({ thinking: { effort: 'max' } }), 'max');
  assert.equal(requestedEffort({ reasoning_effort: 'high', thinking_level: 'low' }), 'high',
    'the documented field wins over the alternatives');
  assert.equal(requestedEffort({}), undefined);
  assert.equal(requestedEffort(null), undefined);

  /*
   * And it is actually on the request that leaves the gateway - not merely accepted. This is
   * the part that matters: a mapping that produces the right value into a field nobody sends
   * would still look like "effort is not sent".
   */
  const { openDatabase } = await import('../src/db.js');
  const { saveAccount } = await import('../src/store.js');
  const { generateKey } = await import('../src/keys.js');
  const { createApp } = await import('../server.js');

  const db = openDatabase(':memory:');
  saveAccount(db, { apiKey: 'upstream', username: 'effort-user', isPro: false });
  const key = generateKey();
  db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
    VALUES ('k1', 'k', 'sk-x', ?, 1, 'unlimited', '[]', 'effort-user')`).run(key.hash);

  const realFetch = globalThis.fetch;
  let upstreamBody;
  const catalog = () => new Response(JSON.stringify(CATALOG_PAYLOAD),
    { status: 200, headers: { 'content-type': 'application/json' } });
  const app = createApp(db, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (extra) => realFetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key.plaintext}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'glm-5.3-flash', messages: [{ role: 'user', content: 'hi' }], ...extra }),
  });

  try {
    globalThis.fetch = async (url, init) => {
      if (!String(url).includes('api.deepai.org')) return realFetch(url, init);
      if (String(url).includes('deepai_code/models')) return catalog();
      upstreamBody = JSON.parse(init.body);
      // The backend reasons whatever it is sent - which is the reported behaviour.
      return new Response('data: {"choices":[{"delta":{"reasoning_content":"thinking..."}}]}\n\n'
        + 'data: {"choices":[{"delta":{"content":"the answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    for (const [field, wire] of [['reasoning_effort', 'high'], ['thinking_level', 'medium'],
      ['xhigh', 'high'], ['minimal', 'low']]) {
      const extra = field === 'xhigh' || field === 'minimal'
        ? { reasoning_effort: field }
        : { [field]: wire };
      await send(extra);
      const expectedWire = effortOf(requestedEffort(extra));
      assert.equal(upstreamBody.reasoning_effort, expectedWire,
        `${JSON.stringify(extra)} must reach DeepAI as ${expectedWire}`);
    }

    // No effort asked for is no field sent - not a default that changes what the model does.
    await send({});
    assert.equal(upstreamBody.reasoning_effort, undefined,
      'an absent effort must not become a guess');

    /*
     * "off" is a level, not a separate thinking switch.
     *
     * The app's DeepAI provider is `openai-completions` with
     * `thinkingLevelMap: { off: "none" }`, so its OpenAI branch applies and "off" is
     * `reasoning_effort: "none"`. There is no `thinking` object in that request; the gateway
     * used to add one, and it was measured not to change DeepAI's answer.
     */
    for (const off of ['off', 'none', 'OFF', '  None  ']) {
      await send({ reasoning_effort: off });
      assert.equal(upstreamBody.thinking, undefined,
        `${JSON.stringify(off)} must not invent a thinking switch`);
      assert.equal(upstreamBody.reasoning_effort, 'none',
        'the level the app maps off onto');
    }

    // A level that thinks is the same one field, not an extra switch.
    await send({ reasoning_effort: 'high' });
    assert.equal(upstreamBody.thinking, undefined, 'no thinking object on a thinking level');
    assert.equal(upstreamBody.reasoning_effort, 'high');

    /*
     * The gateway relays whatever reasoning the stub sends, at every effort level. This is a
     * parser test, not a live-lane measurement: an unattested client currently receives the
     * reasoning token count but no text, while the official app's attested transport receives
     * both. The property under test is that the gateway does not hide a field the upstream did
     * send - it never invents one either.
     */
    for (const effort of ['off', 'none', 'high']) {
      await send({ reasoning_effort: effort });
      assert.equal(upstreamBody.reasoning_effort, effort === 'off' ? 'none' : effort);
      const response = await realFetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key.plaintext}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'glm-5.3-flash', stream: false,
          messages: [{ role: 'user', content: 'hi' }], reasoning_effort: effort }),
      });
      const payload = await response.json();
      const message = payload.choices?.[0]?.message ?? {};
      assert.equal(message.reasoning_content, 'thinking...',
        `effort ${effort} must still show the reasoning DeepAI sent`);
      assert.equal(message.content, 'the answer', 'and the answer itself survives');
    }

    // The streaming path must relay it too - a client that asks for SSE should not lose
    // the thinking that the non-streaming body carries.
    const streamed = await realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.plaintext}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3-flash', stream: true,
        messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' }),
    });
    const streamedText = await streamed.text();
    assert.match(streamedText, /"reasoning_content":"thinking\.\.\."/,
      'the stream carries the reasoning before the answer');
    assert.match(streamedText, /"content":"the answer"/, 'and the answer follows it');
  } finally {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('structured reasoning details reach the client too', async () => {
  /*
   * The app stores and replays reasoning as `reasoning_details`, a structured array, not only
   * as the plain `reasoning_content` string. A client that receives only the plain field would
   * lose thinking the upstream actually sent, so both shapes must arrive in the OpenAI shape.
   *
   * These are parser tests against a stub: they prove the gateway relays details when they are
   * present, not that DeepAI sends them to an unattested client. The live lane is measured
   * separately, and it currently returns reasoning tokens without text.
   */
  const { createApp } = await import('../server.js');
  const db = openDatabase(':memory:');
  saveAccount(db, { apiKey: 'upstream', username: 'details-user', isPro: false });
  const key = generateKey();
  db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
    VALUES ('kd', 'd', 'sk-d', ?, 1, 'unlimited', '[]', 'details-user')`).run(key.hash);

  const app = createApp(db, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const realFetch = globalThis.fetch;

  let delta = {};
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('deepai_code/models')) {
      return new Response(JSON.stringify(CATALOG_PAYLOAD),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(
      `data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\n`
      + `data: ${JSON.stringify({ choices: [{ delta: { content: 'the answer' }, finish_reason: 'stop' }] })}\n\n`
      + 'data: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  };

  const ask = (stream) => realFetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key.plaintext}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'glm-5.3-flash', stream,
      messages: [{ role: 'user', content: 'hi' }] }),
  });

  try {
    // The structured form is read in both the text and summary variants.
    delta = { reasoning_details: [
      { type: 'reasoning.text', text: 'first ', signature: 'sig' },
      { type: 'reasoning.summary', summary: 'second' },
    ] };
    const body = await (await ask(false)).json();
    assert.equal(body.choices[0].message.reasoning_content, 'first second',
      'text and summary details become one reasoning string');
    assert.equal(body.choices[0].message.content, 'the answer', 'and the answer survives');

    // A readable plain field wins, so the same thinking is not sent twice.
    delta = { reasoning_content: 'plain', reasoning_details: [{ type: 'reasoning.text', text: 'duplicate' }] };
    const plain = await (await ask(false)).json();
    assert.equal(plain.choices[0].message.reasoning_content, 'plain',
      'the plain field wins over the structured copy');

    // Encrypted details carry no readable text; they must not become an empty reasoning field.
    delta = { reasoning_details: [{ type: 'reasoning.encrypted', data: 'opaque' }] };
    const encrypted = await (await ask(false)).json();
    assert.equal(encrypted.choices[0].message.reasoning_content, undefined,
      'encrypted details are not exposed as text');

    // The streamed path uses the same parser, so it must relay details as well.
    delta = { reasoning_details: [{ type: 'reasoning.text', text: 'streamed thinking' }] };
    const streamed = await (await ask(true)).text();
    assert.match(streamed, /"reasoning_content":"streamed thinking"/,
      'the stream carries structured thinking before the answer');
    assert.match(streamed, /"content":"the answer"/, 'and the answer follows it');
  } finally {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});

await checkAsync('a stream reaches the client as it arrives, not after it is complete', async () => {
  /*
   * A gateway that reads the whole upstream answer and then writes it in one go still
   * produces a correct body - and is useless for streaming, because the caller waits for the
   * slowest token before seeing the first. The only way to tell the two apart from outside is
   * when the pieces arrive, so that is what is measured here.
   *
   * The upstream sends five chunks 120 ms apart. If they are relayed as they come, the
   * arrival times spread over roughly that interval; if they are buffered, they all land
   * together at the end.
   */
  const { openDatabase } = await import('../src/db.js');
  const { saveAccount } = await import('../src/store.js');
  const { generateKey } = await import('../src/keys.js');
  const { createApp } = await import('../server.js');

  const db = openDatabase(':memory:');
  saveAccount(db, { apiKey: 'upstream', username: 'stream-user', isPro: false });
  const key = generateKey();
  db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
    VALUES ('k1', 'k', 'sk-x', ?, 1, 'unlimited', '[]', 'stream-user')`).run(key.hash);

  const realFetch = globalThis.fetch;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const app = createApp(db, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    globalThis.fetch = async (url, init) => {
      if (!String(url).includes('api.deepai.org')) return realFetch(url, init);
      // The handler reads the catalog before it resolves a model.
      if (String(url).includes('deepai_code/models')) {
        return new Response(JSON.stringify(CATALOG_PAYLOAD),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      // Five deltas, each held back by 120 ms, then the terminator.
      const stream = new ReadableStream({
        async start(controller) {
          const encoder = new TextEncoder();
          for (let i = 1; i <= 5; i += 1) {
            await sleep(120);
            controller.enqueue(encoder.encode(`data: {"choices":[{"delta":{"content":"part${i} "}}]}\n\n`));
          }
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const started = Date.now();
    const response = await realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.plaintext}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/,
      'a stream is announced as one');

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const arrivals = [];
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        if (!part.startsWith('data:') || part.includes('[DONE]')) continue;
        try {
          const payload = JSON.parse(part.slice(5));
          if (payload.choices?.[0]?.delta?.content) arrivals.push(Date.now() - started);
        } catch { /* a partial line, ignored */ }
      }
    }

    assert.equal(arrivals.length, 5, 'every delta arrived');
    const spread = arrivals.at(-1) - arrivals[0];
    /*
     * Buffered relaying puts the whole spread at zero: every delta lands in the same tick,
     * once the upstream has finished. Relayed streaming keeps roughly the upstream cadence,
     * so the first and last are 4 x 120 ms apart. The threshold sits far from both.
     */
    assert.ok(spread > 300,
      `the deltas must arrive over time, not together (spread ${spread}ms)`);
    assert.ok(arrivals[0] < 400,
      `the first delta must not wait for the last (first at ${arrivals[0]}ms)`);
  } finally {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('the stream opens before the model has said anything', async () => {
  /*
   * Reported as "you have to wait several seconds for the stream".
   *
   * The hours spent measuring it say the wait is the model's: DeepAI accepts the request in
   * well under a second and then thinks for one to five, and this gateway used to open the
   * caller's stream only on the first token - so the caller had nothing to read, and nothing
   * to show, for the whole of that think. A client cannot tell that apart from a dead
   * gateway, which is how it got reported.
   *
   * The stream now opens as soon as the upstream accepts the call, with the role delta OpenAI
   * sends first. The stub below holds its text back until told otherwise, so the assertions
   * here fail if the gateway waits for it.
   */
  const { openDatabase } = await import('../src/db.js');
  const { saveAccount } = await import('../src/store.js');
  const { generateKey } = await import('../src/keys.js');
  const { createApp } = await import('../server.js');

  const db = openDatabase(':memory:');
  saveAccount(db, { apiKey: 'upstream', username: 'early-user', isPro: false });
  const key = generateKey();
  db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
    VALUES ('k1', 'k', 'sk-x', ?, 1, 'unlimited', '[]', 'early-user')`).run(key.hash);

  const realFetch = globalThis.fetch;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const app = createApp(db, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  let spoken = false;

  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('api.deepai.org')) return realFetch(url, init);
    if (String(url).includes('deepai_code/models')) {
      return new Response(JSON.stringify(CATALOG_PAYLOAD),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const stream = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder();
        // The model thinks for as long as this test wants it to.
        await gate;
        spoken = true;
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  try {
    const pending = realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.plaintext}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    const response = await Promise.race([pending, sleep(2000).then(() => undefined)]);
    assert.ok(response !== undefined,
      'the caller must be able to read before the model speaks');
    assert.equal(spoken, false, 'and it happened while the model was still silent');

    // The one thing this gateway does before DeepAI is asked anything reports its cost.
    assert.match(response.headers.get('server-timing') ?? '', /gwcatalog;dur=\d+/,
      'the catalog read says how long it took');

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const first = decoder.decode((await reader.read()).value, { stream: true });
    assert.match(first, /"delta":\{"role":"assistant"\}/,
      'the stream opens with the role delta OpenAI sends first');

    release();
    let rest = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      rest += decoder.decode(value, { stream: true });
    }
    assert.match(rest, /"content":"hi"/, 'the answer follows on the same stream');
    assert.match(rest, /\[DONE\]/, 'and the stream ends the way a client expects');
  } finally {
    release();
    globalThis.fetch = realFetch;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('a busy model is waited out instead of reported', async () => {
  /*
   * Reported live on longer conversations:
   *
   *   503 {"error":{"message":"DeepAI Code HTTP 503: The model is busy right now. Try again in
   *   a moment."}}
   *
   * Nothing in that request is wrong, and DeepAI's own words say what to do about it: try
   * again in a moment. The desktop app does exactly that (it waits `retry-after` on the same
   * refusal). A gateway that passes it through tells the caller to write retry logic for a
   * condition it can handle itself, so it waits and asks again.
   *
   * The second half pins the ceiling: a worker that stays busy must still fail, and must fail
   * after a bounded number of tries rather than holding the caller.
   */
  const { openDatabase } = await import('../src/db.js');
  const { saveAccount } = await import('../src/store.js');
  const { generateKey } = await import('../src/keys.js');
  const { createApp } = await import('../server.js');

  const db = openDatabase(':memory:');
  saveAccount(db, { apiKey: 'upstream', username: 'busy-user', isPro: false });
  const key = generateKey();
  db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
    VALUES ('k1', 'k', 'sk-x', ?, 1, 'unlimited', '[]', 'busy-user')`).run(key.hash);

  const realFetch = globalThis.fetch;
  const app = createApp(db, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  /** The refusal DeepAI actually sent, as an HTTP response. */
  const busy = () => new Response(
    JSON.stringify({ error: { message: 'The model is busy right now. Try again in a moment.' } }),
    { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '0' } },
  );
  const answer = () => new Response(
    'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
      + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

  const call = (stream) => realFetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key.plaintext}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'glm-5.3-flash', stream, messages: [{ role: 'user', content: 'hi' }] }),
  });

  try {
    let posts = 0;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('deepai_code/models')) {
        return new Response(JSON.stringify(CATALOG_PAYLOAD),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      posts += 1;
      return posts === 1 ? busy() : answer();
    };

    const streamed = await call(true);
    assert.equal(streamed.status, 200, 'the caller gets an answer, not the refusal');
    assert.match(await streamed.text(), /"content":"ok"/, 'and it is the answer that was asked for');
    assert.equal(posts, 2, 'the refusal was asked once more, not passed on');

    // Non-streaming goes through the same path, so it is worth one check of its own.
    posts = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes('deepai_code/models')) {
        return new Response(JSON.stringify(CATALOG_PAYLOAD),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      posts += 1;
      return posts === 1 ? busy() : answer();
    };
    const plain = await (await call(false)).json();
    assert.equal(plain.choices[0].message.content, 'ok', 'a non-streaming caller is waited out too');

    /*
     * The same refusal can arrive inside an accepted stream, as an `error` object rather than
     * a status. It is one condition, so it gets one behaviour: nothing has been forwarded
     * yet, so asking again is still possible and still the right thing to do.
     */
    posts = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes('deepai_code/models')) {
        return new Response(JSON.stringify(CATALOG_PAYLOAD),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      posts += 1;
      if (posts > 1) return answer();
      return new Response(
        'data: {"error":{"message":"The model is busy right now. Try again in a moment."}}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    };
    const inside = await call(true);
    assert.equal(inside.status, 200, 'a refusal inside the stream is not the caller\'s problem either');
    assert.match(await inside.text(), /"content":"ok"/, 'and the retried answer arrives');
    assert.equal(posts, 2, 'asked exactly once more');

    // --- A worker that never frees up must still fail, and stop trying.
    let stuck = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes('deepai_code/models')) {
        return new Response(JSON.stringify(CATALOG_PAYLOAD),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      stuck += 1;
      return busy();
    };
    const failed = await call(false);
    assert.equal(failed.status, 503, 'a model that stays busy is reported as busy');
    assert.equal(stuck, 4, 'after the first attempt and three more, not forever');
    const body = await failed.json();
    assert.match(body.error.message, /busy/i, 'and the message says what happened');
  } finally {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('a 400 on a request carrying an image is retried as text', async () => {
  /*
   * Reported live: attaching an image always failed with
   *
   *   400 DeepAI Code HTTP 400: The model provider rejected this request. Try reducing the
   *   conversation or attachments, or choose another model.
   *
   * Measured against the deployed gateway with the caller's own key: the same prompt as text
   * is answered by every model, and *no* model accepts an image - five shapes of image part,
   * four models, every one a 400. So the catalog advertises `image` and the backend cannot
   * take one, exactly as the app's own comment says ("A backend may reject images even when
   * its catalog advertises vision").
   *
   * Nothing here can make DeepAI accept the image. What it can do is not leave the caller
   * with an error: the prompt is asked again as text, and the model is remembered so the next
   * request never carries an image at all.
   */
  const multimodal = await import('../src/deepai/multimodal.js');
  multimodal.forgetRejections();

  const { openDatabase } = await import('../src/db.js');
  const { saveAccount } = await import('../src/store.js');
  const { generateKey } = await import('../src/keys.js');
  const { createApp } = await import('../server.js');

  const db = openDatabase(':memory:');
  saveAccount(db, { apiKey: 'upstream', username: 'img400-user', isPro: false });
  const key = generateKey();
  db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
    VALUES ('k1', 'k', 'sk-x', ?, 1, 'unlimited', '[]', 'img400-user')`).run(key.hash);

  const realFetch = globalThis.fetch;
  const sent = [];
  const app = createApp(db, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const ask = () => realFetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key.plaintext}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'glm-5.3-flash', stream: false, messages: [{ role: 'user', content: [
      { type: 'text', text: 'what colour is it?' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } },
    ] }] }),
  }).then((response) => response.json());

  try {
    globalThis.fetch = async (url, init) => {
      if (!String(url).includes('api.deepai.org')) return realFetch(url, init);
      if (String(url).includes('deepai_code/models')) {
        return new Response(JSON.stringify(CATALOG_PAYLOAD),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const body = JSON.parse(init.body);
      const hasImage = body.messages.some((message) => Array.isArray(message.content)
        && message.content.some((part) => part.type === 'image_url'));
      sent.push(hasImage ? 'image' : 'text');
      if (hasImage) {
        // What the live gateway returns for an image, verbatim.
        return new Response(JSON.stringify({ error: {
          message: 'The model provider rejected this request. Try reducing the conversation or attachments, or choose another model.',
        } }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      return new Response('data: {"choices":[{"delta":{"content":"red"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    // The first request is retried, and the caller sees the answer rather than the 400.
    const first = await ask();
    assert.deepEqual(sent, ['image', 'text'], 'the request is retried without the image');
    assert.equal(first.error, undefined, `the caller gets an answer, not the 400: ${JSON.stringify(first.error)}`);
    assert.equal(first.choices?.[0]?.message?.content, 'red');

    // The model is known to refuse images now, so nothing is sent with one again.
    sent.length = 0;
    const second = await ask();
    assert.deepEqual(sent, ['text'], 'a remembered refusal is filtered before the request');
    assert.equal(second.choices?.[0]?.message?.content, 'red');
  } finally {
    globalThis.fetch = realFetch;
    multimodal.forgetRejections();
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('an image is sent only to a model that takes one, and a note says where it went', async () => {
  /*
   * An image that never reached the model and an image the model saw but ignored look
   * identical from the answer: both come back as text that does not mention it. The gateway
   * therefore decides before the request, and the note in the body it sends is the record:
   * a model the catalog gives no vision is DeepAI's decision, while a remembered refusal is
   * this gateway's own memory (it expires).
   */
  const multimodal = await import('../src/deepai/multimodal.js');
  multimodal.forgetRejections();

  const { openDatabase } = await import('../src/db.js');
  const { saveAccount } = await import('../src/store.js');
  const { generateKey } = await import('../src/keys.js');
  const { createApp } = await import('../server.js');

  const db = openDatabase(':memory:');
  saveAccount(db, { apiKey: 'upstream', username: 'img-log', isPro: false });
  const key = generateKey();
  db.prepare(`INSERT INTO api_keys (id, name, prefix, key_hash, created_at, limit_window, allowed_models, owner_username)
    VALUES ('k1', 'k', 'sk-x', ?, 1, 'unlimited', '[]', 'img-log')`).run(key.hash);

  const realFetch = globalThis.fetch;
  const upstreamBodies = [];
  const app = createApp(db, { log: () => {}, logRequests: true });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const ask = (model, withImage) => realFetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key.plaintext}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: false, messages: [{ role: 'user', content: withImage
      ? [{ type: 'text', text: 'x' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }]
      : 'x' }] }),
  });

  try {
    globalThis.fetch = async (url, init) => {
      if (!String(url).includes('api.deepai.org')) return realFetch(url, init);
      // Two models: one the catalog gives vision, one it does not.
      if (String(url).includes('deepai_code/models')) {
        return new Response(JSON.stringify({ models: [
          { id: 'sees-images', name: 'S', reasoning: true, input: ['text', 'image'],
            contextWindow: 100000, maxTokens: 1000, premier: false, theosPerRequest: '0' },
          { id: 'text-only', name: 'T', reasoning: true, input: ['text'],
            contextWindow: 100000, maxTokens: 1000, premier: false, theosPerRequest: '0' },
        ] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      upstreamBodies.push(String(init?.body ?? ''));
      return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const lastBody = () => upstreamBodies.at(-1) ?? '';
    const sentImage = () => lastBody().includes('data:image/png;base64,AA');
    const omitted = /\[image omitted: this model does not accept images\]/;

    // No image at all.
    await ask('sees-images', false);
    assert.equal(sentImage(), false, 'a text-only request carries no image');
    assert.doesNotMatch(lastBody(), omitted, 'and no omission note');

    // An image, and a model the catalog says has vision: it is sent.
    await ask('sees-images', true);
    assert.equal(sentImage(), true, 'a model with vision gets the image');
    assert.doesNotMatch(lastBody(), omitted, 'and no omission note');

    // A model the catalog gives no vision: dropped before the request, with a note.
    await ask('text-only', true);
    assert.equal(sentImage(), false, 'a model the catalog gives no vision never sees it');
    assert.match(lastBody(), omitted, 'the image is replaced by a note where it was');

    // A model that refused recently: dropped, with the same note.
    multimodal.noteMultimodalRejection('sees-images');
    await ask('sees-images', true);
    assert.equal(sentImage(), false, 'a remembered refusal drops it too');
    assert.match(lastBody(), omitted, 'with the same note, not a silent drop');

    // And the memory expiring puts the image back on the wire.
    multimodal.forgetRejections();
    await ask('sees-images', true);
    assert.equal(sentImage(), true, 'forgetting a refusal restores the image');
  } finally {
    globalThis.fetch = realFetch;
    multimodal.forgetRejections();
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('the catalog is read on a random eight to twelve minute schedule', async () => {
/*
 * Asked for directly: a model-list call reads the models when the kept copy is older than a
 * random eight to twelve minute window, and every call in between answers from that copy. No
 * model is written into the source; the list exists only because DeepAI sent it.
 *
 * Reading on the request path rather than from a timer means an idle gateway makes no upstream
 * calls. Random rather than fixed so that deployments of this gateway do not all read the
 * catalog in the same minute forever.
 */
const catalog = await import('../src/deepai/catalog.js');
const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
let reads = 0;
let payloadCount = 1;

const modelsResponse = () => {
const models = Array.from({ length: payloadCount }, (_, index) => ({
id: `model-${index}`, name: `Model ${index}`, reasoning: true, input: ['text'],
contextWindow: 1000, maxTokens: 100, premier: false, theosPerRequest: '0',
}));
return new Response(JSON.stringify({ models }),
{ status: 200, headers: { 'content-type': 'application/json' } });
};
const goodFetch = async (url, init) => {
if (!String(url).includes('deepai_code/models')) return realFetch(url, init);
reads += 1;
return modelsResponse();
};
globalThis.fetch = goodFetch;

const EIGHT = 8 * 60_000;
const TWELVE = 12 * 60_000;
let clock = 1_000_000;
const options = { minMs: EIGHT, maxMs: TWELVE, random: () => 0.5, now: () => clock };
const read = () => catalog.ensureCatalog(undefined, undefined, options);

try {
catalog.resetCatalog();
// --- One read shared by every caller, and the rest answer from memory.
const first = await Promise.all([read(), read(), read()]);
assert.equal(reads, 1, 'concurrent callers share one read');
assert.equal(first[0].length, 1);
assert.equal(catalog.catalogSnapshot().length, 1, 'and it is kept');
clock += 1;
await read();
assert.equal(reads, 1, 'a later call answers from the kept copy, not a new read');
assert.ok(catalog.catalogAge() >= 0, 'and its age is known');

// --- The window itself, as a pure function of its inputs.
const delayAt = (r) => catalog.nextRefreshDelay({ minMs: EIGHT, maxMs: TWELVE, random: () => r });
assert.equal(delayAt(0), EIGHT, 'the window starts at eight minutes');
assert.equal(delayAt(1), TWELVE, 'and ends at twelve');
assert.equal(delayAt(0.5), EIGHT + (TWELVE - EIGHT) / 2, 'halfway is halfway');
for (let i = 0; i <= 100; i += 1) {
const delay = delayAt(i / 100);
assert.ok(delay >= EIGHT && delay <= TWELVE, `a delay must stay inside the window, saw ${delay}`);
}
// Different points, not one fixed value: that is what keeps deployments out of step.
assert.ok(new Set([0.1, 0.4, 0.7, 0.95].map(delayAt)).size === 4,
'the random source moves the read inside the window');
// A default with nothing configured still lands in the documented window.
for (const r of [0, 0.33, 0.99]) {
const delay = catalog.nextRefreshDelay({ random: () => r });
assert.ok(delay >= EIGHT && delay <= TWELVE, `the default window is eight to twelve, saw ${delay}`);
}
assert.equal(typeof catalog.startCatalogRefresh, 'undefined',
'no timer competes with the request path');

// --- A request after the window reads again; the one right after it does not.
clock += catalog.nextRefreshDelay(options);
assert.equal((await read()).length, 1);
assert.equal(reads, 2, 'a stale catalog is read on the request that finds it stale');
clock += 1;
await read();
assert.equal(reads, 2, 'and the fresh copy is kept for the rest of the window');

// --- A failed re-read keeps the list that was correct a moment ago.
clock += catalog.nextRefreshDelay(options);
globalThis.fetch = async () => { throw new Error('getaddrinfo ENOTFOUND api.deepai.org'); };
assert.equal((await read()).length, 1, 'a failed re-read still answers from the kept list');
assert.equal(reads, 2, 'and the failure itself is a read attempt');

payloadCount = 2;
globalThis.fetch = goodFetch;
assert.equal(await catalog.refreshCatalog({ log: () => {} }), true);
assert.equal(catalog.catalogSnapshot().length, 2, 'a good read replaces the list');
globalThis.fetch = async () => { throw new Error('getaddrinfo ENOTFOUND api.deepai.org'); };
assert.equal(await catalog.refreshCatalog({ log: () => {} }), false, 'a failed read is reported');
assert.equal(catalog.catalogSnapshot().length, 2,
'and does not empty a catalog that was working');
} finally {
globalThis.fetch = realFetch;
globalThis.setTimeout = realSetTimeout;
catalog.resetCatalog();
}
});

await checkAsync('the account is polled only while the tab is on screen', async () => {
  /*
   * A dashboard left open in a background tab used to ask for the account every minute for as
   * long as the browser stayed open, and once more per additional tab. The tab that is on
   * screen is the only one showing the result, so the timer is stopped when the tab goes to
   * the background and started again when it comes back.
   *
   * The events are dispatched for real here: the sandbox records the handlers app.js
   * registers and hands them back, so this exercises the wiring rather than the helper alone.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const vm = await import('node:vm');
  const root = new URL('..', import.meta.url).pathname;
  const source = readFileSync(join(root, 'public', 'app.js'), 'utf8');

  const nodes = new Map();
  const element = () => {
    const n = {
      innerHTML: '', textContent: '', hidden: false, disabled: false, className: '',
      dataset: {}, style: {}, value: '', attrs: {}, children: [],
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener() {}, appendChild(c) { n.children.push(c); },
      append(...c) { n.children.push(...c); }, remove() {},
      replaceChildren(...c) { n.children = Array.from(c); },
      querySelector: () => null, querySelectorAll: () => [],
      setAttribute(k, v) { n.attrs[k] = v; }, getAttribute(k) { return n.attrs[k] ?? null; },
      closest: () => null, focus() {}, select() {}, insertAdjacentHTML() {}, scrollIntoView() {},
    };
    return n;
  };
  for (const id of ['view', 'toasts', 'modal', 'modal-title', 'modal-body', 'modal-close',
    'account-badge', 'account-badge-text', 'auth-button', 'nav', 'theme-toggle',
    'locale-button', 'locale-menu', 'locale-flag', 'currency-button', 'currency-menu', 'currency-sign']) {
    nodes.set(id, element());
  }

  const handlers = new Map();
  const intervals = new Map();
  const cleared = [];
  let nextTimer = 1;
  const requests = [];

  const documentStub = {
    // Mutable from the test, which is what makes the visibility transitions possible.
    visibilityState: 'visible',
    getElementById: (id) => { if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id); },
    createElement: () => element(), querySelector: () => null, querySelectorAll: () => [],
    addEventListener: (type, fn) => { handlers.set(type, fn); },
    documentElement: { lang: '', dataset: {} }, visibilityState: 'visible',
    body: element(),
  };
  const windowStub = {
    addEventListener: (type, fn) => { handlers.set(type, fn); },
    matchMedia: () => ({ matches: false, addEventListener() {} }), location: { assign() {} },
  };
  const emptyTotals = {
    totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
    requests: 0, failedRequests: 0, costUsd: 0,
  };

  const sandbox = {
    document: documentStub,
    window: windowStub,
    location: { search: '', pathname: '/', hash: '' },
    history: { replaceState() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { language: 'en-GB', languages: ['en-GB'] },
    fetch: async (url) => {
      const target = String(url);
      requests.push(target);
      if (target.includes('/locales/')) return localeResponse();
      const body = target.includes('/dashboard')
        ? { account: { signedIn: true, username: 'someone', allowance: { balance: '4.5', granted: '10' },
            balanceLow: false, keyQuota: { used: 0, max: 5, remaining: 5, atLimit: false } },
            keys: [], events: [], recent: [], refreshIssue: null,
            usage: { today: emptyTotals, month: emptyTotals, all: emptyTotals, daily: [], modelsMonth: [] } }
        : { ok: true, models: [] };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    setInterval: (fn, ms) => { const id = nextTimer += 1; intervals.set(id, { fn, ms }); return id; },
    clearInterval: (id) => { cleared.push(id); intervals.delete(id); },
    setTimeout: () => 0,
    console, Intl, URLSearchParams, Response, Error, JSON, Math, Number, String, Array,
    Object, Boolean, Date, RegExp, Promise, isNaN, parseInt, parseFloat,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  new vm.Script(source, { filename: 'app.js' }).runInContext(sandbox);
  await new Promise((resolve) => setTimeout(resolve, 60));

  const accountReads = () => requests.filter((u) => u.includes('/api/dashboard')).length;
  const bootReads = requests.filter((target) => target.includes('/api/') && !target.includes('/locales/'));
  assert.deepEqual(bootReads, ['/api/dashboard?refresh=1'],
    'the whole overview boots from one data request, with the live balance read folded in');

  // On screen: one timer, and it asks for the account when it fires.
  assert.equal(intervals.size, 1, 'a visible tab polls');
  const [timerId, timer] = [...intervals.entries()][0];
  assert.equal(timer.ms, 60_000, 'once a minute');
  const before = accountReads();
  timer.fn();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(accountReads() > before, 'and the tick reads the account');

  // Backgrounded: the timer is stopped outright, so there is nothing left to fire.
  documentStub.visibilityState = 'hidden';
  handlers.get('visibilitychange')();
  assert.equal(intervals.size, 0, 'a background tab has no timer at all');
  assert.ok(cleared.includes(timerId), 'the one that was running is cleared');
  const whileHidden = accountReads();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(accountReads(), whileHidden, 'and nothing is requested while it is away');

  // Returning: it reads immediately, rather than waiting out the rest of the minute.
  documentStub.visibilityState = 'visible';
  handlers.get('visibilitychange')();
  assert.equal(intervals.size, 1, 'the timer comes back');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(accountReads() > whileHidden, 'with an immediate read, not a stale balance');

  // The whole client keeps exactly one such timer, whatever else it grows later.
  assert.equal((source.match(/setInterval\(/g) ?? []).length, 1, 'one timer in the client');
  assert.equal((source.match(/visibilitychange/g) ?? []).length, 1, 'and one place that reacts to it');
});

await checkAsync('the sign-in card is three steps, a link, a field and a button', async () => {
  /*
   * One route in, and it is DeepAI's: the visitor authenticates there, copies the address the
   * browser could not open, and pastes it back. No password is typed into this gateway and no
   * key is asked for - the callback address carries the one-shot code that proves the sign-in.
   *
   * The button is an anchor with `target="_blank"` rather than a click handler, so it opens a
   * tab instead of being caught by a popup blocker: its address is fetched while the card is
   * drawn. That is also why the address is resolved rather than embedded - it carries the
   * `state` this gateway generated.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const vm = await import('node:vm');
  const root = new URL('..', import.meta.url).pathname;
  const source = readFileSync(join(root, 'public', 'app.js'), 'utf8');

  const nodes = new Map();
  const node = () => ({
    innerHTML: '', textContent: '', hidden: false, disabled: false, className: '',
    dataset: {}, style: {}, value: '', attrs: {}, children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, appendChild() {}, remove() {},
    replaceChildren(...children) { this.children = Array.from(children); },
    querySelector: () => null, querySelectorAll: () => [],
    setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k] ?? null; },
    closest: () => null, focus() {}, select() {}, insertAdjacentHTML() {}, scrollIntoView() {},
  });
  for (const id of ['view', 'toasts', 'modal', 'modal-title', 'modal-body', 'modal-close',
    'account-badge', 'account-badge-text', 'auth-button', 'nav', 'theme-toggle', 'auth-button',
    'locale-button', 'locale-menu', 'locale-flag', 'currency-button', 'currency-menu', 'currency-sign']) {
    nodes.set(id, node());
  }
  const sandbox = {
    document: {
      getElementById: (id) => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); },
      createElement: () => node(), querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, documentElement: { lang: '', dataset: {} },
      visibilityState: 'visible', body: node(),
    },
    window: { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), location: { assign() {} } },
    location: { search: '', pathname: '/', hash: '' },
    history: { replaceState() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { language: 'en-GB', languages: ['en-GB'] },
    fetch: async (url) => {
      if (String(url).includes('/locales/')) return localeResponse();
      return new Response(JSON.stringify({ ok: true, signedIn: false, username: '', allowance: null,
        balanceLow: false, keyQuota: { used: 0, max: 5, remaining: 5, atLimit: false } }),
      { status: 200, headers: { 'content-type': 'application/json' } });
    },
    setInterval: () => 0, setTimeout: () => 0, clearInterval() {},
    console, Intl, URLSearchParams, Response, Error, JSON, Math, Number, String, Array,
    Object, Boolean, Date, RegExp, Promise, isNaN, parseInt, parseFloat,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  new vm.Script(source, { filename: 'app.js' }).runInContext(sandbox);
  await new Promise((resolve) => setTimeout(resolve, 60));
  const html = vm.runInContext('signInRoutes()', sandbox);

  // The three steps, in a blue box, before anything is clicked.
  assert.match(html, /note note--attention/, 'the steps sit in an info box');
  assert.match(html, /<li>Authenticate with <strong>DeepAI<\/strong><\/li>/, 'step 1 is authenticate');
  assert.match(html, /<li>Copy callback url<\/li>/, 'step 2 is copy the callback url');
  assert.match(html, /<li>Paste it below<\/li>/, 'step 3 is paste it');
  const boxAt = html.indexOf('note--attention');
  const linkAt = html.indexOf('login-browser');
  assert.ok(boxAt < linkAt, 'and the steps come before the button');

  // The link: a real anchor, opening a new tab, with no address baked in.
  assert.match(html, /<a class="btn btn--secondary" id="login-browser" target="_blank"/,
    'the button is an anchor that opens a new tab');
  assert.match(html, /rel="noopener noreferrer"/, 'without handing it the opener');
  assert.match(html, /href="#"/, 'and with no address until one is resolved');
  assert.match(html, />Get callback url</, 'labelled as asked');

  // The field is one line, and the button says what it does.
  assert.match(html, /<input class="input input--url" id="browser-paste" type="text"/,
    'a one-line field');

  /*
   * The placeholder is the address this deployment will actually be redirected to, which the
   * server puts on the body because it depends on the port the gateway runs on. A constant
   * here advertised `:8787` to every deployment, including the ones not on that port.
   */
  sandbox.document.body.dataset.callbackUrl = 'http://127.0.0.1:25912/callback';
  const ported = vm.runInContext('signInRoutes()', sandbox);
  assert.match(ported, /placeholder="http:\/\/127\.0\.0\.1:25912\/callback\?code=\.\.\.&amp;state=\.\.\."/,
    'the field shows the configured port, not the default one');
  assert.ok(!ported.includes(':8787'), 'and never the default port a deployment may not be on');
  assert.match(html, /id="login-finish"[^>]*>Log in</, 'and a primary button that logs in');
  assert.match(html, /class="btn btn--primary btn--cta" id="login-finish"/,
    'the way into the account is the only primary action on the card');
  assert.ok(!html.includes('btn--wide'), 'and it keeps a normal width rather than filling the card');

  const css = readFileSync(join(root, 'public', 'app.css'), 'utf8');

  /*
   * The walkthrough is the last thing in the box, because it belongs to the steps above it.
   *
   * `metadata` is deliberate: it means the file is not fetched until the visitor asks for it,
   * so a 2 MB recording does not ride along with the dashboard for everyone who never plays
   * it. Played inline rather than as a download, and the recording keeps its own aspect ratio.
   */
  const videoIdx = html.indexOf('<video');
  assert.ok(videoIdx > html.indexOf('step__list'), 'the film is at the foot of the box');
  assert.match(html, /<video class="signin-video" controls preload="metadata" playsinline/, 'a video, not a link');
  assert.match(html, /src="\/assets\/login-tutorial\.mp4"/, 'and the recording that is shipped');
  assert.match(html, /<a href="\/assets\/login-tutorial\.mp4">[^<]+<\/a>/,
    'with a link as the fallback for a browser without video');
  assert.ok(videoIdx < html.indexOf('login-browser'), 'and above the button, where the steps are');
  assert.match(css, /aspect-ratio:\s*2520 \/ 1080/, 'with the recording own shape reserved');
  assert.match(css, /\.signin-video \{[^}]*width:\s*100%/, 'and full width of the box');

  /*
   * The button must not underline on hover, and the steps must be readable.
   *
   * Both were reported from the rendered page: `a:hover` is more specific than `.btn`, so the
   * link styled as a button underlined itself; and the steps rendered at the 13px of body
   * copy, which made the one thing that has to be read look like a footnote beside the button
   * it explains.
   */
  assert.match(css, /\.btn:hover \{[^}]*text-decoration:\s*none/, 'a button link must not underline on hover');
  const base = Number(/\.note \{[^}]*font-size:\s*([\d.]+)px/.exec(css)?.[1] ?? 0);
  const attention = Number(/\.note--attention \{[^}]*font-size:\s*([\d.]+)px/.exec(css)?.[1] ?? 0);
  assert.ok(attention > base, `the steps must be larger than body copy (${attention} vs ${base})`);
  assert.match(css, /\.note--attention \{[^}]*var\(--badge-amber-bg\)/, 'and in the attention colour');

  // Nothing of the routes that were removed may remain, on the card or in the source.
  for (const gone of ['key-paste', 'login-with-key', 'profile-paste', 'login-with-profile',
    'content-saved', 'content-forget']) {
    assert.ok(!html.includes(gone), `removed: ${gone} must not be on the card`);
  }
  for (const gone of ['signInWithKey', 'keyPasteHelp', 'rememberContent', 'parseAccountPaste']) {
    assert.ok(!source.includes(gone), `removed: ${gone} must not be in the source`);
  }
});


await checkAsync('the overview names both APIs and levels its cards', async () => {
  /*
   * OpenAI and Anthropic are both entry points, so both get a labelled group and enough of a
   * curl to be copied without guessing. The overview is also a measured gallery: its cards
   * are laid out by their real height rather than by a fixed row, which is what keeps the two
   * columns level when their contents differ.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const vm = await import('node:vm');
  const root = new URL('..', import.meta.url).pathname;
  const source = readFileSync(join(root, 'public', 'app.js'), 'utf8');
  const css = readFileSync(join(root, 'public', 'app.css'), 'utf8');

  assert.match(source, /id="home-snippets-openai"/, 'the overview explains OpenAI');
  assert.match(source, /id="home-snippets-anthropic"/, 'and Anthropic beside it');
  assert.ok(source.includes('OPENAI_BASE_URL=${base}'), 'with the OpenAI base URL');
  assert.ok(source.includes('ANTHROPIC_BASE_URL=${location.origin}'), 'and the Anthropic origin');
  assert.ok(source.includes('curl ${base}/messages'), 'including an Anthropic curl');
  assert.match(source, /-H "x-api-key: sk-\.\.\."/, 'authenticated the Anthropic way');
  assert.match(source, /-H "anthropic-version: 2023-06-01"/, 'with the required version header');
  assert.ok(source.includes('id="auth-snippets-openai"'), 'the keys page carries OpenAI too');
  assert.ok(source.includes('id="auth-snippets-anthropic"'), 'and Anthropic, not only OpenAI');

  // The two columns have to be able to end level, or the gallery is a row grid again.
  assert.match(css, /\.home-masonry__col \{[^}]*display:\s*flex/, 'the columns are flex stacks');
  assert.match(css, /\.home-masonry\[data-columns="1"\]/, 'and collapse to one column');
  assert.match(css, /@media \(max-width: 1080px\) \{[^}]*\.home-masonry \{[^}]*grid-template-columns: minmax\(0, 1fr\)/,
    'the narrow layout is one column');
  assert.match(css, /\.home-masonry__col > \.card \{[^}]*display:\s*flex;[^}]*flex-direction:\s*column/,
    'the gallery makes a card a column, so its contents can fill the height given to it');
  assert.match(css, /#home-snippets-openai, #home-snippets-anthropic \{[^}]*flex:\s*1 1 auto/,
    'and the terminal boxes inside a stretched card grow with it');
  assert.match(source, /state\.dashboard\?\.events/,
    'the account card\'s last five events arrive in the dashboard response');
  const homeSource = source.slice(source.indexOf('async function renderHome'),
    source.indexOf('/* -------------------------------------------------------------------- keys */'));
  assert.match(homeSource, /if \(state\.account\?\.signedIn\) renderAuthEvents\(state\.dashboard\?\.events \?\? \[\]\);/,
    'and a fresh sign-in paints the trail from the same payload, not a later request');
  assert.match(source, /<table class="table table--activity">/, 'and shows them as a table, not a sentence');
  assert.match(css, /\.auth-activity__scroll \{[^}]*max-height:\s*240px[^}]*overflow-y:\s*auto/,
    'with a bounded window that can stretch a little');
  assert.match(css, /\.table--activity \{[^}]*height:\s*100%/,
    'and the table fills that window, so its rows stretch evenly instead of leaving a gap');

  // Run just the layout function, with nodes that report fixed heights.
  const start = source.indexOf('function layoutHomeMasonry() {');
  const end = source.indexOf('\n}\n\nlet homeLayoutTimer', start) + 2;

  const makeStyle = () => ({
    height: '', flexGrow: '',
    removeProperty(name) {
      this[name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = '';
    },
  });
  const detach = (node) => {
    if (node.parent === null) return;
    node.parent.children = node.parent.children.filter((child) => child !== node);
    node.parent = null;
  };
  const makeNode = (height) => ({
    style: makeStyle(), dataset: {}, className: '', children: [], parent: null,
    getBoundingClientRect: () => ({ width: 480, height }),
    appendChild(child) { detach(child); child.parent = this; this.children.push(child); },
    replaceChildren(...children) {
      for (const child of this.children) child.parent = null;
      this.children = children;
      for (const child of children) child.parent = this;
    },
    querySelectorAll: () => [],
  });

  const cards = [300, 100, 200, 250].map(makeNode);
  const home = {
    dataset: {}, clientWidth: 1000, style: makeStyle(), children: [], parent: null,
    querySelectorAll: (selector) => selector === '.card[data-masonry-card]' ? cards : [],
    replaceChildren(...children) {
      for (const child of this.children) child.parent = null;
      this.children = children;
      for (const child of children) child.parent = this;
    },
    appendChild(child) { detach(child); child.parent = this; this.children.push(child); },
  };
  let wide = true;
  const sandbox = {
    $: (id) => id === 'home-masonry' ? home : null,
    document: { createElement: () => makeNode(0) },
    window: {
      matchMedia: () => ({ matches: wide }),
      getComputedStyle: () => ({ rowGap: '14px' }),
    },
    Math, Number, String, Array, Object, Infinity,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end) + '\nlayoutHomeMasonry();', sandbox);

  assert.equal(home.dataset.columns, '2', 'a wide overview has two columns');
  assert.equal(home.children.length, 2, 'and exactly two column boxes');
  const [left, right] = home.children;
  assert.equal(left.style.height, right.style.height, 'both columns end on the same line');
  assert.equal(left.style.height, '464px', 'at the height of the taller stack');
  assert.deepEqual(left.children.slice(0, 2).map((card) => card.children.length), [0, 0],
    'the shorter stack keeps its cards');
  assert.deepEqual(left.children.map((card) => card.style.flexGrow), ['300', '100'],
    'and grows them in proportion to their content');
  assert.deepEqual(right.children.map((card) => card.style.flexGrow), ['200', '250'],
    'so neither column ends short');

  wide = false;
  vm.runInContext('layoutHomeMasonry();', sandbox);
  assert.equal(home.dataset.columns, '1', 'a narrow overview is one column');
  assert.deepEqual(home.children, cards, 'with the cards back in source order');
  assert.deepEqual(cards.map((card) => card.style.flexGrow), ['', '', '', ''],
    'and no stretch left over from the wide layout');

  // The one instruction that matters most is short, exact, and in every language.
  const locales = ['en', 'pl', 'de', 'es', 'hi'];
  const loaded = locales.map((locale) => JSON.parse(
    readFileSync(join(root, 'public', 'locales', `${locale}.json`), 'utf8'),
  ));
  assert.equal(loaded[1]['signin.socialOnly'],
    'Tylko konta zalogowane przez Google i Apple są obsługiwane.',
    'the Polish sign-in warning is the exact short sentence');
  assert.equal(loaded[1]['signin.loginToGateway'], 'Zaloguj', 'and the login button says only that');
  assert.equal(loaded[1]['account.sessionNote'],
    'Sesja tej przeglądarki kończy się {when}.',
    'the account card names the session end without explaining logout again');
  for (let index = 0; index < locales.length; index += 1) {
    assert.ok(loaded[index]['keys.authAnthropicSub'], `${locales[index]} explains the Anthropic key`);
    assert.ok(loaded[index]['home.useItAnthropicSub'], `${locales[index]} explains Anthropic use`);
    assert.ok(loaded[index]['account.activityTitle'], `${locales[index]} names the activity table`);
    assert.ok(loaded[index]['account.activityEvent'], `${locales[index]} names its event column`);
    assert.ok(loaded[index]['account.activityEmpty'], `${locales[index]} says when there is nothing to show`);
    for (const event of ['account.remove', 'denied', 'key.create', 'key.revoke', 'key.update', 'login', 'logout', 'pricing.refresh', 'refresh', 'settings.defaultModel', 'usage.export']) {
      assert.ok(loaded[index][`authEvent.${event}`], `${locales[index]} labels ${event}`);
    }
  }
});

await checkAsync('both signed-out screens offer the one route', async () => {
  /*
   * There are two: the log-in screen and the account card on the overview. They each
   * carried their own copy of the sign-in markup once, so rewriting the screen changed
   * only one of them - a deploy that had shipped, showing a screen that did not exist.
   * Both now render the same block through one function, and this holds them to it.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const vm = await import('node:vm');
  const root = new URL('..', import.meta.url).pathname;
  const source = readFileSync(join(root, 'public', 'app.js'), 'utf8');

  const boot = async (account) => {
    const nodes = new Map();
    const node = () => ({
      innerHTML: '', textContent: '', hidden: false, disabled: false, className: '',
      dataset: {}, style: {}, value: '',
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener() {}, appendChild() {}, remove() {},
      replaceChildren(...children) { this.children = Array.from(children); },
      querySelector: () => null, querySelectorAll: () => [], setAttribute() {},
      getAttribute: () => null, closest: () => null, focus() {}, select() {},
      insertAdjacentHTML() {}, scrollIntoView() {},
    });
    for (const id of ['view', 'toasts', 'modal', 'modal-title', 'modal-body', 'modal-close',
      'account-badge', 'account-badge-text', 'auth-button', 'nav', 'theme-toggle', 'auth-button', 'locale-button', 'locale-menu', 'locale-flag', 'currency-button', 'currency-menu', 'currency-sign']) nodes.set(id, node());
    const sandbox = {
      document: {
        getElementById: (id) => nodes.get(id) ?? null,
        createElement: () => node(), querySelector: () => null, querySelectorAll: () => [],
        addEventListener() {}, documentElement: node(), visibilityState: 'visible', body: node(),
      },
      window: { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), location: { assign() {} } },
      location: { search: '', pathname: '/', hash: '' },
      history: { replaceState() {} },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      navigator: { language: 'en-GB', languages: ['en-GB'] },
      fetch: async (url) => {
        if (String(url).includes('/locales/')) return localeResponse();
        const payload = String(url).includes('/dashboard')
          ? { account, keys: [], events: [], recent: [], refreshIssue: null }
          : { ok: true, models: [] };
        return new Response(JSON.stringify(payload),
          { status: 200, headers: { 'content-type': 'application/json' } });
      },
      setInterval: () => 0, setTimeout: () => 0, clearInterval() {},
      console, Intl, URLSearchParams, Response, Error, JSON, Math, Number, String, Array,
      Object, Boolean, Date, RegExp, Promise, isNaN, parseInt, parseFloat,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    new vm.Script(source, { filename: 'app.js' }).runInContext(sandbox);
    await new Promise((resolve) => setTimeout(resolve, 60));
    return { nodes, sandbox };
  };

  const signedOut = {
    ok: true, signedIn: false, username: '', displayName: '',
    allowance: null, balanceLow: false,
    keyQuota: { used: 0, max: 5, remaining: 5, atLimit: false },
  };

  const first = await boot(signedOut);
  const loginScreen = first.nodes.get('view').innerHTML;
  const second = await boot(signedOut);
  const card = second.sandbox.accountCard();

  for (const [name, html] of [['the log-in screen', loginScreen], ['the account card', card]]) {
    assert.match(html, /id="(account-)?browser-paste"/, `${name} must offer the address field`);
    assert.match(html, /id="(account-)?login-finish"/, `${name} must submit it`);
    assert.match(html, /id="(account-)?login-browser"/, `${name} must offer the DeepAI link`);
    assert.match(html, /note note--attention/, `${name} must show the steps`);
    for (const gone of ['id="password-form"', 'id="api-key"', 'id="signin"', 'key-paste',
      'login-with-key', 'profile-paste', 'Raw Data', 'daily-time-sync']) {
      assert.ok(!html.includes(gone), `${name} must not offer a removed route: ${gone}`);
    }
  }

  // The replaced controls must be gone from the source, not merely unreachable.
  for (const gone of ['id="password-form"', 'id="api-key"', 'id="signin"', 'passwordForm(', 'keyForm(']) {
    assert.ok(!source.includes(gone), `${gone} must not remain in the source`);
  }
});

await checkAsync('a privileged port is replaced with one DeepAI accepts', async () => {
  /*
   * DeepAI parses `port` as a port a native app could be listening on, and answers
   * `400 Invalid desktop sign-in request` for anything below 1024 - so a gateway on 80 or
   * 443 had no valid value to send and the sign-in could not even be started. `0` and a
   * negative are refused for the same reason.
   *
   * A normal port is sent in their place. Nothing depends on it: DeepAI only uses the port to
   * build a redirect to `127.0.0.1`, which generally cannot load, and the sign-in is finished
   * by pasting the address back - redeemed by the `state` alone, never by the port.
   *
   * Binding 80 is not possible without privileges, so the local port is substituted on the
   * request before Express sees it. The route, the query it builds and the address it reports
   * are all the real ones.
   */
  const { createServer } = await import('node:http');
  const { openDatabase } = await import('../src/db.js');
  const { createApp } = await import('../server.js');
  const { advertisedCallbackPort, FALLBACK_CALLBACK_PORT } = await import('../src/deepai/callback-login.js');

  // The pure decision, first, because it is where the rule lives.
  assert.equal(FALLBACK_CALLBACK_PORT, 8787, 'the replacement is the port this project uses by default');
  for (const port of [80, 443, 1, 1023, 0, -1, 65536, NaN, undefined, 'not a port']) {
    assert.equal(advertisedCallbackPort(port), FALLBACK_CALLBACK_PORT,
      `${String(port)} is not a port to name to DeepAI`);
  }
  for (const port of [1024, 3000, 8787, 25912, 65535]) {
    assert.equal(advertisedCallbackPort(port), port, `${port} must be sent as it is`);
  }
  // Including the string form, which is what a header or a query would carry.
  assert.equal(advertisedCallbackPort('25912'), 25912, 'a numeric string is a port');

  // Then the route, so the two cannot drift apart.
  const fresh = openDatabase(':memory:');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  let localPort = 80;
  const server = createServer((req, res) => {
    Object.defineProperty(req.socket, 'localPort', { value: localPort, configurable: true });
    app(req, res);
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    for (const [on, expected] of [[80, '8787'], [443, '8787'], [1023, '8787'], [0, '8787'],
      [8787, '8787'], [25912, '25912']]) {
      localPort = on;
      const response = await fetch(`http://127.0.0.1:${server.address().port}/login?json=1`);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(new URL(body.url).searchParams.get('port'), expected,
        `a gateway on ${on} must ask DeepAI for ${expected}`);
      // The address shown to the visitor has to be the one DeepAI will build, or the copy of
      // it the instructions ask for would be wrong.
      assert.equal(body.callbackUrl, `http://127.0.0.1:${expected}/callback`,
        'and the address reported back has to match it');
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('a sign-in is bound to the browser that started it, and cannot be flooded', async () => {
  /*
   * The state proves the address was minted for this gateway, not that this browser asked
   * for it. Without a second verifier an attacker can start a sign-in for their own account,
   * hand the callback address to a victim, and land the victim in the attacker's account. The
   * callback therefore requires the cookie `/login` set, and a stranger's address must not
   * clear a pending verifier either - that would let anyone cancel the sign-in in progress.
   */
  const { createApp } = await import('../server.js');
  const db = openDatabase(':memory:');
  const app = createApp(db, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const started = await fetch(`${base}/login?json=1`);
    assert.equal(started.status, 200);
    const cookies = started.headers.getSetCookie();
    const binding = cookies.find((cookie) => cookie.startsWith('deepai_gateway_login='));
    assert.ok(binding, 'the attempt names the browser it belongs to');
    assert.match(binding, /HttpOnly/, 'the verifier is not readable by script');

    const state = new URL((await started.json()).url).searchParams.get('state');
    const stranger = await fetch(`${base}/callback?code=c&state=${state}`);
    assert.equal(stranger.status, 400, 'an address without its verifier is not redeemed');
    assert.equal(stranger.headers.get('set-cookie'), null,
      'a stranger cannot cancel the sign-in this browser is halfway through');

    // Ten starts a minute are plenty for one person; the eleventh is answered as a refusal
    // rather than becoming an eleventh pending attempt.
    for (let index = 1; index < 10; index += 1) {
      assert.equal((await fetch(`${base}/login?json=1`)).status, 200, `start ${index} is allowed`);
    }
    const flooded = await fetch(`${base}/login?json=1`);
    assert.equal(flooded.status, 429, 'the eleventh start in the window is refused');
    assert.equal((await flooded.json()).code, 'too_many_attempts');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('a loopback callback carries a local sign-in back to the origin that started it', async () => {
  /*
   * DeepAI only ever redirects to `127.0.0.1`, but a visitor may have opened the gateway on
   * `localhost` or a LAN address. The binding cookie is host-only, so it does not exist on
   * `127.0.0.1`, and the callback used to say the address was not one this gateway knew -
   * which was true of the cookie, not of the sign-in.
   *
   * The attempt now remembers its origin. A callback that arrives on loopback from another
   * origin is redirected there with code and state, where the cookie is waiting and the
   * normal redemption finishes. A state this gateway never issued is still refused.
   */
  const { createCallbackLogin } = await import('../src/deepai/callback-login.js');
  const express = (await import('express')).default;
  const db = openDatabase(':memory:');
  const login = createCallbackLogin(db, { log: () => {} });
  const app = express();
  app.use(login.router);
  const exchange = globalThis.fetch;
  let exchangeCalls = 0;
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.includes('desktop_auth/exchange')) {
      exchangeCalls += 1;
      return new Response(JSON.stringify({ api_key: 'local-key', username: 'local-user', is_pro: false }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (target.includes('/deepai_code/theos')) {
      return new Response(JSON.stringify({ enabled: true, balance: '5.00000', granted: '5.00000' }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return exchange(url, init);
  };
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const original = '192.168.1.190:8787';
  try {
    /*
     * A request with an explicit Host, which is what a LAN browser sends. Node's fetch will
     * not let the Host header be set, and that header is exactly what the gateway has to
     * remember.
     */
    const { request: makeRequest } = await import('node:http');
    const call = (url, headers = {}) => new Promise((resolve, reject) => {
      const target = new URL(url);
      const req = makeRequest({
        hostname: target.hostname, port: target.port, path: target.pathname + target.search,
        headers,
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      req.on('error', reject);
      req.end();
    });

    const started = await call(`${base}/login?json=1`, { host: original });
    assert.equal(started.status, 200);
    const binding = (started.headers['set-cookie'] ?? [])
      .find((cookie) => cookie.startsWith('deepai_gateway_login='));
    assert.ok(binding, 'the LAN attempt names its browser');
    const state = new URL(JSON.parse(started.body).url).searchParams.get('state');

    const bounced = await call(`${base}/callback?code=local-code&state=${state}`);
    assert.equal(bounced.status, 302, 'the loopback callback redirects instead of refusing');
    assert.equal(bounced.headers.location,
      `http://${original}/auth-callback?code=local-code&state=${state}`,
      'to the origin that started the sign-in, with the code and state intact');
    assert.equal(exchangeCalls, 0, 'and nothing is exchanged on the host that has no cookie');

    const stranger = await call(`${base}/auth-callback?code=local-code&state=${state}`, { host: original });
    assert.equal(stranger.status, 400, 'the origin still refuses a callback without its verifier');

    const accepted = await call(`${base}/callback?code=local-code&state=${state}`,
      { host: original, cookie: binding });
    assert.equal(accepted.status, 302, 'the browser that owns the verifier signs in');
    assert.equal(accepted.headers.location, '/', 'and lands on the dashboard');
    assert.equal(exchangeCalls, 1, 'exactly one code is exchanged for the key');

    const forged = await call(`${base}/callback?code=forged&state=${'f'.repeat(64)}`);
    assert.equal(forged.status, 400, 'a state this gateway never issued is refused');
  } finally {
    globalThis.fetch = exchange;
    /*
     * The allowance read is started after the response and not awaited; give it time to land
     * before the process closes the handle, as the other sign-in tests do.
     */
    await new Promise((resolve) => setTimeout(resolve, 300));
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('a pasted callback address yields its code and state, or says what is missing', async () => {
  /*
   * This is the input a visitor produces when the redirect could not open: whatever their
   * address bar holds, copied by hand. The reasons are shown as instructions, so each one
   * names the part that is wrong rather than saying "invalid".
   */
  const { parseCallbackInput } = await import('../src/deepai/callback-login.js');

  const state = 'a'.repeat(64);
  assert.deepEqual(
    parseCallbackInput(`http://127.0.0.1:25912/callback?code=abc&state=${state}`),
    { ok: true, code: 'abc', state },
  );
  // A quoted link, as a chat client or terminal hands it back.
  assert.deepEqual(
    parseCallbackInput(`  <"http://127.0.0.1:1/callback?code=c&state=${state}">  `),
    { ok: true, code: 'c', state },
  );
  // A bare query fragment, with no host at all.
  assert.deepEqual(
    parseCallbackInput(`?code=c&state=${state}`),
    { ok: true, code: 'c', state },
  );
  // A different host is fine: only the two parameters are read.
  assert.deepEqual(
    parseCallbackInput(`https://gw.example.test:25912/auth-callback?code=c&state=${state}&extra=1#frag`),
    { ok: true, code: 'c', state },
  );

  // A bare code is refused: without the state nothing proves which attempt it belongs to.
  assert.deepEqual(parseCallbackInput('abc123'), { ok: false, reason: 'not-an-address' });
  assert.deepEqual(parseCallbackInput(''), { ok: false, reason: 'not-an-address' });
  assert.deepEqual(parseCallbackInput(undefined), { ok: false, reason: 'not-an-address' });
  assert.deepEqual(parseCallbackInput(42), { ok: false, reason: 'not-an-address' });
  // A cut-off paste says which half is missing.
  assert.deepEqual(parseCallbackInput('http://127.0.0.1:1/callback?code=c'),
    { ok: false, reason: 'no-state' });
  assert.deepEqual(parseCallbackInput(`http://127.0.0.1:1/callback?state=${state}`),
    { ok: false, reason: 'no-code' });
  assert.deepEqual(parseCallbackInput(`http://127.0.0.1:1/callback?code=&state=${state}`),
    { ok: false, reason: 'no-code' });
  // And an implausible length is rejected rather than parsed.
  assert.deepEqual(parseCallbackInput(`?code=${'x'.repeat(9000)}&state=${state}`),
    { ok: false, reason: 'too-long' });
});

await checkAsync('the sign-in routes are always served, because they are the only way in', async () => {
  /*
   * They used to sit behind `CALLBACK_LOGIN`, from when the loopback redirect was the whole
   * flow and only worked through a tunnel. The address is now pasted back, which works from
   * anywhere - so there is nothing to opt into, and a deployment that had opted out would
   * have no door at all.
   */
  const { openDatabase } = await import('../src/db.js');
  const { createApp } = await import('../server.js');
  const { config } = await import('../server.js');

  assert.ok(!('callbackLogin' in config({})), 'there is no setting for it any more');

  const fresh = openDatabase(':memory:');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const started = await fetch(`${base}/login?json=1`);
    assert.equal(started.status, 200, 'the sign-in address is served');
    const payload = await started.json();
    assert.match(payload.url, /^https:\/\/api\.deepai\.org\/deepai_code\/desktop_auth\//,
      'and it points at DeepAI');
    assert.equal(payload.path, '/callback', 'naming the path it comes back to');

    // The completion endpoint is served, and refuses an address it cannot read.
    const refused = await fetch(`${base}/api/login/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'nonsense' }),
    });
    assert.equal(refused.status, 400, 'a malformed address is refused rather than 404');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});


await checkAsync('a sign-in reports DeepAI\'s own refusal, and invents nothing when there is none', async () => {
  /*
   * What DeepAI says, measured on a real password account, byte for byte:
   *
   *   403 {"error": {"message": "DeepAI Code is available to accounts signed in with Google or
   *        Apple.", "type": "social_login_required", "code": "social_login_required"}}
   *
   * That is a fact about the account, not about the key, and it is the one thing worth saying
   * at the moment of signing in. Everything else - a retired lane, a 5xx, a timeout, a dead
   * network - is the gateway not knowing, and an earlier build turned every one of those into
   * "DeepAI Code does not accept this account's key", which sent the reader to sign in again
   * to no effect.
   *
   * The catalog is deliberately not part of this: `/models` answers 200 for the same account
   * that cannot send a completion.
   */
  const { createCallbackLogin } = await import('../src/deepai/callback-login.js');
  const { openDatabase } = await import('../src/db.js');
  const { readAccount } = await import('../src/store.js');
  const express = (await import('express')).default;
  const realFetch = globalThis.fetch;
  let theos = 200;
  let exchangeCalls = 0;
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.includes('desktop_auth/exchange')) {
      exchangeCalls += 1;
      // A distinct account per attempt, so "nothing was stored" is a statement about this one.
      return new Response(JSON.stringify({ api_key: 'a-key', username: `user${exchangeCalls}`, is_pro: false }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (target.includes('/deepai_code/theos')) {
      if (theos === 'network') throw new TypeError('fetch failed');
      const body = theos === 403
        ? { error: { message: 'DeepAI Code is available to accounts signed in with Google or Apple.', type: 'social_login_required', code: 'social_login_required' } }
        : { enabled: true, balance: '5.00000', granted: '5.00000' };
      return new Response(JSON.stringify(body), { status: theos, headers: { 'content-type': 'application/json' } });
    }
    return realFetch(url, init);
  };
  try {
    const db = openDatabase(':memory:');
    const login = createCallbackLogin(db, { log: () => {} });
    const app = express();
    app.use(express.json());
    app.use(login.router);
    app.post('/api/login/complete', login.complete);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const signIn = async () => {
        const start = await (await fetch(`${base}/login?json=1`)).json();
        const state = new URL(start.url).searchParams.get('state');
        const response = await fetch(`${base}/api/login/complete`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: `http://127.0.0.1:8080/callback?code=c&state=${state}` }),
        });
        return {
          status: response.status,
          body: await response.json(),
          cookie: response.headers.get('set-cookie') ?? '',
        };
      };

      const accepted = await signIn();
      assert.equal(accepted.status, 200);
      assert.equal(accepted.body.codeAccess, undefined, 'an ordinary sign-in says nothing extra');

      /*
       * And an account DeepAI will not serve is not signed in at all. No session, no row: a
       * dashboard showing somebody signed in while every request of theirs is refused is a
       * worse answer than a plain refusal, because nothing they do there can work.
       */
      theos = 403;
      const social = await signIn();
      assert.equal(social.status, 403, 'a refused account is refused, not warned about');
      assert.equal(social.body.ok, false);
      assert.equal(social.body.code, 'social-login-required');
      assert.equal(social.cookie, '', 'no session cookie is handed to an account DeepAI refuses');
      assert.notEqual(readAccount(db, 'user1'), undefined, 'an accepted account is stored');
      assert.equal(readAccount(db, 'user2'), undefined, 'a refused one is not');

      for (const [name, status] of [['a retired lane', 426], ['a server error', 502], ['a dead network', 'network']]) {
        theos = status;
        const unknown = await signIn();
        assert.equal(unknown.body.ok, true, `${name} still signs in`);
        assert.equal(unknown.body.codeAccess, undefined,
          `${name} is not a refusal, so no verdict is invented about the account`);
      }
      assert.equal(exchangeCalls, 5, 'one exchange per attempt, never a second one for the same code');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

await checkAsync('the exchange reproduces the app, including the one retry that is safe', async () => {
  /*
   * The code is one-shot, so an exchange that fails *before it is sent* must be tried again -
   * otherwise a dropped connection costs the visitor a whole sign-in. An exchange that may
   * already have been received must not be repeated: DeepAI would refuse the second one and
   * the key the first one minted would be lost, which is worse than an honest failure.
   */
  const { createCallbackLogin } = await import('../src/deepai/callback-login.js');
  const { openDatabase } = await import('../src/db.js');
  const { readAccount } = await import('../src/store.js');
  const express = (await import('express')).default;
  const realFetch = globalThis.fetch;

  const connectFailure = () => {
    const error = new TypeError('fetch failed');
    error.cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' });
    return error;
  };

  let behaviour = 'refused-then-ok';
  let attempts = 0;
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.includes('desktop_auth/exchange')) {
      attempts += 1;
      if (behaviour === 'refused-then-ok') {
        if (attempts === 1) throw connectFailure();
        return new Response(JSON.stringify({ api_key: 'k', username: 'u', is_pro: false }),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (behaviour === 'newline') {
        return new Response(JSON.stringify({ api_key: 'k\r\ninjected', username: 'u' }),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (behaviour === 'used') return new Response('{}', { status: 401 });
      throw new TypeError('fetch failed');
    }
    if (target.includes('deepai_code/models')) {
      return new Response(JSON.stringify({ models: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return realFetch(url, init);
  };

  try {
    const db = openDatabase(':memory:');
    const login = createCallbackLogin(db, { log: () => {} });
    const app = express();
    app.use(express.json());
    app.use(login.router);
    app.post('/api/login/complete', login.complete);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const signIn = async () => {
      const start = await (await fetch(`${base}/login?json=1`)).json();
      const state = new URL(start.url).searchParams.get('state');
      const response = await fetch(`${base}/api/login/complete`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: `http://127.0.0.1:8080/callback?code=c&state=${state}` }),
      });
      return { status: response.status, body: await response.json() };
    };
    try {
      // 1. A connection that never opened is tried once more, and the sign-in completes.
      const first = await signIn();
      assert.equal(attempts, 2, 'one retry, and only for a failure that never reached DeepAI');
      assert.equal(first.body.ok, true, 'and the visitor is signed in rather than sent back to start');

      // 2. A key with a newline in it is not a key, and is not stored.
      attempts = 0;
      behaviour = 'newline';
      const newline = await signIn();
      assert.equal(newline.body.ok, false, 'a mangled key is refused');
      assert.equal(newline.body.code, 'exchange_failed');

      // 3. A code DeepAI says was already used is not retried: only pre-send failures are.
      attempts = 0;
      behaviour = 'used';
      const used = await signIn();
      assert.equal(attempts, 1, 'a refusal is an answer, not a connection that failed');
      assert.equal(used.body.ok, false);

      // 4. A failure inside the request is not retried either: the key may have been minted.
      attempts = 0;
      behaviour = 'mid-flight';
      const midFlight = await signIn();
      assert.equal(attempts, 1, 'one attempt, because a second one would lose the key the first minted');
      assert.equal(midFlight.body.ok, false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

await checkAsync('a password account is refused by name, and the reason stays on the record', async () => {
  /*
   * Reproduced against the live service with a real password account: the exchange succeeds,
   * the key it returns is the account's own website key, `/models` answers 200 with all 27
   * models - and `/theos` and `/chat/completions` both answer
   *
   *   403 social_login_required
   *   "DeepAI Code is available to accounts signed in with Google or Apple."
   *
   * So this account cannot use DeepAI Code at all, and no client can change that. What the
   * gateway owes the reader is DeepAI's own sentence, kept on the account so it survives a
   * reload, instead of a dash that looks like a slow network or a verdict about the key.
   */
  const { checkKey } = await import('../src/deepai/account.js');
  const { openDatabase } = await import('../src/db.js');
  const { createApp } = await import('../server.js');
  const { saveAccount, createSession, readAccount } = await import('../src/store.js');
  const realFetch = globalThis.fetch;
  const json = (body, status = 200) => new Response(JSON.stringify(body),
    { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (!target.startsWith('https://api.deepai.org')) return realFetch(url, init);
    if (target.includes('/deepai_code/theos')) {
      return json({ error: { message: 'DeepAI Code is available to accounts signed in with Google or Apple.', type: 'social_login_required', code: 'social_login_required' } }, 403);
    }
    if (target.includes('/deepai_code/models')) return json({ models: [{ id: 'glm-5.3-flash' }] });
    if (target.includes('/get_usage_summary')) return json({ is_authenticated: true, is_pro: false, plan: 'free' });
    throw new Error(`unexpected upstream: ${target}`);
  };
  try {
    // 1. The key checker reports DeepAI's reason, not "the key was rejected".
    const check = await checkKey('password-account-key', AbortSignal.timeout(5000));
    assert.equal(check.ok, false, 'this account cannot use DeepAI Code');
    assert.equal(check.reason, 'social-login-required', "with DeepAI's own code for why");

    // 2. The dashboard keeps it on the account and answers with it.
    const db = openDatabase(':memory:');
    saveAccount(db, { apiKey: 'password-account-key', username: 'email@example.com', isPro: false });
    const session = createSession(db, 'email@example.com');
    const app = createApp(db, { log: () => {}, logRequests: false });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const cookie = `deepai_gateway_session=${session.token}`;
    try {
      const refresh = await fetch(`${base}/api/account/refresh`, { method: 'POST', headers: { cookie } });
      const result = await refresh.json();
      assert.equal(result.ok, false, 'a refused account is a failed refresh');
      assert.equal(result.code, 'social-login-required', 'with a code the card translates');

      assert.equal(readAccount(db, 'email@example.com').issue, 'social-login-required',
        'the reason stays on the record, so a reload can still explain it');
      const account = await (await fetch(`${base}/api/account`, { headers: { cookie } })).json();
      assert.equal(account.issue, 'social-login-required');
      assert.equal(account.allowance, null);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

await checkAsync('concurrent allowance reads share one upstream call', async () => {
  /*
   * The dashboard can ask for the same account twice at once - its first load and a manual
   * refresh, or two tabs. Two independent reads used to race: the slower refusal could
   * overwrite the balance the faster success had just stored, which is how a signed-in
   * dashboard could lose its balance. The callers must share one read, not just serialize.
   */
  const { openDatabase } = await import('../src/db.js');
  const { readAccount, saveAccount } = await import('../src/store.js');
  const { refreshAllowance } = await import('../src/api/admin.js');
  const db = openDatabase(':memory:');
  saveAccount(db, { apiKey: 'race-key', username: 'race-user', isPro: false });

  const realFetch = globalThis.fetch;
  let reads = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const json = (body) => new Response(JSON.stringify(body), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('/deepai_code/theos')) {
      reads += 1;
      await gate;
      return json({ enabled: true, balance: '4.00000', granted: '10.00000' });
    }
    if (target.includes('/get_usage_summary')) return json({ is_authenticated: true, is_pro: false });
    throw new Error(`unexpected upstream: ${target}`);
  };
  try {
    const first = refreshAllowance(db, { log: () => {} }, 'race-user');
    const second = refreshAllowance(db, { log: () => {} }, 'race-user');
    assert.equal(first, second, 'the second caller joins the read already in flight');
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(reads, 1, 'DeepAI is asked once, not once per caller');
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(readAccount(db, 'race-user').allowance.balance, '4.00000',
      'the shared success leaves the balance on the account');
  } finally {
    globalThis.fetch = realFetch;
    db.close();
  }
});

await checkAsync('the lane check-in mark is kept and sent back while it is fresh', async () => {
  /*
   * Read out of the app: `/deepai_code/theos` is a check-in, and its answer carries
   * `check_in: { nonce, seconds }`. The app keeps that mark and sends it as
   * `X-DeepAI-Code-Check-In` until half its life has passed, and every request carries a
   * `X-DeepAI-Code-Beacon` describing the client.
   *
   * A gateway that never checked in was a build the server had no reason to treat as a client,
   * and that is exactly the shape of the refusal a fresh account's key ran into.
   */
  const { noteCheckIn, checkInHeaders, beaconHeaders, hasCheckIn, resetCheckIn, noteRelay } =
    await import('../src/deepai/checkin.js');
  const { codeHeaders } = await import('../src/deepai/wire.js');

  resetCheckIn();
  assert.deepEqual(checkInHeaders(), {}, 'nothing is sent before the lane has issued a mark');
  assert.equal(noteCheckIn({ check_in: { nonce: 'not-a-nonce', seconds: 600 } }), false,
    'a malformed mark is ignored rather than stored');

  const now = 1_000_000;
  assert.equal(noteCheckIn({ check_in: { nonce: 'b'.repeat(32), seconds: 600 } }, now), true);
  assert.equal(hasCheckIn(), true);
  assert.deepEqual(checkInHeaders(now + 1_000), { 'X-DeepAI-Code-Check-In': 'b'.repeat(32) },
    'a fresh mark is sent back');
  assert.deepEqual(checkInHeaders(now + 600_001), {},
    'an expired one is not, because it describes a client that stopped talking');

  assert.match(beaconHeaders(now)['X-DeepAI-Code-Beacon'], /^v=[^;]+;up=\d+;pi=0;focus=0$/,
    'the beacon describes this client the way the app describes itself');
  noteRelay(now);
  assert.match(beaconHeaders(now + 60_000)['X-DeepAI-Code-Beacon'], /pi=1/,
    'and says a completion went through recently');
  assert.match(beaconHeaders(now + 700_000)['X-DeepAI-Code-Beacon'], /pi=0/,
    'but not once the gateway has been idle');

  // On the real clock, because `codeHeaders` reads it: a mark noted at a fake past time is
  // already expired, which is the behaviour the check above just asserted.
  noteCheckIn({ check_in: { nonce: 'c'.repeat(32), seconds: 600 } });
  const headers = codeHeaders();
  assert.equal(headers['X-DeepAI-Code-Check-In'], 'c'.repeat(32),
    'every lane request carries the mark, not just the one that read it');
  assert.ok(typeof headers['X-DeepAI-Code-Beacon'] === 'string', 'alongside the beacon');
  resetCheckIn();
  assert.deepEqual(checkInHeaders(), {}, 'and a reset process starts unchecked');
});

await checkAsync('a sign-in whose key did not land is not reported as a sign-in', async () => {
  /*
   * This is the shape of a bug that took a day to see: the account card showed a session, the
   * key count was zero, and every balance read refused "this account's key". The exchange had
   * worked, `completeLogin` ran, the cookie was handed out - and the stored row still held an
   * older key, because the database was not the one the process could write to.
   *
   * The fix is a read-back after the write: `ok` is only answered when the row holds the key
   * the exchange just returned. A session cookie still goes out, because the read that follows
   * is what has to learn the truth, but the caller is told plainly.
   */
  const { createCallbackLogin } = await import('../src/deepai/callback-login.js');
  const { openDatabase } = await import('../src/db.js');
  const { readAccount, saveAccount } = await import('../src/store.js');
  const express = (await import('express')).default;

  // A DeepAI whose exchange answers, so the refusal can only come from the write.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.includes('desktop_auth/exchange')) {
      return new Response(JSON.stringify({ api_key: 'fresh-key-from-deepai', username: 'someone', is_pro: false }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    // The lane read that follows the exchange: this test is about the write, so the key is
    // accepted. Without this the case would reach the real DeepAI with a made-up key.
    if (target.includes('deepai_code/models')) {
      return new Response(JSON.stringify({ models: [] }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    // Anything else here is a request to this test's own server, which the real fetch serves.
    return realFetch(url, init);
  };

  try {
    const db = openDatabase(':memory:');
    const login = createCallbackLogin(db, { log: () => {} });
    const app = express();
    app.use(express.json());
    app.use(login.router);
    app.post('/api/login/complete', login.complete);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
      const start = await (await fetch(`${base}/login?json=1`)).json();
      const state = new URL(start.url).searchParams.get('state');
      const complete = (body) => fetch(`${base}/api/login/complete`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });

      // 1. The write lands: the fresh key is stored and the answer says so.
      const good = await complete({ url: `http://127.0.0.1:8080/callback?code=c1&state=${state}` });
      assert.equal(good.status, 200);
      assert.equal((await good.json()).ok, true, 'a stored key is a completed sign-in');
      assert.equal(readAccount(db, 'someone')?.apiKey, 'fresh-key-from-deepai',
        'and the row holds the key the exchange returned');

      // 2. The row cannot take the new key: the sign-in must not claim success.
      const start2 = await (await fetch(`${base}/login?json=1`)).json();
      const state2 = new URL(start2.url).searchParams.get('state');
      const frozen = readAccount(db, 'someone');
      // A name that resolves to a row which cannot be updated: the account is renamed out
      // from under the write, so `saveAccount` inserts one row and the read-back finds the
      // old key still in place under the username the exchange reported.
      db.prepare('UPDATE accounts SET api_key = ? WHERE username = ?').run('older-key', frozen.username);
      db.exec("CREATE TRIGGER refuse_update BEFORE UPDATE ON accounts BEGIN SELECT RAISE(IGNORE); END");
      try {
        const broken = await complete({ url: `http://127.0.0.1:8080/callback?code=c2&state=${state2}` });
        assert.equal(broken.status, 500, 'a key that did not land is a failed sign-in');
        const body = await broken.json();
        assert.equal(body.ok, false);
        assert.equal(body.code, 'account_not_saved', 'with a code the client can act on');
        assert.equal(readAccount(db, 'someone')?.apiKey, 'older-key', 'and nothing was silently stored');
      } finally {
        db.exec('DROP TRIGGER refuse_update');
      }
      // A key stored afterwards is a sign-in again - the guard is about the write, not a latch.
      saveAccount(db, { apiKey: 'fresh-again', username: 'someone', isPro: false });
      const start3 = await (await fetch(`${base}/login?json=1`)).json();
      const state3 = new URL(start3.url).searchParams.get('state');
      const healed = await complete({ url: `http://127.0.0.1:8080/callback?code=c3&state=${state3}` });
      assert.equal((await healed.json()).ok, true, 'a writable database signs in again');
      // The sign-in path no longer starts its own allowance read; the dashboard asks for one
      // when it loads. Nothing asynchronous is left holding this in-memory database open.
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

await checkAsync('no name from the database can reach the page', async () => {
  /*
   * The display name used to be shown twice - in the top bar and on the account card - and
   * it came from the email in the pasted account JSON. That was a stored injection sink
   * when the escaping was wrong, and a claim about ownership when it was not: nothing
   * confirms an address a visitor typed.
   *
   * The field is gone now, at both ends. The server does not read it out of the paste and
   * does not return it; the card has no place to put it. This checks both halves, because
   * either one alone would leave the other free to bring it back.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const vm = await import('node:vm');
  const root = new URL('..', import.meta.url).pathname;
  const app = readFileSync(join(root, 'public', 'app.js'), 'utf8');

  const markup = '<img src=x onerror=alert(1)>';
  const nodes = new Map();
  const node = () => {
    const n = {
      innerHTML: '', textContent: '', hidden: false, disabled: false, className: '',
      dataset: {}, style: {}, value: '', children: [],
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener() {}, appendChild(c) { n.children.push(c); },
      append(...c) { n.children.push(...c); }, remove() {},
      setAttribute(k, v) { n[k] = v; }, getAttribute: (k) => n[k] ?? null,
      closest: () => null, focus() {}, select() {}, insertAdjacentHTML() {}, scrollIntoView() {},
    };
    n.replaceChildren = (...c) => { n.children = Array.from(c); };
    n.querySelector = () => n.children[0] ?? null;
    n.querySelectorAll = () => [];
    return n;
  };
  for (const id of ['view', 'toasts', 'modal', 'modal-title', 'modal-body', 'modal-close',
    'account-badge', 'account-badge-text', 'nav', 'theme-toggle', 'auth-button',
    'locale-button', 'locale-menu', 'locale-flag', 'currency-button', 'currency-menu', 'currency-sign']) nodes.set(id, node());

  // A payload with every name-shaped field populated with markup, in case one is read.
  const account = {
    ok: true, signedIn: true, username: 'key-abc', displayName: markup, name: markup, email: markup,
    allowance: { balance: '4.5', granted: '5.0' }, balanceLow: false,
    keyQuota: { used: 0, max: 5, remaining: 5, atLimit: false },
    isPro: true,
  };
  const sandbox = {
    document: {
      getElementById: (id) => nodes.get(id) ?? null,
      createElement: () => node(), querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, documentElement: { lang: '', dataset: {} },
      visibilityState: 'visible', body: node(),
    },
    window: { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), location: { assign() {} } },
    location: { search: '', pathname: '/', hash: '' },
    history: { replaceState() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { language: 'en-GB', languages: ['en-GB'] },
    fetch: async (url) => {
      if (String(url).includes('/locales/')) return localeResponse();
      const payload = String(url).includes('/dashboard')
        ? { account, keys: [], events: [], recent: [], refreshIssue: null }
        : { ok: true, models: [] };
      return new Response(JSON.stringify(payload),
        { status: 200, headers: { 'content-type': 'application/json' } });
    },
    setInterval: () => 0, setTimeout: () => 0, clearInterval() {},
    console, Intl, URLSearchParams, Response, Error, JSON, Math, Number, String, Array,
    Object, Boolean, Date, RegExp, Promise, isNaN, parseInt, parseFloat,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  new vm.Script(app, { filename: 'app.js' }).runInContext(sandbox);
  await new Promise((resolve) => setTimeout(resolve, 60));

  // The card renders no name, even when the payload offers three of them.
  const card = vm.runInContext('accountCard()', sandbox);
  assert.ok(!card.includes('<img src=x'), 'nothing from the payload becomes a tag');
  assert.ok(!card.includes('&lt;img'), 'and nothing is echoed as escaped text either');
  assert.ok(!card.includes(markup), 'the name is not shown at all');
  assert.ok(card.includes('Pro'), 'though the Pro marker still is');
  assert.ok(!/Logged in as/i.test(card), 'the line that carried the name is gone');

  // The top bar shows the balance and nothing beside it.
  vm.runInContext('renderAccountBadge()', sandbox);
  const badge = nodes.get('account-badge-text').textContent;
  assert.ok(badge.includes('4.5'), 'the badge shows the balance');
  assert.ok(!badge.includes('<') && !badge.includes('key-abc'),
    'and neither markup nor the owner fingerprint');

  // The server does not read the email out of the paste, so it cannot return it either.
  const { openDatabase } = await import('../src/db.js');
  const { getSetting } = await import('../src/store.js');
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const application = createApp(fresh, { log: () => {}, logRequests: false });
  const server = application.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('api.deepai.org')) {
      return new Response('{"is_authenticated":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ enabled: true, balance: '1.0', granted: '1.0' }),
      { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    /*
     * An account made the way the callback route makes one - the key and an owner, nothing
     * else - and then read back through the dashboard's own endpoint.
     */
    const { saveAccount: save, createSession: session } = await import('../src/store.js');
    save(fresh, { apiKey: deepaiKey(6), username: `key-${'a'.repeat(16)}`, isPro: false });
    const made = session(fresh, `key-${'a'.repeat(16)}`);
    const cookie = `${SESSION_COOKIE}=${made.token}`;
    const payload = await realFetch(`${base}/api/account`, { headers: { cookie } }).then((r) => r.json());
    for (const field of ['displayName', 'email', 'name']) {
      assert.equal(payload[field], undefined, `the account payload must not carry ${field}`);
    }
    assert.ok(!JSON.stringify(payload).includes('person@example.test'),
      'the pasted address appears nowhere in what the dashboard is told');

    // And nothing name-shaped was written to the database either.
    const owners = fresh.prepare('SELECT username FROM accounts').all();
    assert.equal(owners.length, 1);
    assert.equal(getSetting(fresh, owners[0].username, 'display_name', undefined), undefined,
      'no display_name setting is written');
  } finally {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('a stream that never ends an event is cut off, not buffered forever', async () => {
  /*
   * The reader accumulates until it sees a blank line. A stream that never sends one grew
   * the buffer without limit - measured at roughly twice the bytes received, because each
   * append re-allocates. No real event is 8 MB, so hitting the ceiling means the upstream
   * is broken or hostile, and failing the request beats exhausting the process.
   */
  const { readEvents } = await import('../src/deepai/wire.js');

  const chunk = `data: {"pad":"${'y'.repeat(64 * 1024)}"`;   // no event terminator
  let sent = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (sent >= 400) { controller.close(); return; }        // ~25 MB
      sent += 1;
      controller.enqueue(new TextEncoder().encode(chunk));
    },
  });

  await assert.rejects(
    async () => { for await (const _ of readEvents(new Response(stream))) { /* none expected */ } },
    (error) => /without ending an event/.test(error.message),
    'the reader must refuse an event that never ends rather than grow without bound',
  );

  // A normal stream is unaffected.
  const normal = new Response(`data: ${JSON.stringify({ ok: 1 })}\n\ndata: [DONE]\n\n`, { status: 200 });
  const seen = [];
  for await (const event of readEvents(normal)) seen.push(event);
  assert.deepEqual(seen, [{ ok: 1 }]);
});

await checkAsync('the key cap is configuration, with a bounded and defaulted value', async () => {
  /*
   * Reported from a deployment that had set `MAX_KEYS=10` and was shown "1 of 5" on the
   * panel, and stopped at five: the limit used to be a constant in `src/keys.js`, so the
   * environment variable read by nothing was silently ignored.
   *
   * The cap is now read by `config()`, which is the one place the environment is read, and is
   * passed to the router through the runtime. A value that cannot be read falls back to the
   * default rather than to no limit at all: a typo in the environment must not turn a capped
   * gateway into an uncapped one.
   */
  const { parseMaxKeys, keyQuota, hashKey, generateKey, DEFAULT_MAX_KEYS, MAX_KEYS_LIMIT } = await import('../src/keys.js');
  const { saveAccount } = await import('../src/store.js');

  /**
   * Add one key for an account, the way creating one does.
   *
   * Written here rather than imported because `src/api/admin.js` owns the insert - and the
   * column types are load-bearing: `created_at` is an INTEGER timestamp, not a date string,
   * which is what a first attempt got wrong.
   */
  const insertKey = (db, ownerUsername) => {
    const { plaintext, hash, prefix } = generateKey();
    db.prepare(`INSERT INTO api_keys (
        id, name, prefix, key_hash, created_at, expires_at, limit_tokens, limit_requests,
        limit_window, allowed_models, owner_username, owner_key_hash, models_restricted
      ) VALUES (?, '', ?, ?, ?, NULL, NULL, NULL, 'unlimited', '[]', ?, ?, 0)`)
      .run(`key_${ownerUsername}_${Math.floor(Math.random() * 1e9)}`, prefix, hash,
        Date.now(), ownerUsername, '');
  };
  void hashKey;
  const { config } = await import('../server.js');

  assert.equal(parseMaxKeys('10'), 10, 'a number is honoured');
  assert.equal(parseMaxKeys('1'), 1, 'down to one');
  for (const bad of [undefined, '', 'abc', '0', '-3', '3.5', NaN, null, 'ten']) {
    assert.equal(parseMaxKeys(bad), DEFAULT_MAX_KEYS,
      `${String(bad)} is not a cap, so the default stands`);
  }
  assert.equal(parseMaxKeys('99999'), MAX_KEYS_LIMIT,
    'and an enormous value is bounded rather than taken literally');

  // `config()` is where the environment becomes a value the rest of the app can use.
  assert.equal(config({}).maxKeys, 5, 'the default when nothing is set');
  assert.equal(config({ MAX_KEYS: '10' }).maxKeys, 10, 'and what the operator asked for');
  assert.equal(config({ MAX_KEYS: 'abc' }).maxKeys, 5, 'despite the junk in it');

  // And the quota a caller sees carries the number the deployment chose.
  const { openDatabase } = await import('../src/db.js');
  const fresh = openDatabase(':memory:');
  //The account must exist before a key can be held by it.
  saveAccount(fresh, { apiKey: 'alice-deepai-key', username: 'alice', isPro: false });
  assert.equal(keyQuota(fresh, 'alice', 10).max, 10);
  assert.equal(keyQuota(fresh, 'alice').max, DEFAULT_MAX_KEYS,
    'with the default when none is given');
  insertKey(fresh, 'alice');
  const quota = keyQuota(fresh, 'alice', 1);
  assert.equal(quota.used, 1);
  assert.equal(quota.remaining, 0);
  assert.equal(quota.atLimit, true, 'one key is the whole allowance at a cap of one');
  // A count over the cap (an account that already had more) reads as full, never negative.
  const over = keyQuota(fresh, 'alice', 1);
  assert.ok(over.remaining >= 0, `remaining must not go negative, saw ${over.remaining}`);
});

await checkAsync('a deployment can raise the key limit', async () => {
  /*
   * End to end, because it was reported that the panel ignored `MAX_KEYS=10` and stopped at
   * five. An app built with a raised cap says so on the account payload and still refuses at
   * the cap it was given.
   */
  const { createApp } = await import('../server.js');
  const { createSession } = await import('../src/store.js');
  const { generateKey } = await import('../src/keys.js');
  const insertKey = (db, ownerUsername) => {
    const { hash, prefix } = generateKey();
    db.prepare(`INSERT INTO api_keys (
        id, name, prefix, key_hash, created_at, expires_at, limit_tokens, limit_requests,
        limit_window, allowed_models, owner_username, owner_key_hash, models_restricted
      ) VALUES (?, '', ?, ?, ?, NULL, NULL, NULL, 'unlimited', '[]', ?, ?, 0)`)
      .run(`key_${ownerUsername}_${Math.floor(Math.random() * 1e9)}`, prefix, hash,
        Date.now(), ownerUsername, '');
  };
  const fresh = openDatabase(':memory:');
  // The account must exist before a session can be minted for it.
  const { cookie } = sessionFor(fresh, 'owner');
  const app = createApp(fresh, { log: () => {}, logRequests: false, maxKeys: 7 });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const account = await fetch(`${base}/api/account`, { headers: { cookie } }).then((r) => r.json());
    assert.equal(account.keyQuota.max, 7, 'the dashboard reports the number the deployment set');

    // Five keys is what the old constant stopped at; seven must not.
    for (let i = 0; i < 7; i += 1) {
      insertKey(fresh, 'owner');
    }
    const after = await fetch(`${base}/api/account`, { headers: { cookie } }).then((r) => r.json());
    assert.equal(after.keyQuota.used, 7);
    assert.equal(after.keyQuota.atLimit, true, 'and seven is the limit there');

    const refused = await fetch(`${base}/api/keys`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'one too many' }),
    });
    assert.equal(refused.status, 409, 'an eighth is refused');
    const body = await refused.json();
    assert.equal(body.code, 'key_limit_reached');
    assert.match(body.error, /at most 7 API keys/, 'and the message names the number that was set');

    // Seven is also the number left when none is set: five.
    const plain = openDatabase(':memory:');
    const plainApp = createApp(plain, { log: () => {}, logRequests: false });
    const plainServer = plainApp.listen(0, '127.0.0.1');
    await new Promise((resolve) => plainServer.once('listening', resolve));
    try {
      const plainAccount = await fetch(`http://127.0.0.1:${plainServer.address().port}/api/account`, { headers: { cookie } }).then((r) => r.json());
      assert.equal(plainAccount.keyQuota.max, 5, 'with nothing set, it is five as it always was');
    } finally {
      await new Promise((resolve) => plainServer.close(resolve));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await checkAsync('a refused sign-in leaves a trail, and the database is owner-only', async () => {
  const { openDatabase } = await import('../src/db.js');
  const { recentAuthEvents } = await import('../src/store.js');
  const { createApp } = await import('../server.js');
  const fresh = openDatabase(':memory:');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{"err":"no"}', {
    status: 401, headers: { 'content-type': 'application/json' },
  });
  try {
    /*
     * A refused allowance is the sign-in failure that still exists: the callback route brings
     * its own key, and what can be refused afterwards is the balance read. It is recorded the
     * same way, under the fingerprint the key derives.
     */
    const signedIn = sessionFor(fresh, 'trail-user');
    const refused = await realFetch(`${base}/api/account/refresh`, {
      method: 'POST', headers: signedIn,
    });
    assert.equal(refused.status, 200, 'the route answers rather than throwing');
    assert.equal((await refused.json()).ok, false, 'with the refusal');

    // The trail is what an operator reads to see a key being tried repeatedly.
    const events = recentAuthEvents(fresh, 10);
    assert.equal(events.length, 1, 'a refusal must be recorded');
    assert.equal(events[0].event, 'denied');
    assert.equal(events[0].detail, 'rejected');
  } finally {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  }

  // The database holds every account's DeepAI key in a replayable form, so it is owner-only.
  const { mkdtempSync, rmSync, statSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'deepai-perm-'));
  try {
    const file = join(dir, 'nested', 'db.sqlite');
    const db = openDatabase(file);
    db.exec('CREATE TABLE IF NOT EXISTS probe (x)');
    db.prepare('INSERT INTO probe VALUES (1)').run();   // makes SQLite create the WAL
    assert.equal(statSync(file).mode & 0o777, 0o600, 'the database must be owner-only');
    assert.equal(statSync(join(dir, 'nested')).mode & 0o777, 0o700, 'and so must its directory');
    // The WAL holds the same rows, so it must not be more readable than the database.
    assert.equal(statSync(`${file}-wal`).mode & 0o777, 0o600, 'and the WAL it writes');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('nothing asks the visitor through a browser dialog', async () => {
  /*
   * `window.confirm` and `window.alert` block the page, cannot be styled, are drawn by
   * the browser instead of by this interface, and on some platforms can be suppressed
   * altogether - which would silently drop the guard on a destructive action. Every
   * confirmation is the app's own modal instead.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const vm = await import('node:vm');
  const root = new URL('..', import.meta.url).pathname;
  const source = readFileSync(join(root, 'public', 'app.js'), 'utf8');

  // No native dialog may be called anywhere in the client.
  for (const banned of ['window.confirm', 'window.alert', 'window.prompt']) {
    const calls = source.split('\n').filter((line) => line.includes(banned) && !line.trim().startsWith('*'));
    assert.deepEqual(calls, [], `${banned} must not be called: ${calls.join(' | ')}`);
  }
  // A bare `confirm(`/`alert(` is the same thing without the prefix.
  assert.ok(!/[^.\w]confirm\(/.test(source.replace(/confirmAction\(/g, '')), 'no bare confirm(');
  assert.ok(!/[^.\w]alert\(/.test(source), 'no bare alert(');

  /*
   * And the replacement must be a real dialog, not a stub: it has to render in the app's
   * modal, offer both answers, and style the destructive one as such. Rendered here so
   * the check is about behaviour rather than the presence of a function name.
   */
  const nodes = new Map();
  const node = () => ({
    innerHTML: '', textContent: '', hidden: true, disabled: false, className: '',
    dataset: {}, style: {}, value: '',
    children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, appendChild(child) { this.children.push(child); },
    // `append` is what the dialog uses; a stub without it would fail the render rather
    // than the behaviour being checked.
    append(...children) { this.children.push(...children); },
    remove() {}, // `openModal` swaps the body in, so the stub must keep what it is given.
    replaceChildren(...children) { this.children = Array.from(children); },
    querySelector: () => null, querySelectorAll: () => [],
    setAttribute() {}, getAttribute: () => null, closest: () => null,
    focus() {}, select() {}, insertAdjacentHTML() {}, scrollIntoView() {},
  });
  for (const id of ['view', 'toasts', 'modal', 'modal-title', 'modal-body', 'modal-close',
    'account-badge', 'account-badge-text', 'auth-button', 'nav', 'theme-toggle', 'auth-button', 'locale-button', 'locale-menu', 'locale-flag', 'currency-button', 'currency-menu', 'currency-sign']) nodes.set(id, node());
  const sandbox = {
    document: {
      getElementById: (id) => nodes.get(id) ?? null,
      createElement: () => node(), querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, documentElement: node(), visibilityState: 'visible', body: node(),
    },
    window: { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), location: { assign() {} } },
    location: { search: '', pathname: '/', hash: '' },
    history: { replaceState() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { language: 'en-GB', languages: ['en-GB'] },
    fetch: async (url) => {
      if (String(url).includes('/locales/')) return localeResponse();
      return new Response('{"ok":true,"signedIn":false,"models":[]}', {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    },
    setInterval: () => 0, setTimeout: () => 0, clearInterval() {},
    console, Intl, URLSearchParams, Response, Error, JSON, Math, Number, String, Array,
    Object, Boolean, Date, RegExp, Promise, isNaN, parseInt, parseFloat,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  new vm.Script(source, { filename: 'app.js' }).runInContext(sandbox);
  // The strings arrive asynchronously; without this the dialog would render its keys.
  await new Promise((resolve) => setTimeout(resolve, 60));

  // Ask, without awaiting: the promise settles when a button is chosen.
  const answer = vm.runInContext(
    "confirmAction({ title: 'Revoke this key?', lines: ['It stops working.'], confirmLabel: 'Revoke key', danger: true })",
    sandbox,
  );
  assert.equal(nodes.get('modal').hidden, false, 'the app modal must open');
  assert.equal(nodes.get('modal-title').textContent, 'Revoke this key?');
  const body = nodes.get('modal-body');
  assert.ok(body.children.length > 0, 'the dialog must have content');

  /*
   * Walk down to the buttons rather than indexing a fixed depth: the dialog is built as
   * paragraphs, then a row holding the two answers. The stub nests them, and a test that
   * assumed one level would break on any layout change while proving nothing.
   */
  const flat = [];
  const walk = (list) => {
    for (const child of list) {
      if (child.textContent !== '') flat.push(child);
      walk(child.children ?? []);
    }
  };
  walk(body.children);
  const labels = flat.map((child) => child.textContent);
  assert.ok(labels.includes('Cancel'), `both answers must be present, saw ${JSON.stringify(labels)}`);
  assert.ok(labels.includes('Revoke key'), `both answers must be present, saw ${JSON.stringify(labels)}`);
  // The destructive answer is styled as one, so it does not read like the safe default.
  const destructive = flat.find((child) => child.textContent === 'Revoke key');
  assert.equal(destructive.className, 'btn btn--danger', 'the destructive answer is styled as such');

  // Both answers must settle the promise; a dialog that cannot be dismissed is a trap.
  assert.equal(typeof answer.then, 'function', 'the caller gets an answer it can await');
});

await checkAsync('the top bar offers log out and never a second way in', async () => {
  /*
   * The control appears only when it has something to do. Signed out it is hidden: the
   * overview *is* the sign-in form, so a "Log in" button beside it was a second door to
   * the same room. Signed in it ends the session, and it stays in the top bar rather than
   * moving into the account card, where it briefly lived and did not belong.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const vm = await import('node:vm');
  const root = new URL('..', import.meta.url).pathname;
  const html = readFileSync(join(root, 'public', 'index.html'), 'utf8');
  const app = readFileSync(join(root, 'public', 'app.js'), 'utf8');

  // The markup carries one control, and it is a log out.
  assert.match(html, /id="auth-button"[^>]*>Log out</, 'the top bar carries a log-out control');
  assert.ok(!/>Log in</.test(html), 'and no log-in button');
  assert.match(html, /id="auth-button" hidden/, 'it starts hidden until the account is known');
  // The account card must not offer a second one.
  assert.ok(!app.includes("id=\"log-out\""), 'logging out is not duplicated in the account card');

  /** Boot the client and read the button's state for a given account. */
  const buttonState = async (account) => {
    const nodes = new Map();
    const node = () => ({
      innerHTML: '', textContent: '', hidden: false, disabled: false, className: '',
      dataset: {}, style: {}, value: '', children: [],
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener() {}, appendChild(c) { this.children.push(c); },
      append(...c) { this.children.push(...c); }, remove() {},
      replaceChildren(...c) { this.children = Array.from(c); },
      querySelector: () => null, querySelectorAll: () => [],
      setAttribute() {}, getAttribute: () => null, closest: () => null,
      focus() {}, select() {}, insertAdjacentHTML() {}, scrollIntoView() {},
    });
    for (const id of ['view', 'toasts', 'modal', 'modal-title', 'modal-body', 'modal-close',
      'account-badge', 'account-badge-text', 'nav', 'theme-toggle', 'auth-button', 'locale-button', 'locale-menu', 'locale-flag', 'currency-button', 'currency-menu', 'currency-sign']) nodes.set(id, node());
    const sandbox = {
      document: {
        getElementById: (id) => nodes.get(id) ?? null,
        createElement: () => node(), querySelector: () => null, querySelectorAll: () => [],
        addEventListener() {}, documentElement: node(), visibilityState: 'visible', body: node(),
      },
      window: { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), location: { assign() {} } },
      location: { search: '', pathname: '/', hash: '' },
      history: { replaceState() {} },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      navigator: { language: 'en-GB', languages: ['en-GB'] },
      navigator: {},
      fetch: async (url) => {
        if (String(url).includes('/locales/')) return localeResponse();
        const payload = String(url).includes('/dashboard')
          ? { account, keys: [], events: [], recent: [], refreshIssue: null }
          : { ok: true, models: [] };
        return new Response(JSON.stringify(payload),
          { status: 200, headers: { 'content-type': 'application/json' } });
      },
      setInterval: () => 0, setTimeout: () => 0, clearInterval() {},
      console, Intl, URLSearchParams, Response, Error, JSON, Math, Number, String, Array,
      Object, Boolean, Date, RegExp, Promise, isNaN, parseInt, parseFloat,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    new vm.Script(app, { filename: 'app.js' }).runInContext(sandbox);
    await new Promise((resolve) => setTimeout(resolve, 60));
    // The startup load settles the account, which is what decides the button.
    return nodes.get('auth-button').hidden;
  };

  const signedOut = await buttonState({
    ok: true, signedIn: false, username: '', displayName: '', allowance: null, balanceLow: false,
    keyQuota: { used: 0, max: 5, remaining: 5, atLimit: false },
  });
  assert.equal(signedOut, true, 'signed out, there is nothing for the control to do');

  const signedIn = await buttonState({
    ok: true, signedIn: true, username: 'key-abc', displayName: 'milo@example.com',
    allowance: null, balanceLow: false,
    keyQuota: { used: 0, max: 5, remaining: 5, atLimit: false },
  });
  assert.equal(signedIn, false, 'signed in, it is the way out');

  // Its handler must only ever end a session.
  assert.match(app, /async function onAuthButton\(\) \{\s*\n\s*if \(state\.account\?\.signedIn === true\) await logOutEverywhere\(\);/,
    'the top-bar action logs out and does nothing else');
  assert.ok(!app.includes('btn--signin'), 'no style remains for a sign-in control');
});

await checkAsync('copying a key works on a plain http:// origin', async () => {
  /*
   * `navigator.clipboard` exists only in a secure context - HTTPS, or localhost. A gateway
   * reached at `http://some-host:port` has no `navigator.clipboard` at all, so the modern
   * call throws and the visitor gets nothing: "copying the API key does not work" is what
   * that looks like from outside. The fallback drives the browser's own copy command on a
   * selected field, which needs no secure context.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const vm = await import('node:vm');
  const root = new URL('..', import.meta.url).pathname;
  const source = readFileSync(join(root, 'public', 'app.js'), 'utf8');

  /**
   * Boot the client with a chosen clipboard environment.
   * @param {{clipboard?: boolean, execOk?: boolean}} options
   */
  const boot = async ({ clipboard = false, execOk = true } = {}) => {
    const created = [];
    const node = () => ({
      innerHTML: '', textContent: '', hidden: false, disabled: false, className: '',
      dataset: {}, style: {}, value: '', children: [],
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener() {}, appendChild(c) { this.children.push(c); },
      append(...c) { this.children.push(...c); }, remove() { this.removed = true; },
      replaceChildren(...c) { this.children = Array.from(c); },
      querySelector: () => null, querySelectorAll: () => [],
      setAttribute() {}, getAttribute: () => null, closest: () => null,
      focus() {}, select() { this.selected = true; }, insertAdjacentHTML() {}, scrollIntoView() {},
    });
    const nodes = new Map();
    for (const id of ['view', 'toasts', 'modal', 'modal-title', 'modal-body', 'modal-close',
      'account-badge', 'account-badge-text', 'nav', 'theme-toggle', 'auth-button', 'locale-button', 'locale-menu', 'locale-flag', 'currency-button', 'currency-menu', 'currency-sign']) nodes.set(id, node());

    const range = { selectNodeContents() {}, };
    const selection = { removeAllRanges() {}, addRange(r) { this.range = r; } };
    const sandbox = {
      document: {
        getElementById: (id) => nodes.get(id) ?? null,
        createElement: () => { const n = node(); created.push(n); return n; },
        querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
        documentElement: node(), visibilityState: 'visible', body: node(),
        createRange: () => range,
        execCommand: (command) => command === 'copy' && execOk,
      },
      window: {
        addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }),
        location: { assign() {} }, getSelection: () => selection,
      },
      location: { search: '', pathname: '/', hash: '' },
      history: { replaceState() {} },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      navigator: { language: 'en-GB', languages: ['en-GB'] },
      fetch: async (url) => {
        if (String(url).includes('/locales/')) return localeResponse();
        return new Response('{"ok":true,"signedIn":false,"models":[]}', {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      },
      setInterval: () => 0, setTimeout: () => 0, clearInterval() {},
      console, Intl, URLSearchParams, Response, Error, JSON, Math, Number, String, Array,
      Object, Boolean, Date, RegExp, Promise, isNaN, parseInt, parseFloat,
    };
    /*
     * `navigator` always exists in a browser - what an insecure origin lacks is
     * `navigator.clipboard`, which is exposed only in a secure context. Modelling it as
     * absent entirely would test an environment that does not occur.
     */
    sandbox.navigator = clipboard ? { clipboard: { writeText: async () => {} } } : {};
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    new vm.Script(source, { filename: 'app.js' }).runInContext(sandbox);
    await new Promise((resolve) => setTimeout(resolve, 60));
    return { sandbox, created, selection, nodes };
  };

  // 1. No Clipboard API: the legacy path must copy and clean up after itself.
  const insecure = await boot({ clipboard: false, execOk: true });
  const field = insecure.nodes.get('view');
  insecure.created.length = 0;          // boot builds its own elements; only count ours
  await vm.runInContext("copy('sk-secret', undefined, document.getElementById('view'))", insecure.sandbox);
  const scratch = insecure.created.find((n) => n.value === 'sk-secret');
  assert.ok(scratch !== undefined, 'the fallback must put the text in a selectable field');
  assert.equal(scratch.selected, true, 'and select it, which is what the copy command acts on');
  assert.equal(scratch.removed, true, 'and remove it again, so no stray field is left behind');

  // 2. Even that can be refused: then the text is selected for the visitor to copy.
  const refused = await boot({ clipboard: false, execOk: false });
  refused.created.length = 0;
  await vm.runInContext("copy('sk-secret', undefined, document.getElementById('view'))", refused.sandbox);
  assert.ok(refused.selection.range !== undefined, 'a refused copy must leave the text selected');
  const toast = refused.nodes.get('toasts').children.map((c) => c.textContent).join(' ');
  assert.match(toast, /Ctrl\/Cmd\+C/, 'and say which keys to press');

  // 3. With a secure context the modern API is preferred, and no scratch field appears.
  const secure = await boot({ clipboard: true });
  secure.created.length = 0;
  await vm.runInContext("copy('sk-secret', undefined, document.getElementById('view'))", secure.sandbox);
  // A toast is created either way; what must not appear is a temporary text field.
  assert.ok(
    !secure.created.some((n) => n.value === 'sk-secret'),
    'the Clipboard API needs no temporary field',
  );
  assert.equal(secure.selection.range, undefined, 'and nothing to select by hand');
});

await checkAsync('the client reads the catalog out of the document, and never asks for it', async () => {
  /*
   * The catalog used to come from `/api/models`, which meant the dashboard published the model
   * list as JSON to anyone who asked. It is drawn into the document instead - the page carries
   * it, and the key form's picker rides along in a `<template>` - so the client has nothing to
   * fetch and there is no endpoint left to consume.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const vm = await import('node:vm');
  const root = new URL('..', import.meta.url).pathname;
  const source = readFileSync(join(root, 'public', 'app.js'), 'utf8');

  const node = () => ({
    innerHTML: '', textContent: '', hidden: false, disabled: false, className: '',
    dataset: {}, style: {}, value: '', children: [], content: undefined, attrs: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, appendChild(c) { this.children.push(c); },
    append(...c) { this.children.push(...c); }, remove() {},
    replaceChildren(...c) { this.children = Array.from(c); },
    cloneNode() {
      const copy = node();
      copy.dataset = { ...this.dataset };
      copy.textContent = this.textContent;
      copy.className = this.className;
      return copy;
    },
    querySelector: () => null, querySelectorAll: () => [],
    setAttribute(k, v) { this.attrs[k] = v; this[k] = v; },
    getAttribute(k) { return this.attrs[k] ?? null; }, closest: () => null,
    focus() {}, select() {}, insertAdjacentHTML() {}, scrollIntoView() {},
  });

  // The template the server fills, as the client would find it in the document.
  const pills = [
    Object.assign(node(), { dataset: { model: 'glm-5.3-flash', premier: 'false' }, textContent: 'GLM 5.3 Flash' }),
    Object.assign(node(), { dataset: { model: 'glm-5.3', premier: 'true' }, textContent: 'GLM 5.3' }),
  ];
  const nodes = new Map();
  for (const id of ['view', 'toasts', 'modal', 'modal-title', 'modal-body', 'modal-close',
    'account-badge', 'account-badge-text', 'nav', 'theme-toggle', 'auth-button', 'locale-button',
    'locale-menu', 'locale-flag', 'currency-button', 'currency-menu', 'currency-sign']) nodes.set(id, node());
  nodes.set('model-pills', Object.assign(node(), { content: { querySelectorAll: () => pills } }));

  const modelRequests = [];
  const emptyTotals = { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, requests: 0, costUsd: 0 };
  const sandbox = {
    document: {
      getElementById: (id) => nodes.get(id) ?? null,
      createElement: () => node(), querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, documentElement: node(), visibilityState: 'visible', body: node(),
      cookie: '',
    },
    window: { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), location: { assign() {} } },
    location: { search: '', pathname: '/', hash: '', reload() {} },
    history: { replaceState() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { language: 'en-GB', languages: ['en-GB'] },
    fetch: async (url) => {
      const target = String(url);
      if (target.includes('/locales/')) return localeResponse();
      if (/\/api\/models|\/models$/.test(target)) {
        modelRequests.push(target);
        return new Response('{"error":"gone"}', { status: 404, headers: { 'content-type': 'application/json' } });
      }
      if (target.includes('/account')) {
        return new Response(JSON.stringify({ ok: true, signedIn: true, username: 'u', displayName: 'u@example.com', allowance: null, balanceLow: false, keyQuota: { used: 0, max: 5, remaining: 5, atLimit: false } }),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (target.includes('/usage/summary')) {
        return new Response(JSON.stringify({ today: emptyTotals, month: emptyTotals, all: emptyTotals, daily: [], modelsMonth: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{"requests":[],"events":[]}', { status: 200, headers: { 'content-type': 'application/json' } });
    },
    setInterval: () => 0, setTimeout: () => 0, clearInterval() {},
    console, Intl, URLSearchParams, Response, Error, JSON, Math, Number, String, Array,
    Object, Boolean, Date, RegExp, Promise, isNaN, parseInt, parseFloat,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  new vm.Script(source, { filename: 'app.js' }).runInContext(sandbox);
  await new Promise((resolve) => setTimeout(resolve, 60));

  // Joined rather than compared as arrays: what comes back from the sandbox has the sandbox's
  // own `Array`, which a strict deepEqual never matches.
  const models = vm.runInContext('state.models', sandbox);
  assert.equal(models.map((model) => model.id).join(','), 'glm-5.3-flash,glm-5.3',
    'the document names the models');
  assert.equal(models.map((model) => model.premier).join(','), 'false,true',
    'and their tiers, which is what the badges read');
  assert.equal(models[0].displayName, 'GLM 5.3 Flash', 'and the label the picker shows');

  /*
   * Editing a restricted key marks the catalog's pills as chosen; the selection is not
   * repeated in a separate line beneath the field. The past expiry also has to raise its
   * warning - the same field used to round up to 23:59 and make an expired key look alive
   * until it was saved, when it was quietly revived.
   */
  vm.runInContext(`openKeyModal(${JSON.stringify({
    id: 'key_repro',
    name: 'restricted',
    modelsRestricted: true,
    allowedModels: ['glm-5.3', 'retired-model'],
    expiresAt: Date.now() - 60_000,
    limitWindow: 'unlimited',
    limitTokens: null,
    limitRequests: null,
    status: 'expired',
  })}, () => {})`, sandbox);
  const all = [];
  const walk = (item) => {
    all.push(item);
    for (const child of item.children ?? []) walk(child);
  };
  walk(nodes.get('modal-body'));
  assert.equal(all.find((item) => item.dataset?.role === 'selected-models'), undefined,
    'the editor does not repeat the selection as a separate list');
  const editorPills = all.filter((item) => item.dataset?.model !== undefined);
  assert.equal(editorPills.find((item) => item.dataset.model === 'glm-5.3')?.dataset.on, 'true');
  assert.equal(editorPills.find((item) => item.dataset.model === 'glm-5.3')?.['aria-pressed'], 'true');
  assert.equal(editorPills.find((item) => item.dataset.model === 'glm-5.3-flash')?.dataset.on, 'false');
  assert.equal(all.find((item) => item.textContent === LOCALES.en['form.selectCustom'])?.dataset.on,
    'true', 'the chosen category is the highlighted option');
  assert.equal(all.find((item) => item.textContent === LOCALES.en['form.selectFree'])?.dataset.on,
    'false', 'and the other categories are not');
  assert.equal(all.find((item) => item.className === 'note note--warning')?.hidden, false,
    'an expired key is marked expired in its editor');

  await vm.runInContext('render()', sandbox);
  assert.deepEqual(modelRequests, [], 'nothing in the client may ask for a model list');
  assert.ok(!/api\('\/models'\)|loadModels/.test(source), 'and there is no helper left to ask with');
});

await checkAsync('the created-key reveal settles however it is closed', async () => {
  /*
   * A key exists by the time its reveal is drawn, so closing that dialog is not cancelling
   * anything: it is the visitor saying they have copied it. The reveal used to do its work in
   * its own "Done" button, and the dialog can be closed three other ways - Escape, the backdrop
   * and the close button - all of which run the callback `openModal` was given instead. The
   * reveal gave none, so a key created and dismissed with Escape was missing from the list
   * until the page was reloaded.
   *
   * The modal is driven by real events, which these doubles cannot dispatch, so what is checked
   * is the wiring: the work is in the close callback, and the button only closes.
   */
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const source = readFileSync(join(new URL('..', import.meta.url).pathname, 'public', 'app.js'), 'utf8');
  const reveal = source.slice(source.indexOf('function showCreatedKey'), source.indexOf('function currentRoute'));
  assert.ok(reveal !== '', 'the reveal is still there');

  assert.match(reveal, /addEventListener\('click', closeModal\)/,
    'the button closes the dialog, and nothing else');
  assert.match(reveal, /openModal\([\s\S]*?wrap, \(\) => \{[\s\S]{0,200}onDone\(\);[\s\S]{0,20}\}\);/,
    'and the dialog is handed a close callback that refreshes the list');
  assert.ok(!/toast\([\s\S]{0,200}addEventListener/.test(reveal.replace(/\n\s*\*.*$/gm, '')),
    'the toast is not left in the button, which only one of four exits presses');
});

await checkAsync('the same DeepAI key never becomes two accounts', async () => {
  /*
   * DeepAI mints a fresh key on every sign-in, so one DeepAI account can hold
   * several - and a key pasted by hand must land on the account that already owns
   * it rather than starting a second, poorer identity beside it. Without this the
   * dashboard shows a fingerprint owner next to a real username for what is one
   * account, with the keys and usage split between them.
   */
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const { accountForApiKey, saveAccount } = await import('../src/store.js');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  // What an earlier sign-in stored: the real DeepAI username.
  saveAccount(fresh, { apiKey: deepaiKey(7), username: 'kontomilosz350', isPro: false });
  assert.equal(accountForApiKey(fresh, deepaiKey(7)).username, 'kontomilosz350');

  const realFetch = globalThis.fetch;
  const http = (...args) => realFetch(...args);
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith('/deepai_code/theos')) {
      return new Response(JSON.stringify({ enabled: true, balance: '5.0', granted: '10.0', refresh_at: null }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ is_authenticated: true }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };

  try {
    // Signing in again with the same key is the same call the callback route makes.
    const { completeLogin } = await import('../src/api/admin.js');
    const completion = completeLogin(fresh, { log: () => {} }, {
      apiKey: deepaiKey(7), username: 'kontomilosz350', isPro: false,
    });
    // The account is kept, not replaced: same owner, and it already existed.
    assert.equal(completion.username, 'kontomilosz350');
    assert.equal(completion.created, false);
    assert.equal(listAccounts(fresh).length, 1, 'one DeepAI key must not become two accounts');

    const cookie = String(completion.cookie ?? '').split(';')[0];
    const account = await http(`${base}/api/account`, { headers: { cookie } }).then((r) => r.json());
    // The owner stays the username already on record, and no name is attached to it.
    assert.equal(account.username, 'kontomilosz350');
    assert.equal(account.displayName, undefined);
  } finally {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  }
});


check('CSV export neutralises cells a spreadsheet would evaluate', () => {
  const line = exportCsvRow({
    id: 'r1',
    key_name: '=HYPERLINK("https://example.test","open")',
    owner_username: '+owner',
    model: '@model',
    requested_model: '-model',
  });
  // The formula prefix is quoted as text, before CSV quoting is applied.
  assert.ok(line.includes("'=HYPERLINK"), 'a leading = must not open a formula');
  assert.ok(line.includes("'+owner"), 'a leading + must not open a formula');
  assert.ok(line.includes("'@model"), 'a leading @ must not open a formula');
  assert.ok(line.includes("'-model"), 'a leading - must not open a formula');
});

await checkAsync('a cross-origin API mutation is refused before it can act', async () => {
  const fresh = openDatabase(':memory:');
  const { createApp } = await import('../server.js');
  const app = createApp(fresh, { log: () => {}, logRequests: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const foreign = await fetch(`${base}/api/login/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.test' },
      body: JSON.stringify({ url: 'http://127.0.0.1/callback?code=x&state=y' }),
    });
    assert.equal(foreign.status, 403);
    assert.equal((await foreign.json()).code, 'cross_origin_refused');

    // Express matches routes case-insensitively, so the guard has to as well: a capital
    // letter in the path used to walk past it and reach the dashboard router.
    const foreignCase = await fetch(`${base}/API/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.test' },
      body: '{}',
    });
    assert.equal(foreignCase.status, 403, 'a mixed-case path must not bypass the guard');
    assert.equal((await foreignCase.json()).code, 'cross_origin_refused');

    const crossSite = await fetch(`${base}/api/login/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
      body: '{}',
    });
    assert.equal(crossSite.status, 403);

    // Same-origin is not blocked: it reaches the route and fails on the credential,
    // not on the guard.
    const sameOrigin = await fetch(`${base}/api/login/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: '{}',
    });
    assert.notEqual(sameOrigin.status, 403);

  // The scheme is part of the origin, so a host match on its own is not enough. An http://
  // page posting to https://gateway is cross-origin, and the guard has to say so.
  const wrongScheme = await fetch(`${base}/api/login/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: `https://127.0.0.1:${port}` },
    body: '{}',
  });
  assert.equal(wrongScheme.status, 403, 'a scheme mismatch is a different origin');
  assert.equal((await wrongScheme.json()).code, 'cross_origin_refused');

    /*
     * A TLS terminator is not the browser, but it is the only thing that knows the browser
     * used https: Express sees the plain-HTTP hop unless it trusts the proxy. The guard reads
     * X-Forwarded-Proto directly so a deployment that forgot TRUST_PROXY can still sign in.
     */
    const forwardedScheme = await fetch(`${base}/api/login/complete`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `https://127.0.0.1:${port}`,
        'x-forwarded-proto': 'https',
      },
      body: '{}',
    });
    assert.notEqual(forwardedScheme.status, 403,
      'a TLS proxy\'s scheme must match the browser origin, not the socket');

    // The header is still a claim that has to agree with Origin: forwarding http does not
    // let an https page through.
    const forwardedHttp = await fetch(`${base}/api/login/complete`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `https://127.0.0.1:${port}`,
        'x-forwarded-proto': 'http',
      },
      body: '{}',
    });
    assert.equal(forwardedHttp.status, 403, 'a forwarded scheme still has to match');

    // A chain is appended to, so the first value is the one the browser used.
    const forwardedChain = await fetch(`${base}/api/login/complete`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `https://127.0.0.1:${port}`,
        'x-forwarded-proto': 'https, http',
      },
      body: '{}',
    });
    assert.notEqual(forwardedChain.status, 403, 'the first forwarded scheme is the browser\'s');

    // A request with no Origin at all is a script or a server, and is allowed through.
    const plain = await fetch(`${base}/api/login/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.notEqual(plain.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fresh.close();
  }
});

/* -------------------------------------------------------------------- done */

console.log(results.join('\n'));
console.log(process.exitCode ? '\nFAILURES PRESENT' : '\nALL CHECKS PASSED');
