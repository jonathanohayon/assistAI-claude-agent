import assert from 'node:assert/strict';

import { GEMINI_RATES, RATES, XAI_USD_PER_MINUTE, computeCallCostUsd, computeRealtimeCostUsd } from '../src/pricing.js';

// Pins EVERY row of the rate tables (every model x every field, exact values).
// Any change here must be deliberate: update the published-price source and date
// in src/pricing.ts and this table together.
assert.deepEqual(RATES, {
  'gpt-realtime-2': { audioIn: 32, audioOut: 64, textIn: 4, textOut: 24, cachedIn: 0.4 },
  'gpt-realtime-2.1': { audioIn: 32, audioOut: 64, textIn: 4, textOut: 24, cachedIn: 0.4 },
  'gpt-realtime-2.1-mini': { audioIn: 10, audioOut: 20, textIn: 0.6, textOut: 2.4, cachedIn: 0.3 },
  'gpt-realtime-1.5': { audioIn: 32, audioOut: 64, textIn: 4, textOut: 16, cachedIn: 0.4 },
  'gpt-realtime-mini': { audioIn: 10, audioOut: 20, textIn: 0.6, textOut: 2.4, cachedIn: 0.3 },
});
assert.deepEqual(GEMINI_RATES, {
  'gemini-3.8-live': { audioIn: 3, textIn: 0.75, audioOut: 12, textOut: 4.5 },
  'gemini-4-live': { audioIn: 3, textIn: 0.75, audioOut: 12, textOut: 4.5 },
});
assert.equal(XAI_USD_PER_MINUTE, 0.08);

// Copy of main's OpenAI table before the 2026-12-08 correction, to prove that
// every other model's cost is unchanged.
const MAIN_RATES = {
  'gpt-realtime-2': { audioIn: 32, audioOut: 64, textIn: 4, textOut: 24, cachedIn: 0.4 },
  'gpt-realtime-2.1': { audioIn: 32, audioOut: 64, textIn: 4, textOut: 24, cachedIn: 0.4 },
  'gpt-realtime-2.1-mini': { audioIn: 10, audioOut: 20, textIn: 0.6, textOut: 2.4, cachedIn: 0.3 },
  'gpt-realtime-1.5': { audioIn: 32, audioOut: 64, textIn: 4, textOut: 24, cachedIn: 0.4 },
  'gpt-realtime-mini': { audioIn: 12.8, audioOut: 25.6, textIn: 1.6, textOut: 9.6, cachedIn: 0.16 },
} as const;

// Same formula as main's computeRealtimeCostUsd, applied to main's table.
function mainCost(b: typeof breakdown, model: keyof typeof MAIN_RATES): number {
  const r = MAIN_RATES[model];
  const cachedTotal = b.inCachedAudio + b.inCachedText;
  const nonCachedAudioIn = Math.max(0, b.inAudio - b.inCachedAudio);
  const nonCachedTextIn = Math.max(0, b.inText - b.inCachedText);
  return (
    (nonCachedAudioIn * r.audioIn +
      nonCachedTextIn * r.textIn +
      cachedTotal * r.cachedIn +
      b.outAudio * r.audioOut +
      b.outText * r.textOut) /
    1_000_000
  );
}

// Fixed breakdown: 80k non-cached audio in, 20k non-cached text in, 50k cached
// (20k audio + 30k text), 80k audio out, 10k text out.
const breakdown = {
  inAudio: 100_000,
  inText: 50_000,
  inCachedAudio: 20_000,
  inCachedText: 30_000,
  outAudio: 80_000,
  outText: 10_000,
};

const close = (actual: number, expected: number, label: string) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} !== ${expected}`);

// gpt-realtime-1.5 by hand: 80k*32 + 20k*4 + 50k*0.4 + 80k*64 + 10k*16
// = 2.56 + 0.08 + 0.02 + 5.12 + 0.16 = 7.94 USD (main: text out 24 -> 8.02)
close(computeRealtimeCostUsd(breakdown, 'gpt-realtime-1.5'), 7.94, 'gpt-realtime-1.5');
close(mainCost(breakdown, 'gpt-realtime-1.5'), 8.02, 'main gpt-realtime-1.5');
close(
  computeCallCostUsd({ provider: 'openai', model: 'gpt-realtime-1.5', tokens: breakdown, sessionSeconds: 60 }).costUsd,
  7.94,
  'call gpt-realtime-1.5',
);

// gpt-realtime-mini by hand: 80k*10 + 20k*0.6 + 50k*0.3 + 80k*20 + 10k*2.4
// = 0.8 + 0.012 + 0.015 + 1.6 + 0.024 = 2.451 USD
close(computeRealtimeCostUsd(breakdown, 'gpt-realtime-mini'), 2.451, 'gpt-realtime-mini');
close(
  computeCallCostUsd({ provider: 'openai', model: 'gpt-realtime-mini', tokens: breakdown, sessionSeconds: 60 }).costUsd,
  2.451,
  'call gpt-realtime-mini',
);

// Every OTHER model: byte-identical to main on the same breakdown.
for (const model of ['gpt-realtime-2', 'gpt-realtime-2.1', 'gpt-realtime-2.1-mini'] as const) {
  assert.equal(computeRealtimeCostUsd(breakdown, model), mainCost(breakdown, model), model);
  assert.deepEqual(
    computeCallCostUsd({ provider: 'openai', model, tokens: breakdown, sessionSeconds: 60 }),
    { costUsd: mainCost(breakdown, model), pricing: 'tokens' },
    `call ${model}`,
  );
}
// Unknown model still falls back to the gpt-realtime-2 rates (the default).
assert.equal(computeRealtimeCostUsd(breakdown, 'some-future-model'), mainCost(breakdown, 'gpt-realtime-2'));
// Gemini and xAI unchanged (main values on the same breakdown).
assert.deepEqual(
  computeCallCostUsd({ provider: 'gemini', model: 'gemini-3.8-live', tokens: breakdown, sessionSeconds: 60 }),
  { costUsd: 1.3425, pricing: 'tokens' }, // 100k*3 + 50k*0.75 + 80k*12 + 10k*4.5 per 1M
);
// Gemini 4 Live (the default model since voice v2): « Token pricing stays the same » as 3.8.
assert.deepEqual(
  computeCallCostUsd({ provider: 'gemini', model: 'gemini-4-live', tokens: breakdown, sessionSeconds: 60 }),
  { costUsd: 1.3425, pricing: 'tokens' },
);
assert.deepEqual(
  computeCallCostUsd({ provider: 'xai', model: 'grok-voice-3.0', tokens: breakdown, sessionSeconds: 90 }),
  { costUsd: 0.12, pricing: 'per_minute' },
);

console.log('ALL PRICING ROW TESTS PASSED');
