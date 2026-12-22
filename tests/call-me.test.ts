// "Call me" (V7b) origin on the worker: detection, config path, routing.
// Mock ids/numbers only. Run with:  npx tsx tests/call-me.test.ts
import assert from 'node:assert/strict';

import { callEndSkipped, callMeOriginOn } from '../src/call-me.js';
import { callMeFromRoomName, detectOrigin, parseCallMeMeta } from '../src/origin.js';
import { transferEligible } from '../src/transfer.js';
import { inboundTestEndOf, sendInboundCallEnd } from '../src/voice-test.js';
import type { SessionOrigin } from '../src/types.js';

// The switch CALL_ME_ORIGIN: the web switches' parse (trim + lowercase, exactly "on").
for (const raw of [undefined, '', 'off', 'OFF', 'true', '1', 'yes', 'onn', 'o n']) {
  assert.equal(callMeOriginOn(raw), false, `off: ${JSON.stringify(raw)}`);
}
for (const raw of ['on', 'ON', 'On', ' on ', '\ton\n']) {
  assert.equal(callMeOriginOn(raw), true, `on: ${JSON.stringify(raw)}`);
}
delete process.env['CALL_ME_ORIGIN'];
assert.equal(callMeOriginOn(), false, 'unset env → off');
process.env['CALL_ME_ORIGIN'] = ' On ';
assert.equal(callMeOriginOn(), true, 'env read at call time');
delete process.env['CALL_ME_ORIGIN'];

const UID = '00000000-0000-0000-0000-00000000000a';
const meta = JSON.stringify({ source: 'call_me', userId: UID });

// metadata + room name parsing
assert.deepEqual(parseCallMeMeta(meta), { kind: 'call_me', userId: UID });
assert.equal(parseCallMeMeta(JSON.stringify({ source: 'web', userId: UID })), null);
assert.equal(parseCallMeMeta(JSON.stringify({ source: 'call_me' })), null, 'userId required');
assert.equal(parseCallMeMeta('not json'), null);
assert.deepEqual(callMeFromRoomName(`callme__${UID}__loyw3v28`), { kind: 'call_me', userId: UID });
assert.equal(callMeFromRoomName('campaign__c__k__1'), null);
assert.equal(callMeFromRoomName('callme__'), null);

// detectOrigin: the owner's leg is a SIP participant WITH trunk attributes;
// call_me must win, or the call would be taken for an inbound one
type P = { identity: string; attributes: Record<string, string>; metadata?: string };
const ctxWith = (opts: { jobMeta?: string; room?: string; participants?: P[] }) =>
  ({
    job: { metadata: opts.jobMeta ?? '' },
    room: { name: opts.room ?? 'room-x', remoteParticipants: new Map((opts.participants ?? []).map((p) => [p.identity, p])) },
  }) as never;
const sipLeg: P = {
  identity: 'callee-callme',
  attributes: { 'sip.phoneNumber': '+972500000000', 'sip.trunkPhoneNumber': '+97220000000' },
  metadata: meta,
};

const INBOUND: SessionOrigin = { kind: 'sip', calledNumber: '+97220000000', channel: 'pstn' };

// ── Switch OFF (unset): a call-me leg behaves exactly as on main — origin
// sip by the leg's trunk number, config by that number, the recap sent.
delete process.env['CALL_ME_ORIGIN'];
const room = `callme__${UID}__loyw3v28`;
for (const [label, c] of [
  ['participant metadata', ctxWith({ room, participants: [sipLeg] })],
  ['job metadata', ctxWith({ jobMeta: meta, room, participants: [sipLeg] })],
] as const) {
  assert.deepEqual(await detectOrigin(c, 50), INBOUND, `off: ${label} → origin sip`);
}
// no SIP leg yet: no call_me either (the room name / job metadata are ignored)
assert.deepEqual(await detectOrigin(ctxWith({ jobMeta: meta, room }), 50), { kind: 'unknown' }, 'off: no call_me from room name / job metadata');
for (const off of ['', 'off', 'true', '1']) {
  process.env['CALL_ME_ORIGIN'] = off;
  assert.deepEqual(await detectOrigin(ctxWith({ room, participants: [sipLeg] }), 50), INBOUND, `off (${JSON.stringify(off)})`);
}
delete process.env['CALL_ME_ORIGIN'];
// the recap: not skipped, and the ordinary postCallEnd with the line's number
{
  assert.equal(callEndSkipped(INBOUND), false, 'off: the end is posted');
  const posted: unknown[][] = [];
  await sendInboundCallEnd(
    inboundTestEndOf(INBOUND, null),
    {
      transcript: [],
      fromNumber: '+972500000000',
      toNumber: '+97220000000',
      userId: undefined,
      channel: 'pstn',
      durationSeconds: 12,
      engine: { provider: 'mock', model: 'mock' },
    },
    {
      postCallEnd: (async (...args: unknown[]) => {
        posted.push(args);
      }) as never,
      postVoiceTestEnd: (async () => {
        throw new Error('no voice-test end on an inbound call');
      }) as never,
    },
  );
  assert.equal(posted.length, 1, 'off: one postCallEnd (the recap)');
  assert.equal(posted[0]![2], '+97220000000', 'off: recap toNumber = the line number');
  assert.equal(posted[0]![4], 'pstn');
}
// call_me: an end IS posted (a marked test end: tests/call-me-rules.test.ts)
assert.equal(callEndSkipped({ kind: 'call_me', userId: UID }), false, 'call_me: its minutes must count');
assert.equal(callEndSkipped({ kind: 'outbound_test', agentId: 'a', userId: UID }), true, 'outbound_test unchanged');
assert.equal(callEndSkipped({ kind: 'web', userId: UID }), false);
assert.equal(callEndSkipped({ kind: 'campaign', campaignId: 'c', contactId: 'k', userId: UID }), false);

// ── Switch ON: the call_me origin.
process.env['CALL_ME_ORIGIN'] = 'on';
assert.deepEqual(await detectOrigin(ctxWith({ jobMeta: meta }), 50), { kind: 'call_me', userId: UID }, 'job metadata');
assert.deepEqual(await detectOrigin(ctxWith({ room: `callme__${UID}__x` }), 50), { kind: 'call_me', userId: UID }, 'room name');
assert.deepEqual(await detectOrigin(ctxWith({ participants: [sipLeg] }), 50), { kind: 'call_me', userId: UID }, 'participant metadata beats SIP attributes');
// a real inbound SIP call is unchanged
assert.deepEqual(
  await detectOrigin(ctxWith({ participants: [{ ...sipLeg, metadata: '' }] }), 50),
  { kind: 'sip', calledNumber: '+97220000000', channel: 'pstn' },
);

// config path: the receptionist persona by userId (same as the web test)
{
  const seen: string[] = [];
  process.env['APP_URL'] = 'https://example.test';
  process.env['INTERNAL_SECRET'] = 'test-secret';
  globalThis.fetch = (async (url: string) => {
    seen.push(String(url));
    return new Response(JSON.stringify({ instructions: 'x' }), { status: 200 });
  }) as typeof fetch;
  const { fetchConfig } = await import('../src/config-fetcher.js');
  const log = console.log;
  console.log = () => {};
  await fetchConfig({ kind: 'call_me', userId: UID });
  // off: the origin is sip → config by the line's number, as on main
  await fetchConfig(INBOUND);
  console.log = log;
  assert.equal(seen[0], `https://example.test/api/agent/config?userId=${UID}`);
  assert.equal(seen[1], `https://example.test/api/agent/config?phone=${encodeURIComponent('+97220000000')}`, 'off: config by the line number');
}

// no transfer on a call-me (it's the owner testing their own line)
assert.equal(transferEligible({ originKind: 'call_me', channel: undefined, transferNumber: '+97230000000' }), false);

console.log('ALL CALL-ME TESTS PASSED');
