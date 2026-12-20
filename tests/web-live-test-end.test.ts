// The dashboard's live test of the reception (« Tester en direct », an origin
// 'web' session) ends as a MARKED test end, exactly like a voice_test: one
// POST with isTest true, an EMPTY transcript and the duration; the recap path
// (postCallEnd) is never called. A phone call's end is byte-identical to
// before. src/voice-test.ts (inboundTestEndOf, sendInboundCallEnd), agent.ts.
// Mock ids and data only; the fake web is a local HTTP server on 127.0.0.1.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { postCallEnd, postVoiceTestEnd } from '../src/post-call.js';
import { runWithSession } from '../src/session-context.js';
import type { TranscriptEntry } from '../src/types.js';
import {
  type CallEndArgs,
  type CallOrigin,
  inboundTestEndOf,
  sendInboundCallEnd,
  type VoiceTestSession,
} from '../src/voice-test.js';

const USER = '11111111-2222-4333-8444-555555555555';
const CONNECTOR = '66666666-7777-4888-9999-000000000000';
const ENGINE = { provider: 'openai', model: 'mock-realtime' };
const TRANSCRIPT: TranscriptEntry[] = [
  { role: 'user', text: 'Hello' },
  { role: 'assistant', text: 'Hi, Mock Salon.' },
];

const say = console.log;
const quiet = { log: console.log, warn: console.warn, error: console.error };
console.log = () => {};
console.warn = () => {};
console.error = () => {};
const ok = (name: string) => say(`  ok - ${name}`);

// ── Fake web: records /api/calls/end bodies.
const bodies: string[] = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.url === '/api/calls/end') bodies.push(body);
    res.writeHead(200);
    res.end('{}');
  });
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
process.env['APP_URL'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
process.env['INTERNAL_SECRET'] = 'mock-internal-secret';

type TestEndOf = (origin: CallOrigin, voiceTest: VoiceTestSession | null) => VoiceTestSession | null;

// The end exactly as agent.ts builds it in triggerRecap (same arguments).
function argsFor(origin: CallOrigin, fromNumber: string, toNumber: string): CallEndArgs {
  return {
    transcript: TRANSCRIPT,
    fromNumber,
    toNumber,
    userId: origin.kind === 'web' ? origin.userId : undefined,
    channel: origin.kind === 'sip' ? origin.channel : undefined,
    durationSeconds: 42.4,
    engine: ENGINE,
    extras: { clientAgentReached: true },
  };
}

/** One end through the REAL deps: the recorded HTTP bodies + whether the recap path ran. */
async function endOf(
  testEndOf: TestEndOf,
  origin: CallOrigin,
  voiceTest: VoiceTestSession | null,
  fromNumber = '',
  toNumber = '',
): Promise<{ bodies: string[]; recapCalls: number; testCalls: number }> {
  const before = bodies.length;
  let recapCalls = 0;
  let testCalls = 0;
  await runWithSession({ callId: 'mock-call-id' }, () =>
    sendInboundCallEnd(testEndOf(origin, voiceTest), argsFor(origin, fromNumber, toNumber), {
      postCallEnd: async (...x) => {
        recapCalls++;
        await postCallEnd(...x);
      },
      postVoiceTestEnd: async (...x) => {
        testCalls++;
        await postVoiceTestEnd(...x);
      },
    }),
  );
  return { bodies: bodies.slice(before), recapCalls, testCalls };
}

const PHONE: CallOrigin = { kind: 'sip', calledNumber: '+15550000002', channel: 'pstn' };
const WEB: CallOrigin = { kind: 'web', userId: USER };

// Pinned bodies.
const PINNED_PHONE =
  '{"callId":"mock-call-id","fromNumber":"+15550000001","toNumber":"+15550000002",' +
  '"transcript":[{"role":"user","text":"Hello"},{"role":"assistant","text":"Hi, Mock Salon."}],' +
  '"channel":"pstn","durationSeconds":42,"realtimeProvider":"openai","realtimeModel":"mock-realtime",' +
  '"clientAgentReached":true}';
const PINNED_WEB_TEST =
  '{"callId":"mock-call-id","fromNumber":"","toNumber":"","transcript":[],' +
  `"userId":"${USER}","durationSeconds":42,"realtimeProvider":"openai","realtimeModel":"mock-realtime",` +
  '"isTest":true}';
const PINNED_VOICE_TEST =
  '{"callId":"mock-call-id","fromNumber":"","toNumber":"","transcript":[],' +
  `"userId":"${USER}","durationSeconds":42,"realtimeProvider":"openai","realtimeModel":"mock-realtime",` +
  `"isTest":true,"connectorId":"${CONNECTOR}"}`;

/** Every expectation of this suite, as failure lines (empty = green). */
async function failures(testEndOf: TestEndOf): Promise<string[]> {
  const out: string[] = [];
  const check = (cond: boolean, line: string) => {
    if (!cond) out.push(line);
  };

  // 1. A normal phone call: the recap path runs (PRESENCE CONTROL) and the
  //    body is byte-identical to before (transcript, numbers, channel, extras).
  const phone = await endOf(testEndOf, PHONE, null, '+15550000001', '+15550000002');
  check(phone.recapCalls === 1, `phone: postCallEnd called ${phone.recapCalls}x, want 1`);
  check(phone.testCalls === 0, `phone: test end called ${phone.testCalls}x, want 0`);
  check(phone.bodies.length === 1 && phone.bodies[0] === PINNED_PHONE, `phone: body ${phone.bodies.join(' | ')}`);

  // 2. The dashboard's live test (origin 'web'): ONE marked test end, isTest
  //    true, an EMPTY transcript, the userId and the duration; no recap.
  const web = await endOf(testEndOf, WEB, null);
  check(web.recapCalls === 0, `web: postCallEnd called ${web.recapCalls}x, want 0`);
  check(web.testCalls === 1, `web: test end called ${web.testCalls}x, want 1`);
  check(web.bodies.length === 1 && web.bodies[0] === PINNED_WEB_TEST, `web: body ${web.bodies.join(' | ')}`);
  check(!web.bodies.some((b) => b.includes('Hello')), 'web: transcript text left the worker');

  // 3. A voice_test: unchanged (its own session, with connectorId).
  const vt = await endOf(testEndOf, WEB, { userId: USER, connectorId: CONNECTOR });
  check(vt.recapCalls === 0 && vt.testCalls === 1, `voice_test: recap ${vt.recapCalls}, test ${vt.testCalls}`);
  check(vt.bodies.length === 1 && vt.bodies[0] === PINNED_VOICE_TEST, `voice_test: body ${vt.bodies.join(' | ')}`);
  return out;
}

{
  assert.deepEqual(await failures(inboundTestEndOf), [], 'the real code');
  ok('phone call: postCallEnd called, body byte-identical (presence control)');
  ok('dashboard live test (web): one marked end, isTest true, empty transcript, duration; no recap');
  ok('voice_test: unchanged');
}

// ── The mapping itself (pure) ───────────────────────────────────────────
{
  const vt: VoiceTestSession = { userId: USER, connectorId: CONNECTOR };
  assert.equal(inboundTestEndOf(WEB, vt), vt, 'a voice_test keeps its own session (same object)');
  assert.deepEqual(inboundTestEndOf(WEB, null), { userId: USER });
  for (const o of [
    PHONE,
    { kind: 'sip', calledNumber: '+15550000002', channel: 'whatsapp' },
    { kind: 'campaign', campaignId: 'c1', contactId: 'k1', userId: USER },
    { kind: 'outbound_test', agentId: 'a1', userId: USER },
    { kind: 'unknown' },
    { kind: 'web', userId: '' },
  ] as CallOrigin[]) {
    assert.equal(inboundTestEndOf(o, null), null, `not a test end: ${JSON.stringify(o)}`);
  }
  ok('only a voice_test or a web origin with a userId ends as a test; sip / campaign / outbound_test / unknown unchanged');
}

// ── MUTANT: the web live test sends the normal end (today's mapping) → red.
{
  const mutant: TestEndOf = (_origin, voiceTest) => voiceTest;
  const red = await failures(mutant);
  assert.ok(
    red.some((l) => l.startsWith('web: postCallEnd called 1x')) && red.some((l) => l.startsWith('web: body')),
    `the mutant goes red on the web end: ${red.join('; ')}`,
  );
  assert.ok(!red.some((l) => l.startsWith('phone') || l.startsWith('voice_test')), 'the mutant changes only the web end');
  ok(`mutant (web → normal end) red: ${red.length} failure(s), web only`);
}

// ── Wiring: agent.ts hands the mapping to the end (the behaviour is above).
{
  const agent = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  assert.match(agent, /sendInboundCallEnd\(\s*inboundTestEndOf\(origin, voiceTest\),/);
  ok('agent.ts ends through inboundTestEndOf(origin, voiceTest)');
}

await new Promise<void>((r) => server.close(() => r()));
Object.assign(console, quiet);
say('web-live-test-end: all ok');
