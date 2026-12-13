// The worker's default OpenAI model comes from tamara-voice's resolver, not
// from a typed id: the neutral fallback config (config not loaded) runs the
// offered latest model, which is not on the retirement list. A throwing
// resolver falls back to tamara-voice's legacy default and logs ONE warn.
// The normal path is unchanged: a loaded config keeps the model the web sent,
// and a failover for a default-marker account still runs the offered latest.
// Mock data only; no OpenAI call.
// Run with:  npx tsx tests/default-realtime-model.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { LEGACY_DEFAULT_OPENAI_MODEL, offeredModels } from 'tamara-voice/catalogue';

// Production sets neither: the code defaults run.
delete process.env['REALTIME_MODEL'];
delete process.env['REALTIME_TRANSCRIPTION_MODEL'];
process.env['INTERNAL_SECRET'] = 'mock';

const { REALTIME_CONFIG, DEFAULT_REALTIME_MODEL } = await import('../config.js');
const { defaultConfig, fetchConfig } = await import('../src/config-fetcher.js');
const { createFailoverOpenaiModel } = await import('../src/failover-openai-model.js');
const { resolveDefaultRealtimeModel, reportDefaultModelFallback, resetDefaultModelFallbackReportForTests } =
  await import('../src/default-realtime-model.js');

// Read from the catalogue, never typed here.
const LATEST = offeredModels('openai')[0]!;
// Mirrors tests/retiring-models-guard.test.ts (the ids only).
const RETIRING = new Set([
  'gpt-realtime',
  'gpt-realtime-2',
  'whisper-1',
  'gpt-4o-transcribe',
  'gpt-4o-mini-transcribe',
  'gpt-4o-mini-transcribe-2025-12-15',
  'gpt-4o-transcribe-diarize',
]);

test('the catalogue offers a latest OpenAI model that is not retiring', () => {
  assert.ok(LATEST);
  assert.ok(!RETIRING.has(LATEST), LATEST);
});

test('with REALTIME_MODEL unset, the default model is the offered latest', () => {
  assert.equal(DEFAULT_REALTIME_MODEL.source, 'catalogue');
  assert.equal(DEFAULT_REALTIME_MODEL.degraded, false);
  assert.equal(REALTIME_CONFIG.model, LATEST);
  assert.ok(!RETIRING.has(REALTIME_CONFIG.model));
});

test('the neutral fallback config (config not loaded) runs the offered latest, not a retiring id', () => {
  const cfg = defaultConfig();
  assert.equal(cfg.model, LATEST);
  assert.ok(!RETIRING.has(cfg.model), cfg.model);
});

test('the transcription default is not a retiring id', () => {
  assert.ok(!RETIRING.has(REALTIME_CONFIG.transcriptionModel), REALTIME_CONFIG.transcriptionModel);
});

test('REALTIME_MODEL, when set, wins; a blank value counts as unset', () => {
  assert.deepEqual(resolveDefaultRealtimeModel({ REALTIME_MODEL: 'mock-model' }), {
    model: 'mock-model',
    source: 'env',
    degraded: false,
  });
  assert.equal(resolveDefaultRealtimeModel({ REALTIME_MODEL: '   ' }).model, LATEST);
});

test('fail-open: a throwing resolver gives the legacy default, degraded, and ONE warn per process', () => {
  const state = resolveDefaultRealtimeModel({}, () => {
    throw new Error('no OpenAI model is offered');
  });
  assert.equal(state.model, LEGACY_DEFAULT_OPENAI_MODEL);
  assert.equal(state.source, 'legacy_fallback');
  assert.equal(state.degraded, true);
  assert.match(state.error ?? '', /no OpenAI model/);

  resetDefaultModelFallbackReportForTests();
  const events: Array<{ event: string; level: string; metadata: Record<string, unknown> }> = [];
  const remoteLog = (_s: string, event: string, _m: string, level: string, metadata: Record<string, unknown>) => {
    events.push({ event, level, metadata });
  };
  reportDefaultModelFallback(state, remoteLog);
  reportDefaultModelFallback(state, remoteLog);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.event, 'realtime_default_model_fallback');
  assert.equal(events[0]!.level, 'warn');
  assert.equal(events[0]!.metadata['model'], LEGACY_DEFAULT_OPENAI_MODEL);

  // A healthy default never reports; a throwing logger never throws.
  resetDefaultModelFallbackReportForTests();
  reportDefaultModelFallback(DEFAULT_REALTIME_MODEL, remoteLog);
  assert.equal(events.length, 1);
  assert.doesNotThrow(() =>
    reportDefaultModelFallback(state, () => {
      throw new Error('logger down');
    }),
  );
});

test('normal path unchanged: a loaded config keeps the model the web sent (the resolved latest)', async () => {
  process.env['APP_URL'] = 'http://web.test';
  const saved = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const path = new URL(url).pathname;
    if (path === '/api/events') return new Response('{"ok":true}', { status: 200 });
    if (path.startsWith('/api/vox')) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify({ instructions: 'MOCK PROMPT', model: LATEST }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const cfg = await fetchConfig({ kind: 'sip', calledNumber: '+97220000000', channel: 'pstn' });
    assert.equal(cfg.model, LATEST);
  } finally {
    globalThis.fetch = saved;
  }
});

test('normal path unchanged: a failover for a default-marker account runs the offered latest', () => {
  const m = createFailoverOpenaiModel({
    storedModel: LEGACY_DEFAULT_OPENAI_MODEL,
    engineModelFor: () => 'mock-engine',
    remoteLog: () => undefined,
  });
  assert.equal(m.openaiModel(), LATEST);
});
