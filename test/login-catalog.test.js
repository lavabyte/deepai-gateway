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

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ACCOUNT_EMAIL = 'fresh@example.com';
const FRESH_KEY = 'fresh-account-key';

let stub;
let gateway;
let workdir;
let baseUrl;
let staleSession;
let modelsKeys = [];

describe('sign-in unlocks the model catalogue', () => {
  before(async () => {
    stub = createServer(stubHandler);
    await listen(stub);
    const upstreamPort = stub.address().port;
    workdir = mkdtempSync(join(tmpdir(), 'deepai-gateway-login-catalog-'));
    const dbPath = join(workdir, 'gateway.db');
    const port = await freePort();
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
        DEEPAI_API_KEYS: '',
        AUTH_ALLOWED_EMAILS: ACCOUNT_EMAIL,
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
      VALUES ('deepai', ?, ?, ?, ?, NULL, 0)`).run(ACCOUNT_EMAIL, ACCOUNT_EMAIL, now, now);
    staleSession = createSession(db, Number(result.lastInsertRowid), 3_600_000).token;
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

  test('a stale signed-in session is told to sign in again, then models load', async () => {
    const waiting = await fetch(`${baseUrl}/api/panel/models`);
    assert.equal(waiting.status, 503);
    assert.equal((await waiting.json()).error.code, 'catalog_not_ready');

    const before = await fetch(`${baseUrl}/api/session`, { headers: { cookie: `dg_session=${staleSession}` } });
    const beforeBody = await before.json();
    assert.equal(beforeBody.signedIn, true);
    assert.equal(beforeBody.user.hasUpstreamKey, false);

    const staleModels = await fetch(`${baseUrl}/api/panel/models`, { headers: { cookie: `dg_session=${staleSession}` } });
    assert.equal(staleModels.status, 503);
    assert.equal((await staleModels.json()).error.code, 'catalog_signin_required');

    const flow = await startLogin(staleSession);
    const state = new URL(flow.url).searchParams.get('state');
    const completed = await fetch(`${baseUrl}/api/login/complete`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `dg_session=${staleSession}; ${flow.loginCookie}`,
      },
      body: JSON.stringify({ url: `http://127.0.0.1:${new URL(baseUrl).port}/callback?code=fresh-code&state=${state}` }),
    });
    assert.equal(completed.status, 200);
    const completedBody = await completed.json();
    assert.equal(completedBody.user.hasUpstreamKey, true);

    const cookies = responseCookies(completed);
    const sessionCookie = cookies.find((cookie) => cookie.startsWith('dg_session='));
    assert.ok(sessionCookie);

    const models = await fetch(`${baseUrl}/api/panel/models`, { headers: { cookie: sessionCookie } });
    assert.equal(models.status, 200);
    const body = await models.json();
    assert.ok(body.models.some((model) => model.id === 'fresh-chat'));
    assert.ok(modelsKeys.includes(FRESH_KEY));

    const recovered = await fetch(`${baseUrl}/api/panel/models`, { headers: { cookie: `dg_session=${staleSession}` } });
    assert.equal(recovered.status, 200);
  });
});

async function startLogin(session) {
  const response = await fetch(`${baseUrl}/login?json=1`, {
    headers: { cookie: `dg_session=${session}` },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  const loginCookie = responseCookies(response)
    .find((cookie) => cookie.startsWith('dg_login='));
  assert.ok(loginCookie);
  return { ...body, loginCookie };
}

function responseCookies(response) {
  const values = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') ?? ''];
  return values.map((value) => value.split(';')[0]).filter(Boolean);
}

async function stubHandler(req, res) {
  if (req.url === '/deepai_code/desktop_auth/exchange/' && req.method === 'POST') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    res.setHeader('content-type', 'application/json');
    if (body.code !== 'fresh-code') {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: 'bad code' }));
      return;
    }
    res.end(JSON.stringify({ api_key: FRESH_KEY, username: ACCOUNT_EMAIL, is_pro: false }));
    return;
  }
  if (req.url === '/deepai_code/theos') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ balance: '100', granted: '100', refresh_at: '2027-01-01T00:00:00.000Z', enabled: true }));
    return;
  }
  if (req.url === '/deepai_code/models') {
    const key = req.headers['api-key'];
    modelsKeys.push(key);
    res.setHeader('content-type', 'application/json');
    if (key !== FRESH_KEY) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: { code: 'auth_required' } }));
      return;
    }
    res.end(JSON.stringify({ models: [{
      id: 'fresh-chat',
      name: 'Fresh Chat',
      reasoning: false,
      input: ['text'],
      contextWindow: 128000,
      maxTokens: 4096,
      theosPerRequest: 0,
      premier: false,
    }] }));
    return;
  }
  res.statusCode = 404;
  res.end('{}');
}

async function waitForGateway() {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/healthz`);
      if (response.ok) return;
    } catch {
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('gateway did not start');
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function onceExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}
