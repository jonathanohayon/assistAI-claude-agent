// The engine message of an owner's mic test (src/test-engine-message.ts):
//   1. who gets it: a mic test of an agent only; never a real call, the
//      reception's test, the public voice try or a verbatim agent;
//   2. what it says: a GPT-Live start, a fallback at creation (the REAL
//      buildFirstRealtimeModel), a fallback after the failed connections (the
//      REAL createProviderFailover), a missing key; exact bytes, sent once;
//   3. fail-open: a send that throws, rejects, never settles, an absent
//      participant: the caller goes on at once;
//   4. agent.ts's wiring (source guard).
// Mock data only, no network, no provider.
// Run with:  npx tsx tests/test-engine-message.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env['INTERNAL_SECRET'] = 'mock';
globalThis.fetch = (async () => {
  throw new Error('network attempt in a unit test');
}) as typeof fetch;

const { createTestEngineMessage, testEngineAudience } = await import('../src/test-engine-message.js');
const { buildFirstRealtimeModel, chooseRealtimeEngine } = await import('../src/engine-choice.js');
const { createProviderFailover } = await import('../src/provider-fallback.js');
type RealtimeProvider = import('../src/realtime-provider.js').RealtimeProvider;
type VoiceTestSession = import('../src/voice-test.js').VoiceTestSession;

const USER = '11111111-2222-4333-8444-555555555555';
const CONNECTOR = '66666666-7777-4888-9999-000000000000';
const MIC: VoiceTestSession = { userId: USER, connectorId: CONNECTOR, profile: { engine: 'openai_live' } };
const ok = (m: string) => console.log(`  ok - ${m}`);

function sender(over: Partial<Parameters<typeof createTestEngineMessage>[0]> = {}) {
  const sent: string[] = [];
  const logs: string[] = [];
  const speak = createTestEngineMessage({
    voiceTest: MIC,
    webhookMode: false,
    configProvider: 'openai_live',
    engine: () => 'openai_live',
    publish: (p) => {
      sent.push(new TextDecoder().decode(p));
      return Promise.resolve();
    },
    log: (l) => logs.push(l),
    ...over,
  });
  return { speak, sent, logs };
}

// ── 1. Who gets it ───────────────────────────────────────────────────────
{
  const table: Array<[string, VoiceTestSession | null, boolean, boolean]> = [
    ['an owner mic test', MIC, false, true],
    ['a real call', null, false, false],
    ["the reception's scoped test", { userId: USER, scope: 'reception', profile: {} }, false, false],
    ['a scoped test with a connector', { ...MIC, scope: 'reception' }, false, false],
    ['the public voice try', { ...MIC, maxSeconds: 60 }, false, false],
    ['a test without a connector', { userId: USER }, false, false],
    ['a verbatim agent', MIC, true, false],
  ];
  for (const [name, voiceTest, webhookMode, want] of table) {
    assert.equal(testEngineAudience(voiceTest, webhookMode), want, name);
    const s = sender({ voiceTest, webhookMode, engine: () => 'openai' });
    s.speak();
    assert.equal(s.sent.length, want ? 1 : 0, `${name}: ${want ? 'one message' : 'nothing published'}`);
  }
  ok('only an owner mic test of an agent; real call, reception test, voice try, verbatim agent: nothing published');
}

// ── 2. What it says ──────────────────────────────────────────────────────
const LIVE = '{"type":"test_engine","requested":"openai_live","engine":"openai_live"}';
const FELL_BACK = '{"type":"test_engine","requested":"openai_live","engine":"openai"}';
{
  const s = sender();
  assert.deepEqual(s.sent, [], 'nothing before the agent speaks');
  s.speak();
  s.speak();
  assert.deepEqual(s.sent, [LIVE], 'a GPT-Live start: exact bytes, once');
  ok('GPT-Live start: requested = engine, sent once');
}
{
  // A model that cannot be built: the real builder moves to OpenAI, agent.ts copies it onto `engine`.
  const engine: { provider: RealtimeProvider } = { provider: 'openai_live' };
  const first = buildFirstRealtimeModel<string>({
    provider: 'openai_live',
    voice: 'mock',
    build: () => {
      throw new Error('mock build failure');
    },
    failoverOpenaiModel: () => 'mock-openai-model',
    openaiVoice: 'marin',
    buildOpenai: () => 'openai-model',
    remoteLog: () => {},
  });
  if (first.failedOver) engine.provider = first.provider;
  const s = sender({ engine: () => engine.provider });
  s.speak();
  assert.deepEqual(s.sent, [FELL_BACK]);
  ok('fallback at creation: requested openai_live, engine openai');
}
{
  // The failed connections: one unrecoverable error before any audio, through the real failover.
  const engine: { provider: RealtimeProvider } = { provider: 'openai_live' };
  const source = {};
  const s = sender({ engine: () => engine.provider });
  const failover = createProviderFailover<unknown>({
    initialProvider: 'openai_live',
    initialModel: source,
    env: { OPENAI_API_KEY: 'mock-key' },
    gateInstalled: true,
    hasAgentAudio: () => false,
    buildModel: () => ({}),
    swapModel: (_m, provider) => {
      engine.provider = provider;
    },
    makeRefusalMessage: () => ({ observe: () => {}, onRefusal: async () => 'played', playout: async () => {} }) as never,
    makeRefusalReporter: () => () => false,
    remoteLog: () => {},
    log: () => {},
  });
  failover.onSessionError({ type: 'error', source, error: { type: 'realtime_model_error', recoverable: false, error: new Error('mock') } });
  assert.equal(failover.provider(), 'openai', 'presence: the call moved');
  assert.deepEqual(s.sent, [], 'nothing until the agent speaks');
  s.speak();
  assert.deepEqual(s.sent, [FELL_BACK]);
  ok('fallback after the failed connections: requested openai_live, engine openai, sent when the agent speaks');
}
{
  // The engine's key is missing: `requested` is what the web served, whatever the worker chose.
  const c = chooseRealtimeEngine({ configProvider: 'xai', env: { OPENAI_API_KEY: 'mock-key' }, webhookMode: false, primaryLanguage: 'fr' });
  const s = sender({ configProvider: 'xai', engine: () => c.provider });
  s.speak();
  assert.deepEqual(s.sent, ['{"type":"test_engine","requested":"xai","engine":"openai"}']);
  // No engine served = OpenAI (the worker's default): no difference to report.
  const d = sender({ configProvider: undefined, engine: () => 'openai' });
  d.speak();
  assert.deepEqual(d.sent, ['{"type":"test_engine","requested":"openai","engine":"openai"}']);
  ok('a missing key is reported too; no engine served = openai');
}

// ── 3. Fail-open ─────────────────────────────────────────────────────────
{
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  const cases: Array<[string, () => unknown, number]> = [
    ['throws', () => { throw new Error('mock secret detail'); }, 1],
    ['rejects', () => Promise.reject(new Error('mock secret detail')), 1],
    ['never settles', () => new Promise(() => {}), 0],
    ['no participant', () => undefined, 0],
  ];
  for (const [name, publish, lines] of cases) {
    let calls = 0;
    const s = sender({ publish: () => { calls++; return publish(); } });
    assert.equal(s.speak(), undefined, `${name}: returns at once, nothing to await`);
    s.speak();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(calls, 1, `${name}: tried once, never again`);
    assert.deepEqual(s.logs, Array(lines).fill('[test_engine] not sent'), `${name}: a fixed line, never the error's text`);
  }
  const s = sender({ engine: () => { throw new Error('mock'); } });
  assert.doesNotThrow(() => s.speak(), 'reading the engine throws: still nothing');
  process.off('unhandledRejection', onUnhandled);
  assert.deepEqual(unhandled, [], 'no unhandled rejection');
  ok('a send that throws, rejects or never returns: the caller goes on at once, no unhandled rejection');
}

// ── 4. The wiring ────────────────────────────────────────────────────────
{
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  assert.equal(src.match(/createTestEngineMessage\(/g)?.length, 1);
  assert.equal(src.match(/tellTestEngine\(\)/g)?.length, 1, 'called in one place');
  assert.match(src, /newState === 'speaking'\) tellTestEngine\(\);/, 'when the agent speaks, never awaited');
  assert.match(src, /createTestEngineMessage\(\{\s*voiceTest,\s*webhookMode,\s*configProvider: cfg\.realtimeProvider,\s*engine: \(\) => engine\.provider,/);
  ok('agent.ts: one sender, called when the agent speaks, never awaited');
}
