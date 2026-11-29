import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const SCHEMA_VERSION = 1;

const statements = new WeakMap();

export function stmt(db, sql) {
  let cache = statements.get(db);
  if (cache === undefined) {
    cache = new Map();
    statements.set(db, cache);
  }
  let prepared = cache.get(sql);
  if (prepared === undefined) {
    prepared = db.prepare(sql);
    cache.set(sql, prepared);
  }
  return prepared;
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
    }
    throw error;
  }
}

export function openDatabase(file) {
  const memory = file === ':memory:';
  if (!memory) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(file);
  if (!memory) restrict(file);

  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA temp_store = MEMORY');
  db.exec('PRAGMA cache_size = -4000');
  db.exec('PRAGMA mmap_size = 0');
  db.exec('PRAGMA journal_size_limit = 4194304');
  db.exec('PRAGMA wal_autocheckpoint = 1000');

  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const current = Number(stmt(db, 'SELECT value FROM meta WHERE key = ?').get('schema_version')?.value ?? 0);
  if (current > SCHEMA_VERSION) {
    db.close();
    throw new Error(
      `database schema is v${current}, this build understands v${SCHEMA_VERSION}. `
      + 'This gateway stores a fresh, different schema; point DATABASE at a new file or restore a backup.',
    );
  }
  if (current < 1) {
    createSchema(db);
    stmt(db, 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('schema_version', String(SCHEMA_VERSION));
  }
  if (!memory) restrict(file);
  return db;
}

function restrict(file) {
  for (const name of [file, `${file}-wal`, `${file}-shm`]) {
    try {
      chmodSync(name, 0o600);
    } catch {
    }
  }
}

function createSchema(db) {
  db.exec(`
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

    CREATE INDEX users_email ON users (email);

    CREATE TABLE sessions (
      token_hash   TEXT PRIMARY KEY,
      user_id      INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      created_at   INTEGER NOT NULL,
      expires_at   INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    );

    CREATE INDEX sessions_user ON sessions (user_id);
    CREATE INDEX sessions_expiry ON sessions (expires_at);

    CREATE TABLE api_keys (
      id              TEXT PRIMARY KEY,
      user_id         INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      name            TEXT NOT NULL,
      prefix          TEXT NOT NULL,
      key_hash        TEXT NOT NULL UNIQUE,
      created_at      INTEGER NOT NULL,
      last_used_at    INTEGER,
      expires_at      INTEGER,
      limit_window    TEXT NOT NULL DEFAULT 'unlimited'
                      CHECK (limit_window IN ('hour', 'day', 'month', 'total', 'unlimited')),
      limit_requests  INTEGER,
      limit_tokens    INTEGER,
      models_restricted INTEGER NOT NULL DEFAULT 0,
      allowed_models  TEXT NOT NULL DEFAULT '[]'
    );

    CREATE INDEX api_keys_user ON api_keys (user_id);

    CREATE TABLE usage (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id            INTEGER NOT NULL,
      key_id             TEXT,
      key_name           TEXT NOT NULL DEFAULT '',
      endpoint           TEXT NOT NULL,
      model              TEXT NOT NULL,
      streamed           INTEGER NOT NULL DEFAULT 0,
      status             INTEGER NOT NULL,
      ok                 INTEGER NOT NULL,
      error_code         TEXT,
      input_tokens       INTEGER NOT NULL DEFAULT 0,
      output_tokens      INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens   INTEGER NOT NULL DEFAULT 0,
      total_tokens       INTEGER NOT NULL DEFAULT 0,
      credits_milli      INTEGER NOT NULL DEFAULT 0,
      duration_ms        INTEGER NOT NULL DEFAULT 0,
      first_token_ms     INTEGER,
      created_at         INTEGER NOT NULL
    );

    CREATE INDEX usage_user_time ON usage (user_id, created_at);
    CREATE INDEX usage_key_time ON usage (key_id, created_at);
    CREATE INDEX usage_time ON usage (created_at);

    CREATE TABLE oauth_state (
      state_hash TEXT PRIMARY KEY,
      provider   TEXT NOT NULL CHECK (provider IN ('google', 'apple')),
      verifier   TEXT,
      nonce      TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX oauth_state_time ON oauth_state (created_at);
  `);
}

export function getMeta(db, key) {
  return stmt(db, 'SELECT value FROM meta WHERE key = ?').get(key)?.value;
}

export function setMeta(db, key, value) {
  stmt(db, 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

export function pruneExpired(db, now = Date.now()) {
  const sessions = stmt(db, 'DELETE FROM sessions WHERE expires_at <= ?').run(now).changes;
  const states = stmt(db, 'DELETE FROM oauth_state WHERE created_at <= ?').run(now - 15 * 60_000).changes;
  return { sessions: Number(sessions), states: Number(states) };
}

export function pruneUsage(db, days, maxRows = 0, now = Date.now()) {
  let total = 0;
  if (Number.isFinite(days) && days > 0) {
    const cutoff = now - days * 86_400_000;
    const remove = stmt(db,
      'DELETE FROM usage WHERE id IN (SELECT id FROM usage WHERE created_at < ? LIMIT 1000)',
    );
    for (let batch = 0; batch < 50; batch += 1) {
      const changes = Number(remove.run(cutoff).changes);
      total += changes;
      if (changes < 1000) break;
    }
  }
  if (Number.isFinite(maxRows) && maxRows > 0) {
    const count = stmt(db, 'SELECT COUNT(*) AS n FROM usage');
    const remove = stmt(db,
      'DELETE FROM usage WHERE id IN (SELECT id FROM usage ORDER BY id ASC LIMIT ?)',
    );
    let excess = Math.max(0, Number(count.get()?.n ?? 0) - maxRows);
    for (let batch = 0; batch < 100 && excess > 0; batch += 1) {
      const changes = Number(remove.run(Math.min(1000, excess)).changes);
      if (changes === 0) break;
      total += changes;
      excess -= changes;
    }
  }
  return total;
}

export function optimize(db) {
  try {
    db.exec('PRAGMA optimize');
  } catch {
  }
}
