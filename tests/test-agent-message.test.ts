// The "your agent" message of an owner's mic test (src/test-agent-message.ts):
//   1. who gets it; 2. what it says, through the REAL lead tool and the REAL
//   voice turn / opening; 3. numbers only, whatever is said or fails;
//   4. fail-open; 5. agent.ts's wiring (source guard).
// Mock data only, no network, no provider.
// Run with:  npx tsx tests/test-agent-message.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env['INTERNAL_SECRET'] = 'mock';
globalThis.fetch = (async () => {
  throw new Error('network attempt in a unit test');
}) as typeof fetch;

const { createTestAgentMessage, testAgentAudience } = await import('../src/test-agent-message.js');
const { createClientAgentReachTracker } = await import('../src/client-agent-reach.js');
const { clientAgentOpening, runClientAgentVoiceTurn } = await import('../src/brain-mode.js');
const { makeClientAgentTools } = await import('../tools/client-agent.js');
type VoiceTestSession = import('../src/voice-test.js').VoiceTestSession;
type ClientAgentResult = import('../src/client-agent.js').ClientAgentResult;

const USER = '11111111-2222-4333-8444-555555555555';
const CONNECTOR = '66666666-7777-4888-9999-000000000000';
const MIC: VoiceTestSession = { userId: USER, connectorId: CONNECTOR, profile: {} };
const ENDPOINT = { url: 'https://mock-agent.example/secret-path', secret: 'mock-secret' };
const ok = (m: string) => console.log(`  ok - ${m}`);
const msg = (answered: number, failed: number) => `{"type":"test_agent","answered":${answered},"failed":${failed}}`;

function sender(over: Partial<Parameters<typeof createTestAgentMessage>[0]> = {}) {
  const sent: string[] = [];
  const logs: string[] = [];
  const m = createTestAgentMessage({
    voiceTest: MIC,
    legacyWebhook: false,
    publish: (p) => {
      sent.push(new TextDecoder().decode(p));
      return Promise.resolve();
    },
    log: (l) => logs.push(l),
    ...over,
  });
  const base = createClientAgentReachTracker();
  return { m, base, questions: m.watch(base), sent, logs };
}

const GOOD: ClientAgentResult = { answer: 'Mock answer, 12 euros', elapsedMs: 5 };
const BAD: ClientAgentResult[] = (['timeout', 'http', 'shape', 'network', 'unsafe_url'] as const).map((failure) => ({ answer: null, elapsedMs: 5, failure }));

// ── 1. Who gets it ───────────────────────────────────────────────────────
{
  const table: Array<[string, VoiceTestSession | null, boolean, boolean]> = [
    ['an owner mic test', MIC, false, true],
    ['a real call', null, false, false],
    ["the reception's scoped test", { userId: USER, scope: 'reception', profile: {} }, false, false],
    ['a scoped test with a connector', { ...MIC, scope: 'reception' }, false, false],
    ['the public voice try', { ...MIC, maxSeconds: 60 }, false, false],
    ['a test without a connector', { userId: USER }, false, false],
    ['a legacy webhook agent', MIC, true, false],
  ];
  for (const [name, voiceTest, legacyWebhook, want] of table) {
    assert.equal(testAgentAudience(voiceTest, legacyWebhook), want, name);
    const s = sender({ voiceTest, legacyWebhook });
    s.m.spoke();
    s.questions.record(true);
    assert.equal(s.sent.length, want ? 2 : 0, name);
    assert.equal(s.base.reached, true, `${name}: the call-end fact is recorded either way`);
  }
  ok('only an owner mic test of an agent; the call-end record is unchanged everywhere');
}

// ── 2. What it says ──────────────────────────────────────────────────────
{
  const s = sender();
  assert.deepEqual(s.sent, [], 'nothing before the agent speaks');
  s.m.spoke();
  s.m.spoke();
  assert.deepEqual(s.sent, [msg(0, 0)], 'never asked: 0 / 0, once');
  assert.equal(s.base.reached, undefined, 'and the call-end fact stays « no attempt »');
  ok('the agent speaks and nothing was asked: 0 / 0, once');
}
const lead = (reach: ReturnType<typeof createClientAgentReachTracker>, ask: () => Promise<ClientAgentResult>) =>
  makeClientAgentTools({
    webhook: ENDPOINT,
    getCallId: () => 'mock-call',
    getLanguage: () => 'fr',
    getCallerSaid: () => 'mock caller words',
    getHistory: () => [],
    ask: ask as never,
    reach,
  }).ask_client_agent.execute({ question: 'mock question ?' }, {} as never);
{
  const s = sender();
  s.m.spoke();
  await lead(s.questions, async () => GOOD);
  await lead(s.questions, async () => BAD[0]!);
  await lead(s.questions, async () => {
    throw new Error('mock secret detail');
  });
  await lead(s.questions, async () => GOOD);
  assert.deepEqual(s.sent, [msg(0, 0), msg(1, 0), msg(1, 1), msg(1, 2), msg(2, 2)]);
  ok('Tamara leads (the real tool): one message after each finished question');
}
{
  const s = sender();
  s.m.spoke();
  let finish: (r: ClientAgentResult) => void = () => {};
  const running = lead(s.questions, () => new Promise((r) => (finish = r)));
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(s.sent, [msg(0, 0)], 'still running: counted as neither');
  finish(GOOD);
  await running;
  assert.deepEqual(s.sent, [msg(0, 0), msg(1, 0)]);
  ok('a question still waiting counts as neither');
}
{
  const s = sender();
  // As agent.ts wires them: the opening on the plain tracker, the turns on the watched one.
  await clientAgentOpening({ endpoint: ENDPOINT, callId: 'mock', language: 'fr', ask: (async () => GOOD) as never, log: () => {}, reach: s.base });
  assert.equal(s.base.reached, true, 'presence: the opening was recorded for the call end');
  s.m.spoke();
  assert.deepEqual(s.sent, [msg(0, 0)], 'the opening line is not a question');
  const turn = (turnId: number, r: ClientAgentResult) =>
    runClientAgentVoiceTurn({
      endpoint: ENDPOINT, callId: 'mock', turnId, language: 'fr', callerSaid: 'mock caller words', history: [],
      speak: async () => {}, ask: (async () => r) as never, log: () => {}, reach: s.questions,
    });
  await turn(1, GOOD);
  await turn(2, BAD[1]!);
  assert.deepEqual(s.sent, [msg(0, 0), msg(1, 0), msg(1, 1)]);
  ok('lend-voice (the real turn): the opening is not counted, each turn is');
}

// ── 3. Numbers only ──────────────────────────────────────────────────────
{
  const s = sender();
  s.m.spoke();
  for (const r of [GOOD, ...BAD]) await lead(s.questions, async () => r);
  assert.equal(s.sent.length, 7, 'presence: every request sent a message');
  for (const raw of s.sent) {
    const { type, ...rest } = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(type, 'test_agent');
    assert.deepEqual(Object.keys(rest).sort(), ['answered', 'failed']);
    for (const v of Object.values(rest)) assert.ok(Number.isInteger(v) && (v as number) >= 0, 'a whole number');
    assert.match(raw, /^\{"type":"test_agent","answered":\d+,"failed":\d+\}$/, 'exact bytes: no room for anything else');
  }
  ok('the message holds two whole numbers and its type, nothing else');
}

// ── 4. Fail-open ─────────────────────────────────────────────────────────
{
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  const cases: Array<[string, () => unknown, number]> = [
    ['throws', () => { throw new Error('mock secret detail'); }, 2],
    ['rejects', () => Promise.reject(new Error('mock secret detail')), 2],
    ['never settles', () => new Promise(() => {}), 0],
    ['no participant', () => undefined, 0],
  ];
  for (const [name, publish, lines] of cases) {
    const s = sender({ publish });
    assert.equal(s.m.spoke(), undefined, `${name}: nothing to await`);
    const said = await lead(s.questions, async () => GOOD);
    assert.match(String(said), /Mock answer/, `${name}: the answer still reaches the model`);
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(s.logs, Array(lines).fill('[test_agent] not sent'), `${name}: a fixed line, never the error's text`);
    assert.equal(s.base.reached, true, `${name}: the call-end fact is kept`);
  }
  process.off('unhandledRejection', onUnhandled);
  assert.deepEqual(unhandled, [], 'no unhandled rejection');
  ok('a send that throws, rejects or never returns changes nothing');
}

// ── 5. The wiring ────────────────────────────────────────────────────────
{
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  assert.equal(src.match(/createTestAgentMessage\(\{/g)?.length, 1);
  assert.match(src, /legacyWebhook: webhookMode && !clientAgentVoice,/);
  assert.match(src, /newState === 'speaking'\) testAgentMessage\.spoke\(\);/, 'when the agent speaks, never awaited');
  assert.equal(src.match(/reach: questionReach/g)?.length, 2, 'the lead tool and the voice turns');
  assert.equal(src.match(/reach: clientAgentReach\b/g)?.length, 1, 'the opening only');
  assert.match(src, /clientAgentOpening\(\{[\s\S]{0,300}?reach: clientAgentReach,/);
  assert.match(src, /const reached = clientAgentReach\.reached;/, 'the call end reads the plain tracker');
  ok('agent.ts: questions on the watched tracker, the opening on the plain one');
}
