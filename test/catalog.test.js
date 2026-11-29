import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Catalog, CatalogUnavailable } from '../src/upstream/catalog.js';

const logger = { info() {}, warn() {} };

test('catalog reads with a signed-in account key', async () => {
  const seen = [];
  const catalog = new Catalog({
    keys: [],
    fallbackKey: () => 'account-key',
    logger,
    fetchImpl: async (url, init) => {
      seen.push({ url, key: init.headers['Api-Key'] });
      return new Response(JSON.stringify({ models: [
        { id: 'account-model', name: 'Account Model', premier: false, contextWindow: 64000, maxTokens: 8192 },
      ] }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  try {
    const models = await catalog.ensure();
    assert.equal(seen.length, 1);
    assert.equal(seen[0].key, 'account-key');
    assert.equal(seen[0].url, 'https://api.deepai.org/deepai_code/models');
    assert.equal(models[0].id, 'account-model');
    assert.equal(catalog.snapshot().length, 1);
  } finally {
    catalog.stop();
  }
});

test('catalog explains that it has no key yet', async () => {
  const catalog = new Catalog({ keys: [], logger });
  try {
    await assert.rejects(catalog.ensure(), (error) => {
      assert.ok(error instanceof CatalogUnavailable);
      assert.equal(error.code, 'no_upstream_key');
      return true;
    });
  } finally {
    catalog.stop();
  }
});