// The SIP room-name guard (src/sip-room-name.ts): the call id is the plain
// sha256 of the room name, safe only while LiveKit's dispatch rule appends its
// 12-char random suffix. Shapes of real-looking names, and the ONE admin event
// an inbound SIP call sends when the suffix is missing: no room name, no number.
// Mock web (fetch replaced BEFORE any import): any other request fails the test.
// Run with:  npx tsx tests/sip-room-name.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';

interface Posted {
  source: string;
  event: string;
  message: string;
  level: string;
  metadata: Record<string, unknown>;
}
const posted: Posted[] = [];
const networkAttempts: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url === 'http://web.invalid/api/events') {
    posted.push(JSON.parse(String(init?.body)) as Posted);
    return new Response('{}', { status: 200 });
  }
  networkAttempts.push(url);
  throw new Error(`network attempt in a unit test: ${url}`);
}) as typeof fetch;

const consoleLines: string[] = [];
const savedLog = console.log;
console.log = (...args: unknown[]) => {
  consoleLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
};

const { sipRoomNameShape, reportUnsuffixedSipRoom, LIVEKIT_ID_ALPHABET, SIP_ROOM_UNSUFFIXED_EVENT, SIP_ROOM_UNSUFFIXED_MESSAGE } =
  await import('../src/sip-room-name.js');
const { remoteLog } = await import('../src/remote-log.js');
const { runWithSession, callIdFromRoomName } = await import('../src/session-context.js');

const say = (m: string) => process.stderr.write(`  ok - ${m}\n`);
const flush = () => new Promise((r) => setTimeout(r, 30));

const NUMBER = '+15550001234';
const DIGITS = NUMBER.slice(1);
const BUSINESS = '+15550009876';
const SUFFIX = 'Xk3mP9qRt2Wz'; // 12 chars, all in LiveKit's alphabet

// ── 1. The alphabet: 57 distinct chars, none of 0 1 I O l ────────────────────
assert.equal(LIVEKIT_ID_ALPHABET.length, 57);
assert.equal(new Set(LIVEKIT_ID_ALPHABET).size, 57);
for (const c of '01IOl') assert.ok(!LIVEKIT_ID_ALPHABET.includes(c), `alphabet excludes ${c}`);
for (const c of SUFFIX) assert.ok(LIVEKIT_ID_ALPHABET.includes(c), `sample suffix char ${c} is in the alphabet`);
say('alphabet: 57 chars, no 0 1 I O l');

// ── 2. Shapes ───────────────────────────────────────────────────────────────
const cases: Array<[string, 'suffixed' | 'unsuffixed' | 'not_sip']> = [
  // LiveKit individual dispatch: <prefix>_<number>_<suffix>
  [`call-_${NUMBER}_${SUFFIX}`, 'suffixed'],
  [`call_${NUMBER}_${SUFFIX}`, 'suffixed'],
  [`my_room_prefix_${NUMBER}_${SUFFIX}`, 'suffixed'],
  [`${NUMBER}_${SUFFIX}`, 'suffixed'], // empty prefix: no leading "_"
  [`call-_${DIGITS}_${SUFFIX}`, 'suffixed'], // number without "+"
  [`call-_anonymous_${SUFFIX}`, 'suffixed'], // withheld caller token
  // no_randomness: the suffix is gone
  [`call-_${NUMBER}`, 'unsuffixed'],
  [`call_${NUMBER}`, 'unsuffixed'],
  [NUMBER, 'unsuffixed'],
  ['call-_anonymous', 'unsuffixed'],
  // a 12-digit number made only of 2-9 looks like a suffix: still unsuffixed
  ['call-_972523456789', 'unsuffixed'],
  ['call_972523456789', 'unsuffixed'],
  // wrong suffix length
  [`call-_${NUMBER}_${SUFFIX.slice(0, 11)}`, 'unsuffixed'],
  [`call-_${NUMBER}_${SUFFIX}a`, 'unsuffixed'],
  // a char outside the alphabet
  ...[...'01IOl'].map((c): [string, 'unsuffixed'] => [`call-_${NUMBER}_${SUFFIX.slice(0, 11)}${c}`, 'unsuffixed']),
  [`call-_${NUMBER}_${SUFFIX.slice(0, 11)}-`, 'unsuffixed'],
  ['', 'unsuffixed'],
  // our own rooms (web-minted): never a SIP dispatch name, whatever the tail
  [`callme__mock-user__${SUFFIX}`, 'not_sip'],
  ['callme__mock-user__lx2k9a', 'not_sip'],
  ['campaign__mock-camp__mock-contact__1', 'not_sip'],
  ['campaign__mock-camp__mock-contact__test1700000000000', 'not_sip'],
  ['livetest-mock-user-lx2k9a', 'not_sip'],
  ['voicetest-mock-user-lx2k9a', 'not_sip'],
  ['votry-mockrand', 'not_sip'],
];
for (const [name, want] of cases) assert.equal(sipRoomNameShape(name), want, `shape of "${name}"`);
say(`shapes: ${cases.length} names`);

// ── 3. The hook: one event, no room name, no number ─────────────────────────
const UNSUFFIXED_ROOM = `call-_${NUMBER}`;
const SUFFIXED_ROOM = `call-_${NUMBER}_${SUFFIX}`;
const SIP = { kind: 'sip' as const, calledNumber: BUSINESS, channel: 'pstn' as const };
// Presence control: the room name passed in DOES contain the caller's number.
assert.ok(UNSUFFIXED_ROOM.includes(DIGITS));

function noNumberNoRoom(text: string, where: string): void {
  for (const d of [DIGITS, BUSINESS.slice(1)]) {
    for (let i = 0; i + 7 <= d.length; i++) assert.ok(!text.includes(d.slice(i, i + 7)), `${where}: no 7-digit slice of ${d}\n${text}`);
  }
  assert.ok(!text.includes(UNSUFFIXED_ROOM), `${where}: no room name\n${text}`);
}

const session = { origin: SIP, callId: callIdFromRoomName(UNSUFFIXED_ROOM), jobId: 'AJ_mockJob001' };
await runWithSession(session, async () => {
  // Control: an ordinary event in this session DOES get the dialled number
  // injected (origin.calledNumber), so its absence below is the hook's doing.
  await remoteLog('agent', 'probe_control', 'probe', 'info', {});
  assert.equal(posted.length, 1);
  assert.ok(JSON.stringify(posted[0]).includes(BUSINESS.slice(1)), 'control: the session origin carries the dialled number');
  posted.length = 0;
  consoleLines.length = 0;

  assert.equal(reportUnsuffixedSipRoom(SIP, UNSUFFIXED_ROOM, remoteLog), true);
  await flush();
});
assert.equal(posted.length, 1, 'exactly one event posted');
const ev = posted[0]!;
assert.equal(ev.event, SIP_ROOM_UNSUFFIXED_EVENT);
assert.equal(ev.event, 'sip_room_unsuffixed');
assert.equal(ev.level, 'error');
assert.equal(ev.source, 'agent');
assert.equal(ev.message, SIP_ROOM_UNSUFFIXED_MESSAGE);
assert.deepEqual(ev.metadata, { origin: { kind: 'sip' }, callId: session.callId, job_id: session.jobId }, 'metadata: origin kind + correlation ids only');
noNumberNoRoom(JSON.stringify(ev), 'posted event');
noNumberNoRoom(consoleLines.join('\n'), 'console mirror');
say('unsuffixed inbound SIP: one error event, no room name, no number');

// No event: suffixed SIP, our own rooms on a SIP origin, non-SIP origins, no name.
posted.length = 0;
const quiet: Array<[Parameters<typeof reportUnsuffixedSipRoom>[0], string | undefined]> = [
  [SIP, SUFFIXED_ROOM],
  [SIP, 'callme__mock-user__lx2k9a'], // a "call me" room is origin call_me (src/origin.ts); quiet even on a SIP origin
  [SIP, 'campaign__mock-camp__mock-contact__1'],
  [SIP, undefined],
  [SIP, ''],
  [{ kind: 'web', userId: 'mock-user' }, UNSUFFIXED_ROOM],
  [{ kind: 'campaign', campaignId: 'c', contactId: 'k', userId: '' }, UNSUFFIXED_ROOM],
  [{ kind: 'outbound_test', agentId: 'a', userId: 'u' }, UNSUFFIXED_ROOM],
  [{ kind: 'voice_test', userId: 'u' }, UNSUFFIXED_ROOM],
  [{ kind: 'unknown' }, UNSUFFIXED_ROOM],
];
for (const [origin, room] of quiet) assert.equal(reportUnsuffixedSipRoom(origin, room, remoteLog), false, `quiet: ${origin.kind} ${room}`);
await flush();
assert.equal(posted.length, 0, 'no event for any of the quiet cases');
say(`quiet: ${quiet.length} cases, no event`);

// Never throws: a throwing or rejecting logger leaves the call alone.
assert.equal(reportUnsuffixedSipRoom(SIP, UNSUFFIXED_ROOM, () => { throw new Error('boom'); }), false);
assert.equal(reportUnsuffixedSipRoom(SIP, UNSUFFIXED_ROOM, () => Promise.reject(new Error('boom'))), true);
await flush();
say('never throws (sync throw, rejected promise)');

// Wired in agent.ts, once, right after the session context is entered.
const agentSrc = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
const calls = agentSrc.match(/reportUnsuffixedSipRoom\(origin, ctx\.room\.name, remoteLog\);/g) ?? [];
assert.equal(calls.length, 1, 'agent.ts calls the hook once');
assert.ok(
  agentSrc.indexOf('reportUnsuffixedSipRoom(origin') > agentSrc.indexOf('enterSession({ origin, ...callIds('),
  'agent.ts: after enterSession (the event carries the call id)',
);
say('agent.ts: one call, after enterSession');

assert.deepEqual(networkAttempts, [], 'no network attempt');
console.log = savedLog;
process.stderr.write('sip-room-name: all ok\n');
