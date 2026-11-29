const REFERENCE_PRICES = Object.freeze({
  'glm-5.3-flash': { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: null },
  'deepseek-v4.1-flash': { input: 0.02, output: 1.0, cacheRead: 0.015, cacheWrite: null },
  'mimo-2.6-flash': { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: null },
  'solar-mini-4': { input: 0.05, output: 0.2, cacheRead: 0.005, cacheWrite: null },
  'gpt-6-luna': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  'mimo-2.6-pro': { input: 0.435, output: 0.87, cacheRead: 0.0036, cacheWrite: null },
  'gpt-6.1-sol': { input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 2.5 },
  'glm-5.3': { input: 0.079, output: 1.4, cacheRead: 0.078, cacheWrite: null },
  'kimi-k3': { input: 0.239, output: 10.8, cacheRead: 0.21, cacheWrite: null },
  'claude-opus-5-5': { input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 5.0 },
  'claude-fable-5-1': { input: 10.0, output: 50.0, cacheRead: 0.25, cacheWrite: 12.5 },
  'gpt-6-astra': { input: 10.0, output: 50.0, cacheRead: 1.0, cacheWrite: 12.5 },
  'deepai-cyber': null,
});

export function referencePrice(model) {
  return Object.hasOwn(REFERENCE_PRICES, model) ? REFERENCE_PRICES[model] : null;
}

export function estimateUsageUsd(usage) {
  const price = referencePrice(usage.model);
  if (price === null) return null;
  const million = 1_000_000;
  const inputTokens = Number(usage.input_tokens) || 0;
  const outputTokens = Number(usage.output_tokens) || 0;
  const cacheReadTokens = Number(usage.cache_read_tokens) || 0;
  const cacheWriteTokens = Number(usage.cache_write_tokens) || 0;
  const inputRate = price.input;
  const readRate = price.cacheRead ?? inputRate;
  const writeRate = price.cacheWrite ?? inputRate;
  return (inputTokens * inputRate + cacheReadTokens * readRate + cacheWriteTokens * writeRate + outputTokens * price.output) / million;
}
