import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, pruneUsage } from '../src/db.js';

test('usage rows are capped by count after the time window', () => {
  const db = openDatabase(':memory:');
  try {
    const insert = db.prepare(`INSERT INTO usage
      (user_id, endpoint, model, status, ok, created_at)
      VALUES (1, 'chat', 'stub', 200, 1, ?)`);
    const now = Date.now();
    db.exec('BEGIN');
    for (let index = 0; index < 1205; index += 1) insert.run(now - index);
    db.exec('COMMIT');
    const removed = pruneUsage(db, 0, 1000, now);
    assert.equal(removed, 205);
    const count = Number(db.prepare('SELECT COUNT(*) AS n FROM usage').get().n);
    assert.equal(count, 1000);
    const oldest = db.prepare('SELECT MIN(id) AS id FROM usage').get().id;
    assert.equal(Number(oldest), 206);
  } finally {
    db.close();
  }
});

test('version one users survive the schema migration', () => {
  const directory = mkdtempSync(join(tmpdir(), 'deepai-gateway-db-'));
  const file = join(directory, 'gateway.db');
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta (key, value) VALUES ('schema_version', '1');
    CREATE TABLE users (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      provider       TEXT NOT NULL CHECK (provider IN ('google', 'apple')),
      subject        TEXT NOT NULL,
      email          TEXT NOT NULL,
      email_verified INTEGER NOT NULL DEFAULT 1,
      name           TEXT,
      created_at     INTEGER NOT NULL,
      last_seen_at   INTEGER NOT NULL,
      UNIQUE (provider, subject)
    );
    CREATE TABLE sessions (
      token_hash   TEXT PRIMARY KEY,
      user_id      INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      created_at   INTEGER NOT NULL,
      expires_at   INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    );
    CREATE TABLE oauth_state (
      state_hash TEXT PRIMARY KEY,
      provider   TEXT NOT NULL CHECK (provider IN ('google', 'apple')),
      verifier   TEXT,
      nonce      TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    INSERT INTO users (provider, subject, email, email_verified, name, created_at, last_seen_at)
      VALUES ('google', 'subject-1', 'old@example.com', 1, 'Old User', 1, 1);
    INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at)
      VALUES ('session-hash', 1, 1, 9999999999999, 1);
    INSERT INTO oauth_state (state_hash, provider, nonce, created_at)
      VALUES ('state-hash', 'google', 'nonce', 1);
  `);
  legacy.close();
  const db = openDatabase(file);
  try {
    const version = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value;
    assert.equal(version, '2');
    const columns = db.prepare('PRAGMA table_info(users)').all().map((column) => column.name);
    assert.deepEqual(columns, ['id', 'provider', 'subject', 'email', 'created_at', 'last_seen_at']);
    const account = db.prepare('SELECT provider, email FROM users WHERE id = 1').get();
    assert.equal(account.provider, 'google');
    assert.equal(account.email, 'old@example.com');
    const session = db.prepare(`SELECT u.email FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = 'session-hash'`).get();
    assert.equal(session.email, 'old@example.com');
    const oauthTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'oauth_state'").get();
    assert.equal(oauthTable, undefined);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
