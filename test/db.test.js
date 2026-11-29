import { test } from 'node:test';
import assert from 'node:assert/strict';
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
