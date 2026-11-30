import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { modelPrice, orderedModels, renderModelsView } from '../src/web/models-page.js';

const messages = JSON.parse(readFileSync(new URL('../public/locales/en.json', import.meta.url), 'utf8'));
const text = (key) => messages[key] ?? key;

const models = [
  { id: 'paid-expensive', name: 'Paid Expensive', premier: true, theosPerRequest: '30', input: ['text'], context_window: 1000, maxTokens: 100 },
  { id: 'free-b', name: 'Free B', premier: false, theosPerRequest: '0', input: ['text'], context_window: 1000, maxTokens: 100 },
  { id: 'paid-cheap', name: 'Paid Cheap', premier: true, theosPerRequest: '2', input: ['text'], context_window: 1000, maxTokens: 100 },
  { id: 'paid-unknown', name: 'Paid Unknown', premier: true, input: ['text'], context_window: 1000, maxTokens: 100 },
  { id: 'free-a', name: 'Free A', premier: false, theosPerRequest: '0', input: ['text'], context_window: 1000, maxTokens: 100 },
];

test('prices stay unknown when the catalogue has no value', () => {
  assert.equal(modelPrice({ theosPerRequest: null }), null);
  assert.equal(modelPrice({ theosPerRequest: '' }), null);
  assert.equal(modelPrice({ theosPerRequest: '0' }), 0);
});

test('models sort free first, then paid from cheapest', () => {
  assert.deepEqual(orderedModels(models).map((model) => model.id), [
    'free-a', 'free-b', 'paid-cheap', 'paid-expensive', 'paid-unknown',
  ]);
});

test('the models view escapes names and only shows usage when signed in', () => {
  const catalogue = [{ ...models[0], name: '<script>alert(1)</script>' }];
  const anonymous = renderModelsView({ models: catalogue, locale: 'en', text, signedIn: false, usage: null });
  assert.doesNotMatch(anonymous, /<script>alert/);
  assert.match(anonymous, /&lt;script&gt;alert/);
  assert.doesNotMatch(anonymous, />Used</);
  const signedIn = renderModelsView({ models: catalogue, locale: 'en', text, signedIn: true, usage: { 'paid-expensive': 12 } });
  assert.match(signedIn, />Used</);
  assert.match(signedIn, />12</);
});