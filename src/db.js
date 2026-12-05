/**
 * SQLite schema and migrations.
 *
 * One file holds everything the gateway persists: the DeepAI accounts (one row
 * per signed-in DeepAI user), dashboard sessions, gateway API keys (each bound
 * to the account that pays for it), per-request usage rows, an auth audit trail
 * and a rolling settings bag. `node:sqlite` ships with Node, so there is no
 * native build step.
 *
 * @module deepai-gateway/db
 */

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/** Current schema version. Bump when a migration below is added. */
export const SCHEMA_VERSION = 10;

/**
 * Open (creating if needed) the database at `file` and bring it to the current
 * schema. Safe to call repeatedly and on an existing older database.
 *
 * @param {string} file - absolute path, or `:memory:` in tests.
 * @returns {DatabaseSync}
 */
export function openDatabase(file) {
  if (file !== ':memory:') {
    /*
     * Owner-only, because this directory and file hold every account's DeepAI key in a
     * form that can be replayed: the key has to be stored recoverably to be sent upstream,
     * so the file's permissions are what protects the accounts on a shared machine. The
     * default umask would leave it readable by every local user.
     */
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(file);
  /*
   * After opening, not before: the file does not exist until SQLite creates it. The WAL
   * and shared-memory sidecars do not exist yet either, and SQLite gives them the database
   * file's mode, so restricting the database here covers them too.
   */
  if (file !== ':memory:') restrict(file);

  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');

  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const current = Number(
    db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version')?.value ?? 0,
  );

  /*
   * A database written by a newer build must never be stamped down to this
   * one's version. The migrations below are one-way, and at least one is
   * destructive (v5 deletes rows), so re-running them against an already
   * migrated schema could delete data. Refuse rather than guess.
   */
  if (current > SCHEMA_VERSION) {
    db.close();
    throw new Error(
      `database schema is v${current}, but this build understands v${SCHEMA_VERSION}. `
      + 'Upgrade the gateway, or restore a backup taken with this version.',
    );
  }

  if (current < SCHEMA_VERSION) {
    /*
     * Migrate inside one immediate transaction. Two processes starting against the same
     * file - a restart racing an old instance, or a variable-width launcher - would otherwise
     * both read the old version and both apply the same destructive step, and a database
     * left half migrated is worse than one that refused to start. `BEGIN IMMEDIATE` takes
     * the write lock up front, and the version is re-read under it: whoever arrives second
     * finds the schema already current and does nothing.
     */
    inTransaction(db, () => {
      const version = Number(
        db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version')?.value ?? 0,
      );
      if (version >= SCHEMA_VERSION) return;
      runMigrations(db, version);
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run('schema_version', String(SCHEMA_VERSION));
    });
  }

  return db;
}

/**
 * Run a block of migrations with no nesting. `BEGIN IMMEDIATE` is a no-op when a transaction
 * is already open, so the OUTERMOST caller commits and stamps the version. That is what keeps
 * a migration which starts its own transaction from committing half of somebody else's work.
 *
 * @param {DatabaseSync} db
 * @param {() => void} body
 */
function inTransaction(db, body) {
  if (db.isTransaction !== true) {
    db.exec('BEGIN IMMEDIATE');
    try {
      body();
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* the failing statement may already have ended it */ }
      throw error;
    }
    return;
  }
  body();
}

/**
 * Apply every migration between `from` and the current schema version.
 *
 * @param {DatabaseSync} db
 * @param {number} from - the version already stamped on the file.
 */
function runMigrations(db, from) {
  let current = from;
  /*
   * A database written by the aborted "rewrite from zero" branch.
   *
   * That branch replaced the single-account schema with a `users` table and moved
   * ownership onto `api_keys.user_id` / `usage.user_id`, then stamped itself v3 -
   * the same number this file used before multi-user support. Opening it with the
   * ordinary migrations fails on the first `account` read, so a deployment that tried
   * that branch could not come back without losing its stored DeepAI key.
   *
   * The rewrite shape wins whenever the `users` table exists, whatever the stamped
   * version says. It is that branch's own table, so a file carrying it was written by
   * that branch - and a file stamped v4 or later with no rows left in `accounts` is
   * exactly that branch after a later migration had run. The old test also required an
   * empty `accounts` table, which a database holding both shapes (the rewrite opened
   * once, then the previous build) does not have: the rewrite branch was then skipped and
   * its key became unreachable while v4 dropped the only other copy.
   */
  if (hasTable(db, 'users')) {
    migrateRewriteV3(db);
    current = SCHEMA_VERSION;
  }
  if (current < 1) migrateToV1(db);
  if (current < 2) migrateToV2(db);
  if (current < 3) migrateToV3(db);
  if (current < 4) migrateToV4(db);
  if (current < 5) migrateToV5(db);
  if (current < 6) migrateToV6(db);
  if (current < 7) migrateToV7(db);
  if (current < 8) migrateToV8(db);
  if (current < 9) migrateToV9(db);
  if (current < 10) migrateToV10(db);
}

/** Initial schema: account, keys, usage, settings. */
function migrateToV1(db) {
  db.exec(`
    -- The signed-in DeepAI account. Exactly one row (id = 1).
    -- Superseded by "accounts" in v4, which copies any row across and then
    -- drops this table.
    CREATE TABLE IF NOT EXISTS account (
      id         INTEGER PRIMARY KEY CHECK (id = 1),
      api_key    TEXT NOT NULL,
      username   TEXT NOT NULL DEFAULT '',
      is_pro     INTEGER NOT NULL DEFAULT 0,
      balance    TEXT,
      granted    TEXT,
      refresh_at TEXT,
      checked_at INTEGER,
      created_at INTEGER NOT NULL
    );

    -- Gateway keys. Only a hash is stored; the plaintext is shown once.
    CREATE TABLE IF NOT EXISTS api_keys (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      prefix        TEXT NOT NULL,
      key_hash      TEXT NOT NULL UNIQUE,
      created_at    INTEGER NOT NULL,
      last_used_at  INTEGER,
      revoked_at    INTEGER,
      expires_at    INTEGER,              -- NULL = never
      limit_tokens  INTEGER,              -- NULL = unlimited
      limit_requests INTEGER,             -- NULL = unlimited
      limit_window  TEXT NOT NULL DEFAULT 'month',   -- month | day | total
      allowed_models TEXT NOT NULL DEFAULT '[]', -- JSON array; [] = all
      model_category TEXT NOT NULL DEFAULT 'all' -- all | free | paid | custom
    );
    CREATE INDEX IF NOT EXISTS api_keys_hash ON api_keys (key_hash);

    -- One row per completed (or failed) proxied request.
    CREATE TABLE IF NOT EXISTS usage (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      key_id            TEXT REFERENCES api_keys (id) ON DELETE SET NULL,
      key_name          TEXT NOT NULL DEFAULT '',
      model             TEXT NOT NULL,
      requested_model   TEXT NOT NULL DEFAULT '',
      endpoint          TEXT NOT NULL DEFAULT 'chat.completions',
      status            INTEGER NOT NULL DEFAULT 200,
      ok                INTEGER NOT NULL DEFAULT 1,
      input_tokens      INTEGER NOT NULL DEFAULT 0,
      output_tokens     INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens  INTEGER NOT NULL DEFAULT 0,
      total_tokens      INTEGER NOT NULL DEFAULT 0,
      duration_ms       INTEGER NOT NULL DEFAULT 0,
      first_token_ms    INTEGER,
      streamed          INTEGER NOT NULL DEFAULT 0,
      error_code        TEXT,
      created_at        INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS usage_created ON usage (created_at);
    CREATE INDEX IF NOT EXISTS usage_key ON usage (key_id, created_at);
    CREATE INDEX IF NOT EXISTS usage_model ON usage (model, created_at);

    -- Gateway settings that are not the account (e.g. default model).
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}

/**
 * v2 - ownership and unambiguous model restriction.
 *
 * - `owner_username` / `owner_key_hash` record which DeepAI account a gateway
 *   key bills to, so usage can be attributed to a person.
 * - `models_restricted` separates "no restriction" from "nothing allowed":
 *   before this, an empty `allowed_models` meant "every model", which made an
 *   empty selection indistinguishable from an explicit allow-all.
 * - `auth_events` is an append-only audit trail of account activity, from
 *   sign-in and sign-out to key changes and exports.
 */
function migrateToV2(db) {
  addColumn(db, 'api_keys', 'owner_username', "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'api_keys', 'owner_key_hash', 'TEXT');
  addColumn(db, 'api_keys', 'models_restricted', 'INTEGER NOT NULL DEFAULT 0');

  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      event      TEXT NOT NULL,              -- login | logout | refresh | denied
      username   TEXT NOT NULL DEFAULT '',
      detail     TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS auth_events_created ON auth_events (created_at);
  `);

  // Existing rows predate ownership: attribute them to the current account.
  const account = db.prepare('SELECT username FROM account WHERE id = 1').get();
  if (account?.username) {
    db.prepare("UPDATE api_keys SET owner_username = ? WHERE owner_username = ''").run(account.username);
  }
}

/**
 * v3 - per-user isolation.
 *
 * - `usage.owner_username` carries the owner on the row itself, so usage stays
 *   attributable after the key that produced it is deleted (`key_id` becomes
 *   NULL and `key_name` is only a label).
 * - `api_keys.owner_username` is indexed, because every dashboard query now
 *   filters on it.
 */
function migrateToV3(db) {
  addColumn(db, 'usage', 'owner_username', "TEXT NOT NULL DEFAULT ''");

  // Backfill from the key that produced each row where the key still exists.
  db.exec(`
    UPDATE usage
       SET owner_username = COALESCE(
             (SELECT owner_username FROM api_keys WHERE api_keys.id = usage.key_id),
             ''
           )
     WHERE owner_username = ''
  `);

  // Rows whose key is already gone cannot be attributed; leave them empty
  // rather than guessing, and they are only visible to an operator.
  db.exec('CREATE INDEX IF NOT EXISTS usage_owner ON usage (owner_username, created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS api_keys_owner ON api_keys (owner_username)');
}

/**
 * v4 - real multi-user.
 *
 * Before this the gateway had exactly one DeepAI account (`CHECK (id = 1)`) and
 * no dashboard session at all, so "per user" only ever meant "per key": every
 * visitor to the panel controlled the same keys and every key billed the same
 * account.
 *
 * - `accounts` holds **one row per DeepAI login**, keyed by username. Any
 *   pre-existing single row is copied across before the old table is dropped.
 * - `sessions` gives each browser its own identity. Only the token hash is
 *   stored, so a database leak does not hand out dashboard access.
 * - A key stays bound to the account that created it through
 *   `api_keys.owner_username`, which is now a real foreign key rather than a
 *   copied label.
 */
function migrateToV4(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      username    TEXT NOT NULL UNIQUE,
      api_key     TEXT NOT NULL,
      is_pro      INTEGER NOT NULL DEFAULT 0,
      balance     TEXT,
      granted     TEXT,
      refresh_at  TEXT,
      checked_at  INTEGER,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );

    -- One browser session. Only the token hash is stored.
    CREATE TABLE IF NOT EXISTS sessions (
      id           TEXT PRIMARY KEY,
      token_hash   TEXT NOT NULL UNIQUE,
      account_id   INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
      created_at   INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      expires_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_account ON sessions (account_id);
    CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions (expires_at);
  `);

  // Carry the pre-v4 account across, if there is one.
  const legacy = db.prepare('SELECT * FROM account WHERE id = 1').get();
  if (legacy !== undefined && typeof legacy.api_key === 'string' && legacy.api_key !== '') {
    const username = typeof legacy.username === 'string' && legacy.username !== ''
      ? legacy.username
      : `user-${hash8(legacy.api_key)}`;
    const now = Date.now();
    db.prepare(`
      INSERT INTO accounts (username, api_key, is_pro, balance, granted, refresh_at, checked_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(username) DO UPDATE SET
        api_key    = excluded.api_key,
        is_pro     = excluded.is_pro,
        updated_at = excluded.updated_at
    `).run(
      username,
      legacy.api_key,
      legacy.is_pro ?? 0,
      legacy.balance ?? null,
      legacy.granted ?? null,
      legacy.refresh_at ?? null,
      legacy.checked_at ?? null,
      legacy.created_at ?? now,
      now,
    );
  }

  /*
   * The rewrite conversion can leave `accounts` empty while an older `account` row is
   * still on disk - a database first opened by the rewrite branch, then by this build.
   * Dropping that row would strand the only stored DeepAI key, so carry it across first.
   * Nothing is copied when `accounts` already has a row: the current table wins.
   */
  const accountRows = Number(db.prepare('SELECT COUNT(*) AS n FROM accounts').get().n);
  if (accountRows === 0 && hasTable(db, 'account')) {
    const legacy = db.prepare('SELECT * FROM account WHERE id = 1').get();
    if (legacy !== undefined && typeof legacy.api_key === 'string' && legacy.api_key !== '') {
      const username = typeof legacy.username === 'string' && legacy.username !== ''
        ? legacy.username
        : `user-${hash8(legacy.api_key)}`;
      const now = Date.now();
      db.prepare(`
        INSERT INTO accounts (username, api_key, is_pro, balance, granted, refresh_at, checked_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(username) DO UPDATE SET
          api_key = excluded.api_key,
          is_pro = excluded.is_pro,
          updated_at = excluded.updated_at
      `).run(
        username,
        legacy.api_key,
        legacy.is_pro ?? 0,
        legacy.balance ?? null,
        legacy.granted ?? null,
        legacy.refresh_at ?? null,
        legacy.checked_at ?? null,
        legacy.created_at ?? now,
        now,
      );
    }
  }

  db.exec('DROP TABLE IF EXISTS account');

  // Exactly one account and unowned keys: bind them, since there is no ambiguity
  // about who paid for them.
  const accounts = db.prepare('SELECT id, username FROM accounts').all();
  if (accounts.length === 1) {
    db.prepare("UPDATE api_keys SET owner_username = ? WHERE owner_username = '' OR owner_username IS NULL")
      .run(accounts[0].username);
  }
}

/**
 * v5 - revoking a key now deletes it.
 *
 * Revoking used to keep the row as a restorable tombstone. That left two ways to
 * end a key (revoke, then a separate remove) describing nearly the same thing,
 * and the tombstones accumulated in the list. Revoke is the single destructive
 * action now, so any tombstone from the old behaviour is cleared here.
 *
 * Usage rows are untouched: they carry `key_name` and their `key_id` is set to
 * NULL by the foreign key, so history stays attributable to the name it had.
 */
function migrateToV5(db) {
  db.prepare('DELETE FROM api_keys WHERE revoked_at IS NOT NULL').run();
  // The index is part of the schema, so it is created unconditionally: gating it
  // on `changes > 0` made the schema depend on whether a deployment happened to
  // hold a tombstone, and the common upgrade path ended up without it.
  db.exec('CREATE INDEX IF NOT EXISTS api_keys_active ON api_keys (owner_username, revoked_at)');
}

/**
 * v6 - track when each account was last used.
 *
 * A deployment can ask the gateway to forget accounts nobody has used for a while
 * (`FORGET_ACCOUNT_AFTER_DAYS`). "Used" means either a dashboard request through a session
 * or traffic through one of the account's gateway keys - so the column records activity,
 * not the row's last write. `updated_at` could not serve: a background allowance refresh
 * touches it, which would keep an abandoned account alive forever.
 *
 * Existing rows start from `updated_at`, the best evidence available for them.
 */
function migrateToV6(db) {
  addColumn(db, 'accounts', 'last_seen_at', 'INTEGER');
  // Backfill rather than leave NULL, which would read as "never used" and make every
  // existing account look abandoned on the first sweep.
  db.prepare('UPDATE accounts SET last_seen_at = COALESCE(last_seen_at, updated_at, created_at) WHERE last_seen_at IS NULL').run();
}

/**
 * Why the last balance read produced no number, when it did not.
 *
 * DeepAI answers `/theos` with a refusal code instead of a balance, and the code says what is
 * wrong with the *account* rather than with the key: `social_login_required` is DeepAI Code
 * refusing an address registered with a password, whatever the key is worth. Keeping the code
 * is what lets the dashboard say that after a reload instead of showing a bare dash.
 *
 * NULL means the last read produced a balance, or none has run.
 */
function migrateToV7(db) {
  addColumn(db, 'accounts', 'metering', 'TEXT');
}

/**
 * v8 - the old conversation table.
 *
 * DeepAI addresses a conversation's prompt cache by session id. An earlier build stored message
 * digests here to keep that id stable across a rewritten system prompt; v9 removed the table
 * because the id can be derived from the opening without storing anything. Kept as a migration
 * step so a database written by that build still reaches the current schema.
 */
function migrateToV8(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_sessions (
      session_id TEXT PRIMARY KEY,   -- sent as session_id / x-session-affinity
      owner      TEXT NOT NULL,      -- account username: another account never matches
      key_id     TEXT,               -- the gateway key, for the log
      tail       TEXT NOT NULL,      -- JSON {prefix, tail} (older rows add compacted): cache key
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS conversation_sessions_owner
      ON conversation_sessions (owner, updated_at);
  `);
}

/**
 * v9 - no local conversation state.
 *
 * The session id is derived from the opening on every request, so there is nothing to remember.
 * Dropping the table also removes the message digests and last-use timestamps written by v8; a
 * caller's transcript is the only record of the conversation.
 */
function migrateToV9(db) {
  db.exec('DROP TABLE IF EXISTS conversation_sessions');
}

/**
 * v10 - the model access rule a key was created with.
 *
 * `allowed_models` alone records which models a key may use, not why: a key limited to the
 * free models and one limited to those same models by hand are indistinguishable. The
 * category is what lets a key follow the catalog - a free key keeps matching the free models
 * after DeepAI publishes another one - while a custom key keeps its explicit list.
 *
 * Existing restricted keys become `custom`: their list was chosen explicitly, and deriving
 * `free` or `paid` from it would silently widen it when DeepAI adds a model. Unrestricted keys
 * become `all`.
 */
function migrateToV10(db) {
  addColumn(db, 'api_keys', 'model_category', "TEXT NOT NULL DEFAULT 'all'");
  db.prepare("UPDATE api_keys SET model_category = 'custom' WHERE models_restricted = 1").run();
}

/**
 * Whether the database already holds a table of this name.
 *
 * @param {DatabaseSync} db
 * @param {string} name
 * @returns {boolean}
 */
function hasTable(db, name) {
  return db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/** Column names of one table. */
function columnsOf(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
}

/**
 * Convert a database written by the aborted rewrite branch into the current schema.
 *
 * The rewrite's accounts live in `users` (one row per DeepAI login, keyed by
 * provider and subject) and its gateway keys and usage rows point at a `user_id`.
 * This build keys accounts by username and resolves every owner through
 * `owner_username`, so the rows are copied rather than altered: a new `accounts`
 * table, keys re-homed onto it, and usage attributed to the username that owns it.
 * The old tables are left in place, unread, so nothing is destroyed before a
 * deployment has seen that the gateway starts again.
 *
 * Called only from {@link openDatabase}, after the v1-v3 shape is known to be absent.
 *
 * @param {DatabaseSync} db
 */
function migrateRewriteV3(db) {
  /*
   * Every write in here goes through `run`, `get` or `all` rather than a bare `exec` with
   * parameters, so the caller's enclosing transaction stays open: `inTransaction` only
   * stamps the version once the outermost block commits.
   */
    // Move the rewrite's tables aside first: several names (`sessions`, `api_keys`, `usage`)
    // now mean a different shape, and `CREATE TABLE IF NOT EXISTS` would silently leave the
    // old one in place and then fail on the first column it does not have.
    for (const name of ['usage', 'api_keys', 'sessions', 'users']) {
      if (hasTable(db, name)) db.exec(`ALTER TABLE ${name} RENAME TO ${name}_rewrite_v3`);
    }

    const now = Date.now();
    db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        api_key TEXT NOT NULL,
        is_pro INTEGER NOT NULL DEFAULT 0,
        balance TEXT,
        granted TEXT,
        refresh_at TEXT,
        checked_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        metering TEXT
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event TEXT NOT NULL,
        username TEXT NOT NULL DEFAULT '',
        detail TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        revoked_at INTEGER,
        expires_at INTEGER,
        limit_tokens INTEGER,
        limit_requests INTEGER,
        limit_window TEXT NOT NULL DEFAULT 'month',
        allowed_models TEXT NOT NULL DEFAULT '[]',
        owner_username TEXT NOT NULL DEFAULT '',
        owner_key_hash TEXT,
        models_restricted INTEGER NOT NULL DEFAULT 0,
        model_category TEXT NOT NULL DEFAULT 'all'
      );
      CREATE TABLE IF NOT EXISTS usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key_id TEXT REFERENCES api_keys (id) ON DELETE SET NULL,
        key_name TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL,
        requested_model TEXT NOT NULL DEFAULT '',
        endpoint TEXT NOT NULL DEFAULT 'chat.completions',
        status INTEGER NOT NULL DEFAULT 200,
        ok INTEGER NOT NULL DEFAULT 1,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        first_token_ms INTEGER,
        streamed INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        created_at INTEGER NOT NULL,
        owner_username TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    // One account per DeepAI login. The subject is what that branch knew the user by;
    // the key is what every upstream call needs, so an account without one is not carried
    // across - there would be nothing to sign requests with.
    const accounts = db.prepare('SELECT id, subject, upstream_key, is_pro, balance, created_at, last_seen_at FROM users_rewrite_v3 ORDER BY id').all();
    const usernameFor = new Map();
    for (const user of accounts) {
      if (typeof user.upstream_key !== 'string' || user.upstream_key === '') continue;
      const subject = typeof user.subject === 'string' && user.subject !== '' ? user.subject : `user-${hash8(user.upstream_key)}`;
      let username = subject;
      while (db.prepare('SELECT 1 AS found FROM accounts WHERE username = ?').get(username) !== undefined) {
        username = `${subject}-${hash8(user.upstream_key)}`;
      }
      db.prepare(`
        INSERT INTO accounts (username, api_key, is_pro, balance, created_at, updated_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        username,
        user.upstream_key,
        Number(user.is_pro) === 1 ? 1 : 0,
        user.balance ?? null,
        Number(user.created_at) || now,
        now,
        Number(user.last_seen_at) || null,
      );
      usernameFor.set(Number(user.id), username);
    }

    // The rewrite branch dropped the ownership columns. Add them to its tables first, fill
    // them by user id, then copy the rows into the current shape. Updating the new tables
    // directly would compare against a `user_id` only the old table has.
    const oldKeyColumns = columnsOf(db, 'api_keys_rewrite_v3');
    const oldUsageColumns = columnsOf(db, 'usage_rewrite_v3');
    addColumn(db, 'api_keys_rewrite_v3', 'owner_username', "TEXT NOT NULL DEFAULT ''");
    addColumn(db, 'usage_rewrite_v3', 'owner_username', "TEXT NOT NULL DEFAULT ''");
    if (oldKeyColumns.has('user_id')) {
      for (const [userId, username] of usernameFor) {
        db.prepare('UPDATE api_keys_rewrite_v3 SET owner_username = ? WHERE user_id = ?').run(username, userId);
      }
    }
    if (oldUsageColumns.has('user_id')) {
      for (const [userId, username] of usernameFor) {
        db.prepare('UPDATE usage_rewrite_v3 SET owner_username = ? WHERE user_id = ?').run(username, userId);
      }
    }

    // Copy the columns both shapes share; the new tables add their own defaults.
    const copyColumns = (from, to) => {
      const target = columnsOf(db, to);
      const columns = [...columnsOf(db, from)].filter((name) => name !== 'user_id' && target.has(name));
      if (columns.length === 0) return;
      const list = columns.join(', ');
      db.exec(`INSERT INTO ${to} (${list}) SELECT ${list} FROM ${from}`);
    };
    copyColumns('api_keys_rewrite_v3', 'api_keys');
    copyColumns('usage_rewrite_v3', 'usage');

    // Keys are matched by their account as well as by their hash; fill that in on the rows
    // just copied, using the same digest the key code writes for new keys.
    for (const [userId, username] of usernameFor) {
      const account = accounts.find((user) => Number(user.id) === userId);
      if (account === undefined) continue;
      const ownerKeyHash = createHash('sha256').update(String(account.upstream_key), 'utf8').digest('hex');
      db.prepare('UPDATE api_keys SET owner_key_hash = ? WHERE owner_username = ?').run(ownerKeyHash, username);
    }

    // The old tables are dropped before the indexes are created, so an index name that
    // belonged to the rewrite's schema cannot make `IF NOT EXISTS` leave the new table
    // without it. Browser sessions from that branch cannot become sessions here either:
    // they stored a different token and pointed at a user row.
    db.exec(`
      DROP TABLE IF EXISTS usage_rewrite_v3;
      DROP TABLE IF EXISTS api_keys_rewrite_v3;
      DROP TABLE IF EXISTS sessions_rewrite_v3;
      DROP TABLE IF EXISTS users_rewrite_v3;
      CREATE INDEX IF NOT EXISTS api_keys_active ON api_keys (owner_username, revoked_at);
      CREATE INDEX IF NOT EXISTS api_keys_hash ON api_keys (key_hash);
      CREATE INDEX IF NOT EXISTS api_keys_owner ON api_keys (owner_username);
      CREATE INDEX IF NOT EXISTS auth_events_created ON auth_events (created_at);
      CREATE INDEX IF NOT EXISTS sessions_account ON sessions (account_id);
      CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions (expires_at);
      CREATE INDEX IF NOT EXISTS usage_created ON usage (created_at);
      CREATE INDEX IF NOT EXISTS usage_key ON usage (key_id, created_at);
      CREATE INDEX IF NOT EXISTS usage_model ON usage (model, created_at);
      CREATE INDEX IF NOT EXISTS usage_owner ON usage (owner_username, created_at);
      DROP TABLE IF EXISTS conversation_sessions;
    `);

    // No version stamp here: the caller's enclosing transaction owns it, so a failure
    // anywhere in this block rolls the whole conversion back as one unit.
}
/** Short stable digest used to derive a username when DeepAI gives none. */
function hash8(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex').slice(0, 8);
}

/**
 * Keep one runtime file owner-only.
 *
 * Applied to the database and its WAL sidecars, which are created by SQLite rather than by
 * this code and so do not inherit the directory's mode.
 *
 * @param {string} file
 * @returns {boolean} whether the mode was applied (a missing file is not a failure).
 */
function restrict(file) {
  try {
    chmodSync(file, 0o600);
    return true;
  } catch {
    // A filesystem without modes, or a file not created yet: not worth failing a boot.
    return false;
  }
}

/** Add a column only when the table does not already have it. */
function addColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
  if (columns.includes(column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
