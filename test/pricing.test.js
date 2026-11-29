import assert from 'node:assert/strict';
import test from 'node:test';

import { estimateUsageUsd, referencePrice } from '../src/pricing.js';

test('reference prices are returned only for known models', () => {
  assert.equal(referencePrice('deepseek-v4.1-flash').input, 0.02);
  assert.equal(referencePrice('deepai-cyber'), null);
  assert.equal(referencePrice('missing-model'), null);
});

test('usage estimates include input, output and cache rates', () => {
  const estimate = estimateUsageUsd({
    model: 'deepseek-v4.1-flash',
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_tokens: 1_000_000,
    cache_write_tokens: 0,
  });
  assert.ok(Math.abs(estimate - 1.035) < 1e-9);
});

test('unknown models have no estimated value', () => {
  assert.equal(estimateUsageUsd({ model: 'missing-model', input_tokens: 10 }), null);
});
