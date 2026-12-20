// The voice module's test microphone: a `voice_test` session (src/voice-test.ts,
// src/origin.ts, src/post-call.ts). Mock ids and data only; the fake web is a
// local HTTP server on 127.0.0.1; the clock is fixed (elapsed times are given).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { JobContext } from '@livekit/agents';

import { detectOrigin, voiceTestOf } from '../src/origin.js';
import { buildCallEndPayload, postCallEnd, postVoiceTestEnd } from '../src/post-call.js';
import { runWithSession } from '../src/session-context.js';
import type { ProcessUserData, TranscriptEntry } from '../src/types.js';
import {
  maxDurationReached,
  sendInboundCallEnd,
  sessionMaxDurationMs,
  splitVoiceTest,
  VOICE_TEST_MAX_DURATION_MS,
  VOICE_TEST_MAX_SECONDS,
  VOICE_TEST_MIN_SECONDS,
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
const callEndBodies: string[] = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.url === '/api/calls/end') callEndBodies.push(body);
    res.writeHead(200);
    res.end('{}');
  });
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
process.env['APP_URL'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
process.env['INTERNAL_SECRET'] = 'mock-internal-secret';

// A fake JobContext: one remote participant, a room name, no job metadata.
function ctxWith(metadata: string | undefined, roomName = 'room-mock') {
  const participants = new Map([['p1', { identity: 'web-user', attributes: {}, metadata }]]);
  return {
    job: {},
    room: { name: roomName, remoteParticipants: participants },
  } as unknown as JobContext<ProcessUserData>;
}

// ── 1. Detection ─────────────────────────────────────────────────────────
{
  const meta = JSON.stringify({ source: 'voice_test', userId: USER });
  assert.deepEqual(voiceTestOf({ metadata: meta }), { userId: USER });
  assert.deepEqual(await detectOrigin(ctxWith(meta), 50), { kind: 'voice_test', userId: USER });
  const withConnector = JSON.stringify({ source: 'voice_test', userId: USER, connectorId: CONNECTOR });
  assert.deepEqual(await detectOrigin(ctxWith(withConnector), 50), {
    kind: 'voice_test',
    userId: USER,
    connectorId: CONNECTOR,
  });
  ok('voice_test metadata → voice_test (with and without connectorId)');
}
{
  const web = JSON.stringify({ source: 'web', userId: USER });
  assert.deepEqual(await detectOrigin(ctxWith(web), 50), { kind: 'web', userId: USER });
  // A room NAMED like a test, with web metadata: a normal web call.
  assert.deepEqual(await detectOrigin(ctxWith(web, 'voice_test__mock'), 50), { kind: 'web', userId: USER });
  // No metadata at all in a room named like a test: today's unknown.
  assert.deepEqual(await detectOrigin(ctxWith(undefined, 'voice_test__mock'), 50), { kind: 'unknown' });
  ok('web metadata → web; the room name never makes a test');
}
{
  const malformed = [
    'not json',
    'null',
    '42',
    JSON.stringify({ source: 'voice_test' }),
    JSON.stringify({ source: 'voice_test', userId: '' }),
    JSON.stringify({ source: 'voice_test', userId: 'not-a-uuid' }),
    JSON.stringify({ source: 'voice_test', userId: 123 }),
    JSON.stringify({ source: 'voice_test', userId: USER, connectorId: 'x' }),
    JSON.stringify({ source: 'voice_test', userId: USER, connectorId: 7 }),
    JSON.stringify({ source: 'VOICE_TEST', userId: USER }),
  ];
  for (const m of malformed) {
    assert.equal(voiceTestOf({ metadata: m }), null, `not a test: ${m}`);
    // Today's detection: none of these is a web participant either → unknown.
    assert.deepEqual(await detectOrigin(ctxWith(m), 50), { kind: 'unknown' }, `today's result: ${m}`);
  }
  assert.equal(voiceTestOf({}), null);
  ok('malformed / missing userId → not a voice_test, today\'s detection');
}
{
  // The rest of the call sees a web origin; other origins pass unchanged.
  const split = splitVoiceTest({ kind: 'voice_test', userId: USER, connectorId: CONNECTOR });
  assert.deepEqual(split.origin, { kind: 'web', userId: USER });
  assert.deepEqual(split.voiceTest, { userId: USER, connectorId: CONNECTOR });
  for (const o of [
    { kind: 'web', userId: USER },
    { kind: 'sip', calledNumber: '+15550000002', channel: 'pstn' },
    { kind: 'unknown' },
  ] as const) {
    const s = splitVoiceTest(o);
    assert.equal(s.origin, o, 'same object');
    assert.equal(s.voiceTest, null);
  }
  ok('a voice_test runs as the tenant\'s web call; other origins unchanged');
}

// ── 2. The end path ──────────────────────────────────────────────────────
{
  // voice_test → one POST, isTest true, empty transcript, duration, engine.
  const before = callEndBodies.length;
  await runWithSession({ callId: 'mock-call-id' }, () =>
    sendInboundCallEnd(
      { userId: USER, connectorId: CONNECTOR },
      {
        transcript: TRANSCRIPT,
        fromNumber: '',
        toNumber: '',
        userId: USER,
        durationSeconds: 61.6,
        engine: ENGINE,
        extras: { clientAgentReached: true },
      },
      { postCallEnd, postVoiceTestEnd },
    ),
  );
  assert.equal(callEndBodies.length, before + 1, 'exactly one /api/calls/end request');
  assert.equal(
    callEndBodies[before],
    '{"callId":"mock-call-id","fromNumber":"","toNumber":"","transcript":[],' +
      `"userId":"${USER}","durationSeconds":62,"realtimeProvider":"openai","realtimeModel":"mock-realtime",` +
      `"isTest":true,"connectorId":"${CONNECTOR}"}`,
  );
  assert.ok(!callEndBodies[before]!.includes('Hello'), 'no transcript text leaves the worker');
  ok('voice_test end: one POST, isTest true, empty transcript, duration, engine, connectorId');
}
{
  // voice_test never calls the recap path (postCallEnd).
  const calls: string[] = [];
  await sendInboundCallEnd(
    { userId: USER },
    { transcript: TRANSCRIPT, fromNumber: '', toNumber: '', userId: USER, durationSeconds: 10, engine: ENGINE },
    {
      postCallEnd: async () => void calls.push('recap'),
      postVoiceTestEnd: async (vt, d, e) => void calls.push(`test:${vt.userId}:${d}:${e.model}`),
    },
  );
  assert.deepEqual(calls, [`test:${USER}:10:mock-realtime`]);
  ok('voice_test: no recap call');
}
{
  // Sent even with an empty transcript (the minutes count); no connector → no key.
  const before = callEndBodies.length;
  await postVoiceTestEnd({ userId: USER }, 0.2, ENGINE);
  assert.equal(callEndBodies.length, before + 1);
  const body = JSON.parse(callEndBodies[before]!);
  assert.equal(body.isTest, true);
  assert.deepEqual(body.transcript, []);
  assert.equal(body.durationSeconds, 0);
  assert.equal('connectorId' in body, false);
  ok('voice_test end sent with an empty transcript; connectorId only when present');
}
{
  // Not a test (sendInboundCallEnd(null, …): a phone call; since the live-test
  // change a web origin ends as a test, tests/web-live-test-end.test.ts):
  // byte-identical to before (same postCallEnd arguments, same body).
  const args: unknown[][] = [];
  const a = {
    transcript: TRANSCRIPT,
    fromNumber: '',
    toNumber: '',
    userId: USER,
    channel: undefined,
    durationSeconds: 42.4,
    engine: ENGINE,
    extras: undefined,
  };
  await sendInboundCallEnd(null, a, {
    postCallEnd: async (...x) => void args.push(x),
    postVoiceTestEnd: async () => assert.fail('a non-test end never sends a test end'),
  });
  assert.deepEqual(args, [[TRANSCRIPT, '', '', USER, undefined, 42.4, ENGINE, undefined]]);

  const before = callEndBodies.length;
  await runWithSession({ callId: 'mock-call-id' }, () =>
    sendInboundCallEnd(null, a, { postCallEnd, postVoiceTestEnd }),
  );
  assert.equal(callEndBodies.length, before + 1);
  const PINNED_WEB =
    '{"callId":"mock-call-id","fromNumber":"","toNumber":"",' +
    '"transcript":[{"role":"user","text":"Hello"},{"role":"assistant","text":"Hi, Mock Salon."}],' +
    `"userId":"${USER}","durationSeconds":42,"realtimeProvider":"openai","realtimeModel":"mock-realtime"}`;
  assert.equal(callEndBodies[before], PINNED_WEB);
  assert.equal(
    JSON.stringify(buildCallEndPayload({ callId: 'mock-call-id', transcript: TRANSCRIPT, fromNumber: '', toNumber: '', userId: USER, durationSeconds: 42.4, engine: ENGINE })),
    PINNED_WEB,
  );
  ok('non-test end: byte-identical to before, no isTest');
}

// ── 3. The 2-minute cap (fixed clock: elapsed times given) ──────────────
{
  assert.equal(VOICE_TEST_MAX_DURATION_MS, 120_000);
  const test = { userId: USER };
  const base = 10 * 60_000;
  const capped = sessionMaxDurationMs(base, test);
  assert.equal(capped, 120_000);
  assert.equal(maxDurationReached(119_999, capped), false);
  assert.equal(maxDurationReached(120_000, capped), false);
  assert.equal(maxDurationReached(120_001, capped), true, 'a test ends past 2 minutes');
  // A shorter profile cap still wins for a test.
  assert.equal(sessionMaxDurationMs(60_000, test), 60_000);
  // A web call keeps its profile cap.
  assert.equal(sessionMaxDurationMs(base, null), base);
  assert.equal(maxDurationReached(120_001, sessionMaxDurationMs(base, null)), false);
  assert.equal(maxDurationReached(base + 1, sessionMaxDurationMs(base, null)), true);
  ok('the 120 s cap for a test; a web call unchanged');
}

// ── 4. A minted shorter cap (maxSeconds, the vox voice try) ────────────────
// Read from the signed token metadata only; absent / invalid = 120 s, never
// longer. The same table runs against a MUTANT that lets a longer value
// through: it must go red (the table sees a presence).
{
  type Parse = (p: { metadata?: string }) => ReturnType<typeof voiceTestOf>;
  type Cap = (base: number, vt: VoiceTestSession | null) => number;
  const base = 10 * 60_000;
  const metaWith = (extra: Record<string, unknown>) => JSON.stringify({ source: 'voice_test', userId: USER, ...extra });
  // [label, metadata extra, expected cap in ms]
  const TABLE: Array<[string, Record<string, unknown>, number]> = [
    ['absent', {}, 120_000],
    ['60', { maxSeconds: 60 }, 60_000],
    ['10 (the floor)', { maxSeconds: 10 }, 10_000],
    ['120 (the ceiling)', { maxSeconds: 120 }, 120_000],
    ['9 (below the floor)', { maxSeconds: 9 }, 120_000],
    ['121 (above the ceiling)', { maxSeconds: 121 }, 120_000],
    ['600', { maxSeconds: 600 }, 120_000],
    ['60.5', { maxSeconds: 60.5 }, 120_000],
    ['"60" (a string)', { maxSeconds: '60' }, 120_000],
    ['null', { maxSeconds: null }, 120_000],
    ['NaN-ish (a boolean)', { maxSeconds: true }, 120_000],
    ['inside the profile only', { profile: { maxSeconds: 60 } }, 120_000],
  ];
  const failures = (parse: Parse, cap: Cap): string[] => {
    const out: string[] = [];
    for (const [label, extra, want] of TABLE) {
      const vt = parse({ metadata: metaWith(extra) });
      if (!vt) {
        out.push(`${label}: not a test`);
        continue;
      }
      const got = cap(base, { userId: vt.userId, ...(vt.maxSeconds !== undefined ? { maxSeconds: vt.maxSeconds } : {}) });
      if (got !== want) out.push(`${label}: ${got} ms, want ${want}`);
    }
    return out;
  };
  assert.deepEqual(failures(voiceTestOf, sessionMaxDurationMs), [], 'the real parse + cap');
  // MUTANT: a parse that passes any number through and a cap without the 120 s ceiling.
  const mutantParse: Parse = (p) => {
    const m = JSON.parse(p.metadata ?? 'null') as { userId: string; maxSeconds?: unknown };
    return { userId: m.userId, ...(typeof m.maxSeconds === 'number' ? { maxSeconds: m.maxSeconds } : {}) };
  };
  const mutantCap: Cap = (b, vt) => (vt?.maxSeconds ? Math.min(b, vt.maxSeconds * 1000) : Math.min(b, VOICE_TEST_MAX_DURATION_MS));
  const red = failures(mutantParse, mutantCap);
  assert.ok(red.some((f) => f.startsWith('121')) && red.some((f) => f.startsWith('600')), `the mutant goes red on longer values: ${red.join('; ')}`);
  // The cap also re-checks: an invalid value reaching sessionMaxDurationMs never lengthens the session.
  for (const bad of [121, 600, 9, 60.5]) {
    assert.equal(sessionMaxDurationMs(base, { userId: USER, maxSeconds: bad }), 120_000, `cap re-check ${bad}`);
  }
  // Carried through the detection and the split (the session the watchdog reads).
  const detected = await detectOrigin(ctxWith(metaWith({ maxSeconds: 60 })), 50);
  assert.deepEqual(detected, { kind: 'voice_test', userId: USER, maxSeconds: 60 });
  const { voiceTest } = splitVoiceTest(detected);
  assert.deepEqual(voiceTest, { userId: USER, maxSeconds: 60 });
  // The worker's OWN clock, the same stop as the 120 s one (maxDurationReached).
  const capped = sessionMaxDurationMs(base, voiceTest);
  assert.equal(maxDurationReached(60_000, capped), false);
  assert.equal(maxDurationReached(60_001, capped), true, 'a 60 s try ends past 60 s');
  // Presence control: the signed-in mic test (no maxSeconds) still runs past 60 s, to 120 s.
  const micTest = splitVoiceTest(await detectOrigin(ctxWith(metaWith({})), 50)).voiceTest;
  assert.equal(maxDurationReached(60_001, sessionMaxDurationMs(base, micTest)), false, 'the mic test is NOT cut at 60 s');
  assert.equal(sessionMaxDurationMs(base, micTest), 120_000);
  assert.equal(VOICE_TEST_MIN_SECONDS, 10);
  assert.equal(VOICE_TEST_MAX_SECONDS, 120);
  ok('maxSeconds: 60 honoured; absent / invalid = 120 s, never longer; the mutant goes red; the mic test unchanged');
}

await new Promise<void>((r) => server.close(() => r()));
Object.assign(console, quiet);
say('voice-test: all ok');
