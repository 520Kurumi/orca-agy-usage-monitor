// Estimated USD per 1M tokens pricing table & metric calculations (speed, cache hit, cost).

/**
 * Default USD per 1M token pricing (estimated list pricing).
 * Users can override any model in plugin setting `customPricing`.
 */
export const DEFAULT_PRICING = [
  // Gemini 4 / 3 / 2.5 Pro-tier
  { pattern: /^gemini-4-neon/i, input: 1.25, output: 10.0, cacheRead: 0.3125, cacheWrite: 1.5625 },
  { pattern: /^gemini-4-hydrogen/i, input: 1.25, output: 10.0, cacheRead: 0.3125, cacheWrite: 1.5625 },
  { pattern: /^gemini-4-carbon/i, input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0.375 },
  { pattern: /^gemini-3(\.\d+)?-pro/i, input: 1.25, output: 10.0, cacheRead: 0.3125, cacheWrite: 1.5625 },
  { pattern: /^gemini-3(\.\d+)?-flash/i, input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0.375 },
  { pattern: /^gemini-2\.5-pro/i, input: 1.25, output: 10.0, cacheRead: 0.3125, cacheWrite: 1.5625 },
  { pattern: /^gemini-2\.5-flash-lite/i, input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.125 },
  { pattern: /^gemini-2\.5-flash/i, input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0.375 },
  { pattern: /^gemini-2\.0-flash/i, input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.125 },
  { pattern: /^gemini/i, input: 1.25, output: 10.0, cacheRead: 0.3125, cacheWrite: 1.5625 },

  // Claude Opus / Sonnet / Haiku
  { pattern: /claude-opus-5|claude-opus-4-6|claude-opus-4-5/i, input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  { pattern: /claude-opus/i, input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  { pattern: /claude-sonnet/i, input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  { pattern: /claude-haiku-4|claude-haiku-5/i, input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 },
  { pattern: /claude-haiku/i, input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite: 1.0 },
  { pattern: /claude/i, input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },

  // OpenAI / GPT fallback
  { pattern: /gpt-5|o3|o4/i, input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 2.0 },
  { pattern: /gpt-4o-mini/i, input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
  { pattern: /gpt-4o/i, input: 2.5, output: 10.0, cacheRead: 1.25, cacheWrite: 2.5 }
];

export function parseCustomPricing(raw) {
  if (!raw || typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const clean = {};
    for (const [model, rates] of Object.entries(parsed)) {
      if (!rates || typeof rates !== "object") continue;
      const input = Number(rates.input);
      const output = Number(rates.output);
      if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) continue;
      const cacheRead = Number.isFinite(Number(rates.cacheRead)) ? Math.max(0, Number(rates.cacheRead)) : input * 0.25;
      const cacheWrite = Number.isFinite(Number(rates.cacheWrite)) ? Math.max(0, Number(rates.cacheWrite)) : input * 1.25;
      clean[model.toLowerCase()] = { input, output, cacheRead, cacheWrite };
    }
    return clean;
  } catch {
    return {};
  }
}

export function lookupPricing(actualModel, requestedModel, customMap = {}) {
  const candidates = [actualModel, requestedModel].filter(Boolean).map((s) => s.toLowerCase().trim());
  for (const key of candidates) {
    if (customMap[key]) return customMap[key];
    for (const [k, v] of Object.entries(customMap)) {
      if (key.includes(k)) return v;
    }
  }
  for (const key of candidates) {
    for (const entry of DEFAULT_PRICING) {
      if (entry.pattern.test(key)) return entry;
    }
  }
  return null;
}

export function estimateCostUsd(row, customMap = {}) {
  const rates = lookupPricing(row.actualModel, row.requestedModel, customMap);
  if (!rates) return { cost: 0, priced: false };
  const input = Math.max(0, row.input || 0);
  const output = Math.max(0, row.output || 0);
  const cacheRead = Math.max(0, row.cacheRead || 0);
  const cacheWrite = Math.max(0, row.cacheWrite || 0);
  const cost =
    (input * rates.input +
      output * rates.output +
      cacheRead * rates.cacheRead +
      cacheWrite * rates.cacheWrite) /
    1_000_000;
  return { cost, priced: true };
}

export function totalPromptTokens(row) {
  return Math.max(0, row.input || 0) + Math.max(0, row.cacheRead || 0) + Math.max(0, row.cacheWrite || 0);
}

/**
 * Cache hit rate as a percentage (0..100), or null when no prompt tokens exist.
 */
export function calcCacheHitRate(row) {
  const prompt = totalPromptTokens(row);
  if (prompt <= 0) return null;
  const read = Math.max(0, row.cacheRead || 0);
  if (read <= 0) return 0;
  return Number(((read / prompt) * 100).toFixed(1));
}

/**
 * Calculate output speed (tokens/s) with spike protection for tiny single-chunk bursts.
 * Returns `{ speed: number | null, estimatedFloor: boolean }`.
 */
export function calcOutputSpeed(row) {
  if (row.status === "failed" || row.status === "canceled" || row.status === "active") {
    return { speed: null, estimatedFloor: false };
  }
  const out = Math.max(0, row.output || 0);
  if (out <= 0) return { speed: null, estimatedFloor: false };

  const streamMs = Math.max(0, row.streamMs || 0);
  const ttftMs = Math.max(0, row.ttftMs || 0);
  const totalMs = Math.max(0, row.durationMs || ttftMs + streamMs);

  // Use streaming window when it's at least 100ms, plausible (<= 10000 tok/s),
  // and not a tiny buffered flush after a long TTFT.
  const heldShort = streamMs < 1000 && ttftMs > 4 * streamMs;
  if (streamMs >= 100 && !heldShort) {
    const rate = out / (streamMs / 1000);
    if (rate > 0 && rate <= 10000) {
      return { speed: Number(rate.toFixed(1)), estimatedFloor: false };
    }
  }

  // Fallback to whole-request floor speed when total duration is meaningful.
  if (totalMs >= 500) {
    const floorRate = out / (totalMs / 1000);
    if (floorRate > 0 && floorRate <= 10000) {
      return { speed: Number(floorRate.toFixed(1)), estimatedFloor: true };
    }
  }

  return { speed: null, estimatedFloor: false };
}
