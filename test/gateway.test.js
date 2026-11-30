import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db.js';
import { createSession } from '../src/auth/session.js';
import { insertKey } from '../src/keys.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SESSION_COOKIE = 'dg_session';
const UPSTREAM_KEY = 'test-upstream-key';

let stub;
let gateway;
let workdir;
let dbPath;
let port;
let baseUrl;
let sessionToken;
let apiKey;
let apiKeyId;
let stubBodies = [];
let stubAuthKeys = [];

describe('gateway integration', () => {
  before(async () => {
    stub = createServer(stubHandler);
    await listen(stub);
    const upstreamPort = stub.address().port;
    workdir = mkdtempSync(join(tmpdir(), 'deepai-gateway-test-'));
    dbPath = join(workdir, 'gateway.db');
    port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    gateway = spawn(process.execPath, ['src/server.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        PUBLIC_URL: baseUrl,
        DATABASE: dbPath,
        LOG_LEVEL: 'error',
        LOG_REQUESTS: 'false',
        DEEPAI_ORIGIN: `http://127.0.0.1:${upstreamPort}`,
        AUTH_ALLOWED_EMAILS: 'test@example.com',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    gateway.stdout.resume();
    gateway.stderr.resume();
    await waitForGateway();
    const db = openDatabase(dbPath);
    const now = Date.now();
    const result = db.prepare(`INSERT INTO users
      (provider, subject, email, created_at, last_seen_at, upstream_key, is_pro)
      VALUES ('deepai', 'subject-test', 'test@example.com', ?, ?, 'account-key', 1)`).run(now, now);
    const userId = Number(result.lastInsertRowid);
    sessionToken = createSession(db, userId, 3_600_000).token;
    db.prepare(`INSERT INTO usage
      (user_id, endpoint, model, status, ok, input_tokens, output_tokens, total_tokens, duration_ms, created_at)
      VALUES (?, '/v1/chat/completions', 'deepseek-v4.1-flash', 200, 1, 8, 2, 10, 40, ?)`).run(userId, now);
    db.close();
  });

  after(async () => {
    if (gateway !== undefined) {
      gateway.kill('SIGTERM');
      await onceExit(gateway, 5_000);
    }
    if (stub !== undefined) await closeServer(stub);
    if (workdir !== undefined) rmSync(workdir, { recursive: true, force: true });
  });

  test('health check answers', async () => {
    const response = await fetch(`${baseUrl}/healthz`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.database, 'ok');
  });

  test('static assets set security headers and honour ETags', async () => {
    const first = await fetch(`${baseUrl}/app.css`);
    assert.equal(first.status, 200);
    assert.match(first.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    assert.equal(first.headers.get('x-content-type-options'), 'nosniff');
    const etag = first.headers.get('etag');
    assert.ok(etag);
    const cached = await fetch(`${baseUrl}/app.css`, { headers: { 'if-none-match': etag } });
    assert.equal(cached.status, 304);
    const locale = await fetch(`${baseUrl}/locales/en.json`);
    assert.equal(locale.status, 200);
    assert.equal(locale.headers.get('cache-control'), 'no-cache');
    const german = await fetch(`${baseUrl}/locales/de.json`);
    assert.equal(german.status, 200);
    const video = await fetch(`${baseUrl}/assets/login-tutorial.mp4`, { method: 'HEAD' });
    assert.equal(video.status, 200);
    assert.equal(video.headers.get('content-type'), 'video/mp4');
  });

  test('panel requires a session', async () => {
    const response = await fetch(`${baseUrl}/api/panel/summary`);
    assert.equal(response.status, 401);
  });

  test('model catalogue is public', async () => {
    const response = await fetch(`${baseUrl}/api/panel/models`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.ok(body.models.some((model) => model.id === 'stub-chat'));
  });

  test('sign-in starts at the DeepAI callback endpoint', async () => {
    const flow = await startLogin();
    assert.equal(flow.ok, true);
    const target = new URL(flow.url);
    assert.equal(target.origin, `http://127.0.0.1:${stub.address().port}`);
    assert.equal(target.pathname, '/deepai_code/desktop_auth/');
    assert.equal(target.searchParams.get('port'), String(port));
    assert.match(target.searchParams.get('state'), /^[0-9a-f]{64}$/);
    assert.equal(flow.callbackUrl, `http://127.0.0.1:${port}/callback`);
    assert.ok(flow.expiresAt > Date.now());
  });

  test('sign-in redirects a browser to DeepAI', async () => {
    const response = await fetch(`${baseUrl}/login`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    const target = new URL(response.headers.get('location'));
    assert.equal(target.origin, `http://127.0.0.1:${stub.address().port}`);
    assert.equal(target.pathname, '/deepai_code/desktop_auth/');
    assert.equal(target.searchParams.get('port'), String(port));
  });

  test('pasted callback signs in and can only be used once', async () => {
    const flow = await startLogin();
    const completed = await completeLogin(flow, 'complete-code');
    assert.equal(completed.status, 200);
    assert.equal(completed.body.ok, true);
    assert.equal(completed.body.user.email, 'test@example.com');
    assert.equal(completed.body.user.provider, 'deepai');
    assert.match(completed.headers.get('set-cookie'), /dg_session=/);
    const replay = await completeLogin(flow, 'complete-code');
    assert.equal(replay.status, 400);
    assert.equal(replay.body.error.code, 'expired');
  });

  test('a second login reuses the pending flow for the browser', async () => {
    const first = await startLogin();
    const response = await fetch(`${baseUrl}/login?json=1`, {
      headers: { cookie: first.loginCookie },
    });
    assert.equal(response.status, 200);
    const second = await response.json();
    assert.equal(
      new URL(second.url).searchParams.get('state'),
      new URL(first.url).searchParams.get('state'),
    );
  });

  test('direct callback needs the browser that started it', async () => {
    const flow = await startLogin();
    const state = new URL(flow.url).searchParams.get('state');
    const unbound = await fetch(`${baseUrl}/callback?code=direct-code&state=${state}`, { redirect: 'manual' });
    assert.equal(unbound.status, 303);
    assert.equal(unbound.headers.get('location'), '/?auth_error=expired');
    const duplicated = await fetch(`${baseUrl}/callback?code=direct-code&state=${state}`, {
      redirect: 'manual',
      headers: { cookie: `${flow.loginCookie}; dg_login=${'a'.repeat(64)}` },
    });
    assert.equal(duplicated.status, 303);
    assert.equal(duplicated.headers.get('location'), '/?auth_error=expired');
    const callback = await fetch(`${baseUrl}/callback?code=direct-code&state=${state}`, {
      redirect: 'manual',
      headers: { cookie: flow.loginCookie },
    });
    assert.equal(callback.status, 303);
    assert.equal(callback.headers.get('location'), '/?signed_in=1');
    assert.match(callback.headers.get('set-cookie'), /dg_session=/);
    const replay = await fetch(`${baseUrl}/callback?code=direct-code&state=${state}`, {
      redirect: 'manual',
      headers: { cookie: flow.loginCookie },
    });
    assert.equal(replay.status, 303);
    assert.equal(replay.headers.get('location'), '/?auth_error=expired');
  });

  test('incomplete callback input is rejected', async () => {
    const missingState = await postLogin({ url: `${baseUrl}/callback?code=only-code` });
    assert.equal(missingState.status, 400);
    assert.equal(missingState.body.error.code, 'invalid_callback');
    const missingCode = await postLogin({ url: `${baseUrl}/callback?state=${'a'.repeat(64)}` });
    assert.equal(missingCode.status, 400);
    assert.equal(missingCode.body.error.code, 'invalid_callback');
  });

  test('social login and allowlist refusals are explained', async () => {
    const socialFlow = await startLogin();
    const social = await completeLogin(socialFlow, 'social-code');
    assert.equal(social.status, 403);
    assert.equal(social.body.error.code, 'social_login_required');
    const blockedFlow = await startLogin();
    const blocked = await completeLogin(blockedFlow, 'blocked-code');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error.code, 'not_allowed');
    const unavailableFlow = await startLogin();
    const unavailable = await completeLogin(unavailableFlow, 'unavailable-code');
    assert.equal(unavailable.status, 200);
    assert.equal(unavailable.body.user.hasUpstreamKey, true);
    assert.equal(unavailable.body.user.accessIssue, 'unreachable');
    const limitedFlow = await startLogin();
    const limited = await completeLogin(limitedFlow, 'limited-code');
    assert.equal(limited.status, 200);
    assert.equal(limited.body.user.accessIssue, 'unreachable');
  });

  test('panel summary, key list and models load', async () => {
    const summary = await panel('/api/panel/summary');
    assert.equal(summary.status, 200);
    assert.equal(summary.body.account.email, 'test@example.com');
    assert.equal(summary.body.keys.count, 0);
    assert.equal(typeof summary.body.totals.estimated_usd, 'number');
    assert.equal(summary.body.series.reduce((total, point) => total + point.requests, 0), 1);
    assert.ok(summary.body.catalog.models >= 2);
    const keys = await panel('/api/panel/keys');
    assert.equal(keys.status, 200);
    assert.equal(keys.body.keys.length, 0);
    const models = await panel('/api/panel/models');
    assert.equal(models.status, 200);
    assert.ok(models.body.models.some((model) => model.id === 'stub-chat'));
    const chat = models.body.models.find((model) => model.id === 'stub-chat');
    assert.equal(chat.premier, false);
    assert.equal(chat.tier, 'free');
    assert.equal(chat.theosPerRequest, '0');
    assert.equal(models.body.usage['deepseek-v4.1-flash'], 10);
  });

  test('panel summary rejects prototype range names', async () => {
    const summary = await panel('/api/panel/summary?range=__proto__');
    assert.equal(summary.status, 200);
    assert.equal(summary.body.range, '7d');
  });

  test('panel creates, updates, rotates and deletes a key', async () => {
    const created = await panel('/api/panel/keys', 'POST', { name: 'integration' });
    assert.equal(created.status, 201);
    assert.match(created.body.secret, /^sk-[A-Za-z0-9_-]{32}$/);
    apiKey = created.body.secret;
    apiKeyId = created.body.key.id;
    assert.equal(created.body.key.prefix, apiKey.slice(0, 11));

    const patched = await panel(`/api/panel/keys/${apiKeyId}`, 'PATCH', {
      name: 'renamed', limit_window: 'day', limit_requests: 50, limit_tokens: 50000,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.key.name, 'renamed');
    assert.equal(patched.body.key.limit_requests, 50);
    assert.equal(patched.body.key.limit_tokens, 50000);

    const unrestricted = await panel(`/api/panel/keys/${apiKeyId}`, 'PATCH', { models: null });
    assert.equal(unrestricted.status, 200);
    assert.equal(unrestricted.body.key.models_restricted, false);

    const restrictedNone = await panel(`/api/panel/keys/${apiKeyId}`, 'PATCH', { models: [] });
    assert.equal(restrictedNone.status, 200);
    assert.equal(restrictedNone.body.key.models_restricted, true);
    assert.deepEqual(restrictedNone.body.key.allowed_models, []);

    const expiresAt = Date.now() + 86_400_000;
    const dated = await panel(`/api/panel/keys/${apiKeyId}`, 'PATCH', { expires_at: expiresAt });
    assert.equal(dated.status, 200);
    assert.equal(dated.body.key.expires_at, expiresAt);

    const rotated = await panel(`/api/panel/keys/${apiKeyId}/rotate`, 'POST', {});
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.body.secret, apiKey);
    apiKey = rotated.body.secret;

    const removed = await panel(`/api/panel/keys/${apiKeyId}`, 'DELETE');
    assert.equal(removed.status, 200);
    const missing = await panel(`/api/panel/keys/${apiKeyId}`, 'DELETE');
    assert.equal(missing.status, 404);
  });

  test('OpenAI models endpoint is OpenAI shaped', async () => {
    const created = await panel('/api/panel/keys', 'POST', { name: 'openai' });
    assert.equal(created.status, 201);
    apiKey = created.body.secret;
    apiKeyId = created.body.key.id;
    const response = await api('/v1/models');
    assert.equal(response.status, 200);
    assert.equal(response.body.object, 'list');
    assert.ok(response.body.data.some((model) => model.id === 'stub-chat'));
    const anthropic = await api('/v1/models', { headers: { 'anthropic-version': '2023-06-01' } });
    assert.equal(anthropic.status, 200);
    assert.equal(anthropic.body.data[0].type, 'model');
    assert.equal(typeof anthropic.body.has_more, 'boolean');
  });

  test('dashboard embeds summaries and key data', async () => {
    const response = await fetch(`${baseUrl}/`, {
      headers: { cookie: `${SESSION_COOKIE}=${sessionToken}` },
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /data-page="dashboard"/);
    assert.match(text, /href="\/models"/);
    assert.doesNotMatch(text, /<!--view-->/);
    const match = /<script id="dashboard-bootstrap" type="application\/json">([\s\S]*?)<\/script>/.exec(text);
    assert.ok(match);
    assert.doesNotMatch(match[1], /<\/script/i);
    const data = JSON.parse(match[1]);
    assert.equal(data.signedIn, true);
    assert.equal(data.range, '7d');
    assert.deepEqual(Object.keys(data.ranges).sort(), ['1d', '30d', '7d', '90d']);
    assert.ok(data.keys.keys.length >= 1);
    assert.ok(data.models.models.length > 0);
    assert.ok(Object.hasOwn(data.account, 'balance'));

    const anonymous = await fetch(`${baseUrl}/`);
    assert.equal(anonymous.status, 200);
    const anonymousMatch = /<script id="dashboard-bootstrap" type="application\/json">([\s\S]*?)<\/script>/.exec(await anonymous.text());
    assert.ok(anonymousMatch);
    const anonymousData = JSON.parse(anonymousMatch[1]);
    assert.equal(anonymousData.signedIn, false);
    assert.deepEqual(anonymousData.ranges, {});
  });

  test('public model catalogue renders in both locales', async () => {
    const english = await fetch(`${baseUrl}/models`);
    assert.equal(english.status, 200);
    const englishText = await english.text();
    assert.match(englishText, /<h1 class="page__title">Models<\/h1>/);
    assert.match(englishText, /Stub Chat/);
    assert.match(englishText, /href="\/app\.css/);
    assert.match(englishText, /data-page="models"/);
    assert.match(englishText, /Stub Chat[\s\S]*Stub Responses/);
    assert.doesNotMatch(englishText, />Used</);

    const signedIn = await fetch(`${baseUrl}/models`, {
      headers: { cookie: `${SESSION_COOKIE}=${sessionToken}` },
    });
    assert.equal(signedIn.status, 200);
    const signedInText = await signedIn.text();
    assert.match(signedInText, />Used</);
    assert.match(signedInText, /href="\/models"/);

    const polish = await fetch(`${baseUrl}/models`, {
      headers: { 'accept-language': 'pl-PL,pl;q=0.9' },
    });
    assert.equal(polish.status, 200);
    assert.match(await polish.text(), /<h1 class="page__title">Modele<\/h1>/);
  });

  test('compressed API bodies are refused', async () => {
    const response = await api('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-encoding': 'gzip' },
      body: { model: 'stub-chat', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(response.status, 415);
    assert.equal(response.body.error.code, 'unsupported_encoding');
  });

  test('OpenAI chat completion returns text and usage', async () => {
    const response = await api('/v1/chat/completions', {
      method: 'POST',
      body: { model: 'stub-chat', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.choices[0].message.content, 'Hello world');
    assert.equal(response.body.choices[0].finish_reason, 'stop');
    assert.equal(response.body.usage.total_tokens, 15);
    assert.equal(response.body.usage.prompt_tokens, 12);
  });

  test('API requests use the signed-in account key', async () => {
    const response = await api('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}` },
      body: { model: 'stub-chat', messages: [{ role: 'user', content: 'account key' }] },
    });
    assert.equal(response.status, 200);
    assert.equal(stubAuthKeys.at(-1), 'account-key');
  });
  test('OpenAI chat streams SSE and terminates with DONE', async () => {
    const response = await api('/v1/chat/completions', {
      method: 'POST',
      body: { model: 'stub-chat', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(response.status, 200);
    assert.match(response.text, /"content":"Hello "/);
    assert.match(response.text, /"content":"world"/);
    assert.match(response.text, /"usage":/);
    assert.match(response.text, /data: \[DONE\]/);
  });

  test('OpenAI tool calls survive streaming and buffering', async () => {
    const buffered = await api('/v1/chat/completions', {
      method: 'POST',
      body: {
        model: 'stub-chat',
        messages: [{ role: 'user', content: 'use a tool' }],
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
      },
    });
    assert.equal(buffered.status, 200);
    assert.equal(buffered.body.choices[0].message.tool_calls[0].function.name, 'lookup');
    assert.deepEqual(JSON.parse(buffered.body.choices[0].message.tool_calls[0].function.arguments), { q: 'x' });
    const streamed = await api('/v1/chat/completions', {
      method: 'POST',
      body: {
        model: 'stub-chat', stream: true,
        messages: [{ role: 'user', content: 'use a tool' }],
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
      },
    });
    assert.equal(streamed.status, 200);
    assert.match(streamed.text, /"tool_calls"/);
    assert.match(streamed.text, /"name":"lookup"/);
  });

  test('Responses-wire model returns buffered output', async () => {
    const response = await api('/v1/chat/completions', {
      method: 'POST',
      body: { model: 'stub-responses', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.choices[0].message.content, 'Responses ok');
  });

  test('Anthropic messages returns text and tool use', async () => {
    const response = await anthropic('/v1/messages', {
      model: 'stub-chat', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.type, 'message');
    assert.equal(response.body.content[0].text, 'Hello world');
    assert.equal(response.body.stop_reason, 'end_turn');
    assert.equal(response.body.usage.input_tokens + response.body.usage.cache_read_input_tokens, 12);
    const tools = await anthropic('/v1/messages', {
      model: 'stub-chat', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'lookup', description: 'look up', input_schema: { type: 'object' } }],
    });
    assert.equal(tools.status, 200);
    assert.equal(tools.body.stop_reason, 'tool_use');
    assert.equal(tools.body.content[0].type, 'tool_use');
    assert.deepEqual(tools.body.content[0].input, { q: 'x' });
  });

  test('Anthropic streams its event names', async () => {
    const response = await anthropic('/v1/messages', {
      model: 'stub-chat', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(response.status, 200);
    assert.match(response.text, /event: message_start/);
    assert.match(response.text, /event: content_block_delta/);
    assert.match(response.text, /event: message_stop/);
    assert.match(response.text, /text_delta/);
    assert.match(response.text, /"stop_reason":"end_turn"/);
  });

  test('key model restriction is enforced', async () => {
    const created = await panel('/api/panel/keys', 'POST', {
      name: 'chat only', limit_window: 'unlimited', models: ['stub-chat'],
    });
    assert.equal(created.status, 201);
    const restricted = created.body.secret;
    const allowed = await api('/v1/chat/completions', {
      method: 'POST', headers: { authorization: `Bearer ${restricted}` },
      body: { model: 'stub-chat', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(allowed.status, 200);
    const blocked = await api('/v1/chat/completions', {
      method: 'POST', headers: { authorization: `Bearer ${restricted}` },
      body: { model: 'stub-responses', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(blocked.status, 403);
    const listed = await api('/v1/models', {
      headers: { authorization: `Bearer ${restricted}` },
    });
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.data.map((model) => model.id), ['stub-chat']);
    const hidden = await api('/v1/models/stub-responses', {
      headers: { authorization: `Bearer ${restricted}` },
    });
    assert.equal(hidden.status, 404);
  });

  test('per-key request quota blocks the next call', async () => {
    const created = await panel('/api/panel/keys', 'POST', {
      name: 'one request', limit_window: 'day', limit_requests: 1,
    });
    assert.equal(created.status, 201);
    const limited = created.body.secret;
    const first = await api('/v1/chat/completions', {
      method: 'POST', headers: { authorization: `Bearer ${limited}` },
      body: { model: 'stub-chat', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(first.status, 200);
    const second = await api('/v1/chat/completions', {
      method: 'POST', headers: { authorization: `Bearer ${limited}` },
      body: { model: 'stub-chat', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(second.status, 429);
    assert.equal(second.body.error.code, 'quota_exceeded');
  });

  test('aborted stream is billed and cannot bypass a token quota', async () => {
    const created = await panel('/api/panel/keys', 'POST', {
      name: 'abort billing', limit_window: 'day', limit_tokens: 1,
    });
    assert.equal(created.status, 201);
    const abortedKey = created.body.secret;

    const controller = new AbortController();
    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${abortedKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'stub-chat',
        stream: true,
        messages: [{ role: 'user', content: 'slow-abort' }],
      }),
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    let sawPartial = false;
    for (let index = 0; index < 8 && !sawPartial; index += 1) {
      const { value, done } = await reader.read();
      if (done) break;
      sawPartial = Buffer.from(value).toString('utf8').includes('partial');
    }
    assert.equal(sawPartial, true);
    controller.abort();
    await reader.cancel().catch(() => {});

    let row;
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const db = openDatabase(dbPath);
      row = db.prepare(`SELECT status, ok, input_tokens, output_tokens, total_tokens
        FROM usage WHERE key_name = 'abort billing' ORDER BY id DESC LIMIT 1`).get();
      db.close();
      if (row !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(row);
    assert.equal(row.status, 499);
    assert.equal(row.ok, 0);
    assert.ok(row.input_tokens > 0);
    assert.ok(row.total_tokens > 0);

    const blocked = await api('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${abortedKey}` },
      body: { model: 'stub-chat', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(blocked.status, 429);
  });

  test('expired key is rejected', async () => {
    const db = openDatabase(dbPath);
    const user = db.prepare('SELECT id FROM users LIMIT 1').get();
    const expired = insertKey(db, {
      userId: user.id, name: 'expired', expiresAt: Date.now() - 1_000,
      limitWindow: 'unlimited', limitRequests: null, limitTokens: null, models: null,
    });
    db.close();
    const response = await api('/v1/chat/completions', {
      method: 'POST', headers: { authorization: `Bearer ${expired.plaintext}` },
      body: { model: 'stub-chat', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(response.status, 401);
    assert.equal(response.body.error.code, 'invalid_api_key');
  });

  test('cross-origin panel mutations are refused', async () => {
    const response = await fetch(`${baseUrl}/api/panel/keys`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `${SESSION_COOKIE}=${sessionToken}`,
        origin: 'https://evil.example',
      },
      body: JSON.stringify({ name: 'evil' }),
    });
    assert.equal(response.status, 403);
    const logout = await fetch(`${baseUrl}/auth/logout`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', cookie: `${SESSION_COOKIE}=${sessionToken}` },
    });
    assert.equal(logout.status, 403);
  });

  test('unknown model gives a dialect-correct 404', async () => {
    const openai = await api('/v1/chat/completions', {
      method: 'POST',
      body: { model: 'not-a-model', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(openai.status, 404);
    assert.equal(openai.body.error.code, 'model_not_found');
    const anthropicResponse = await anthropic('/v1/messages', {
      model: 'not-a-model', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(anthropicResponse.status, 404);
    assert.equal(anthropicResponse.body.type, 'error');
    assert.equal(anthropicResponse.body.error.type, 'not_found_error');
  });

  test('account balance refresh and forget clear the session', async () => {
    const refreshed = await panel('/api/panel/account/refresh', 'POST', {});
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.allowance.balance, '12.0');
    assert.equal(refreshed.body.allowance.granted, '20.0');
    const summary = await panel('/api/panel/summary');
    assert.equal(summary.status, 200);
    assert.equal(summary.body.account.balance, '12.0');
    const forgotten = await panel('/api/panel/account/forget', 'POST', {});
    assert.equal(forgotten.status, 200);
    assert.match(forgotten.headers.get('set-cookie'), /Max-Age=0/);
    const after = await panel('/api/panel/summary');
    assert.equal(after.status, 401);
  });
});

function stubHandler(req, res) {
  if (req.url === '/deepai_code/desktop_auth/exchange/') {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      if (!['complete-code', 'direct-code', 'social-code', 'blocked-code', 'unavailable-code', 'limited-code'].includes(body.code)) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bad code' } }));
        return;
      }
      const username = body.code === 'blocked-code' ? 'other@example.com' : 'test@example.com';
      const apiKey = body.code === 'social-code'
        ? 'social-key'
        : body.code === 'unavailable-code'
          ? 'unavailable-key'
          : body.code === 'limited-code' ? 'limited-key' : `key-${body.code}`;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ api_key: apiKey, username, is_pro: true }));
    });
    return;
  }
  if (req.url === '/deepai_code/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ models: [
      { id: 'stub-chat', name: 'Stub Chat', premier: false, theosPerRequest: 0, contextWindow: 8192, maxTokens: 1024, api: 'openai-completions' },
      { id: 'stub-responses', name: 'Stub Responses', premier: true, theosPerRequest: 20, contextWindow: 16384, maxTokens: 2048, api: 'openai-responses' },
    ] }));
    return;
  }
  if (req.url === '/deepai_code/theos') {
    if (req.headers['api-key'] === 'unavailable-key') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'temporary failure' } }));
      return;
    }
    if (req.headers['api-key'] === 'social-key') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'social_login_required', message: 'social login required' } }));
      return;
    }
    if (req.headers['api-key'] === 'limited-key') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'rate_limited', message: 'slow down' } }));
      return;
    }
    if (req.headers['api-key'] === 'account-key') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        check_in: { nonce: '0123456789abcdef0123456789abcdef', seconds: 60 },
        balance: '12.0',
        granted: '20.0',
        refresh_at: '2026-12-01T00:00:00Z',
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ check_in: { nonce: '0123456789abcdef0123456789abcdef', seconds: 60 } }));
    return;
  }
  const authKey = req.headers['api-key'];
  if (authKey !== UPSTREAM_KEY && authKey !== 'account-key') {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'bad key' } }));
    return;
  }
  stubAuthKeys.push(authKey);
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    stubBodies.push({ url: req.url, body });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    if (req.url === '/deepai_code/responses') {
      if (Array.isArray(body.tools) && body.tools.length > 0) {
        send(res, { type: 'response.output_item.added', item: { id: 'fc_1', type: 'function_call', call_id: 'call_r', name: 'lookup', arguments: '' } });
        send(res, { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"q":' });
        send(res, { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '"x"}' });
        send(res, { type: 'response.function_call_arguments.done', item_id: 'fc_1', output_index: 0, arguments: '{"q":"x"}' });
      } else {
        send(res, { type: 'response.output_text.delta', delta: 'Responses ' });
        send(res, { type: 'response.output_text.delta', delta: 'ok' });
      }
      send(res, { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } });
      res.end();
      return;
    }
    if (body.messages?.[0]?.content === 'slow-abort') {
      send(res, { choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] });
      const timer = setTimeout(() => { if (!res.writableEnded) res.end(); }, 5_000);
      res.once('close', () => clearTimeout(timer));
      return;
    }
    if (Array.isArray(body.tools) && body.tools.length > 0) {
      send(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '' } }] }, finish_reason: null }] });
      send(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"q":' } }] }, finish_reason: null }] });
      send(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }, finish_reason: null }] });
      send(res, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    } else {
      send(res, { choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] });
      send(res, { choices: [{ index: 0, delta: { content: 'Hello ' }, finish_reason: null }] });
      send(res, { choices: [{ index: 0, delta: { content: 'world' }, finish_reason: null }] });
      send(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    }
    send(res, { choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } });
    res.write('data: [DONE]\n\n');
    res.end();
  });
}

function send(res, frame) {
  res.write(`data: ${JSON.stringify(frame)}\n\n`);
}

async function api(path, options = {}) {
  const headers = {
    authorization: `Bearer ${options.headers?.authorization?.replace(/^Bearer /, '') ?? apiKey}`,
    ...options.headers,
  };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return { status: response.status, text, body, headers: response.headers };
}

async function anthropic(path, body) {
  return api(path, {
    method: 'POST',
    headers: { 'anthropic-version': '2023-06-01' },
    body,
  });
}

async function startLogin() {
  const response = await fetch(`${baseUrl}/login?json=1`);
  assert.equal(response.status, 200);
  const loginCookie = response.headers.get('set-cookie')?.split(';')[0] ?? '';
  assert.match(loginCookie, /^dg_login=[0-9a-f]{64}$/);
  return { ...(await response.json()), loginCookie };
}

async function completeLogin(flow, code) {
  const state = new URL(flow.url).searchParams.get('state');
  return postLogin({ url: `${flow.callbackUrl}?code=${code}&state=${state}` });
}

async function postLogin(body) {
  const response = await fetch(`${baseUrl}/api/login/complete`, {
    method: 'POST',
    headers: { origin: baseUrl, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: response.status, body: parsed, headers: response.headers };
}

async function panel(path, method = 'GET', body) {
  const headers = { cookie: `${SESSION_COOKIE}=${sessionToken}`, origin: baseUrl };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: response.status, text, body: parsed, headers: response.headers };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const value = server.address().port;
      server.close(() => resolve(value));
    });
  });
}

async function waitForGateway() {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/healthz`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('gateway did not become ready');
}

function onceExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) { resolve(); return; }
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, timeoutMs);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}
