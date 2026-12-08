import assert from 'node:assert/strict';

import { callIdFromRoomName, currentCallId, runWithSession, type SessionContext } from '../src/session-context.js';

// The usage event (/api/agent/usage) carries the SAME hashed call id as every
// other event of the call: remote-log metadata.callId, the x-call-id header
// and the /api/calls/end `callId` (stored as calls.call_id on the web). The
// web joins the usage event to its calls row on that id.

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: string;
}
const sent: Sent[] = [];
process.env['APP_URL'] = 'https://example.test';
process.env['INTERNAL_SECRET'] = 'test-secret';
globalThis.fetch = (async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
  sent.push({ url, headers: { ...(init?.headers ?? {}) }, body: init?.body ?? '' });
  return new Response('{}', { status: 200 });
}) as typeof fetch;

const { buildUsagePayload, reportUsage, usageCallId } = await import('../src/usage-report.js');
const { remoteLog } = await import('../src/remote-log.js');
const { buildCallEndPayload } = await import('../src/post-call.js');

const origLog = console.log;
console.log = () => {};

// Mock room names, one per origin kind (no real data).
const cases: Array<{ room: string; origin: Record<string, unknown> }> = [
  { room: 'call-_+972500000000_AbC123xyz', origin: { kind: 'sip', calledNumber: '+972500000001', channel: 'pstn' } },
  { room: 'livetest-mock-user-1', origin: { kind: 'web', userId: 'mock-user-1' } },
  { room: 'campaign__mock-camp__mock-contact__1', origin: { kind: 'campaign', campaignId: 'mock-camp', contactId: 'mock-contact', userId: '' } },
  { room: 'livetest-outbound-mock', origin: { kind: 'outbound_test', userId: 'mock-user-2' } },
  { room: 'voicetest-mock', origin: { kind: 'voice_test', userId: 'mock-user-3' } },
  { room: 'room-mock-unknown', origin: { kind: 'unknown' } },
];

for (const { room, origin } of cases) {
  const kind = String(origin['kind']);
  const hashed = callIdFromRoomName(room);
  const usage = {
    callId: '',
    provider: 'openai' as const,
    model: 'gpt-realtime-2',
    inputTokensTotal: 1200,
    cachedInputTokens: 300,
    outputTokens: 450,
    costUsd: 0.0345,
    durationSeconds: 61.7,
    ...(kind === 'web' ? { userId: 'mock-user-1' } : {}),
    ...(kind === 'sip' ? { toNumber: '+972500000001' } : {}),
  };
  sent.length = 0;
  let callEndId: string | undefined;

  // Same session context as agent.ts entry() sets (enterSession).
  const ctx = { origin, callId: hashed } as unknown as SessionContext;
  await runWithSession(ctx, async () => {
    await remoteLog('agent', 'call_transfer', 'mock', 'info', { ok: true });
    await reportUsage({ ...usage, callId: usageCallId(room) });
    callEndId = buildCallEndPayload({
      callId: currentCallId(),
      transcript: [],
      fromNumber: '',
      toNumber: '',
    }).callId;
  });

  const logReq = sent.find((s) => (JSON.parse(s.body) as Record<string, unknown>)['event'] === 'call_transfer');
  const usageReq = sent.find((s) => s.url.endsWith('/api/agent/usage'));
  assert.ok(logReq, `${kind}: remote-log request recorded`);
  assert.ok(usageReq, `${kind}: usage request recorded`);
  const usageBody = JSON.parse(usageReq.body) as Record<string, unknown>;
  const logMeta = (JSON.parse(logReq.body) as { metadata: Record<string, unknown> }).metadata;

  // the usage event's callId is the call's hashed id, the same everywhere
  assert.equal(usageBody['callId'], hashed, `${kind}: usage callId is the hash`);
  assert.match(String(usageBody['callId']), /^[0-9a-f]{16}$/, `${kind}: 16 hex`);
  assert.notEqual(usageBody['callId'], room, `${kind}: never the raw room name`);
  assert.equal(usageBody['callId'], logMeta['callId'], `${kind}: same id as remote-log metadata.callId`);
  assert.equal(usageBody['callId'], callEndId, `${kind}: same id as the calls/end callId`);
  assert.equal(usageBody['callId'], usageReq.headers['x-call-id'], `${kind}: same id as x-call-id`);

  // every other field byte-identical to main (which sent the raw room name):
  // same keys, same order, same values; only callId's value changes.
  const mainPayload = buildUsagePayload({ ...usage, callId: room })!;
  assert.equal(usageReq.body, JSON.stringify({ ...mainPayload, callId: hashed }), `${kind}: body byte-identical but callId`);
}

// outside the call's session context (a teardown callback run from another
// async chain): the same function gives the same hashed id from the room name
for (const { room } of cases) {
  assert.equal(usageCallId(room), callIdFromRoomName(room));
}

// inside a context the session's id is used as is (never hashed twice)
await runWithSession({ callId: 'abcdef0123456789' }, async () => {
  assert.equal(usageCallId('call-_+972500000000_AbC123xyz'), 'abcdef0123456789');
});

// no room name: still a hashed id, never a raw placeholder
assert.match(usageCallId(undefined), /^[0-9a-f]{16}$/);

// agent.ts (not importable in a test: it starts the worker) reports usage
// through usageCallId, never with the raw room name. Complements the
// behavioural checks above, which cover the function it calls.
{
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  const call = src.slice(src.indexOf('await reportUsage({'), src.indexOf('await reportUsage({') + 120);
  assert.match(call, /callId: usageCallId\(ctx\.room\.name\),/);
  assert.equal(/callId:\s*ctx\.room\.name/.test(src), false, 'no raw room name sent as a call id');
}

console.log = origLog;
console.log('usage-call-id: ok');
