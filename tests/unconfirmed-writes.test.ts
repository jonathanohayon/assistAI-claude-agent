// The owner recap line for an unconfirmed write, worker half: every write
// whose outcome is NOT_KNOWN is recorded per call and sent in the call-end
// payload as `unconfirmedWrites`; NEXT-WITH-CHANNEL follows the web's
// `canDeliverOwnerRecap` (absent → today's hasOwnerChannel reading).
//
// PROBE (first commit): today's payload has no `unconfirmedWrites` and the
// NOT_KNOWN next step follows hasOwnerChannel only.
//
// Mock web only: fetch is replaced, no real host, no real key.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { withExplicitDay } from './helpers/day-said.js';

process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';

const { makeCalendarTools } = await import('../tools/calendar.js');
const { buildCallEndPayload } = await import('../src/post-call.js');
const { TOOL_SENTENCES } = await import('../src/tool-outcome.js');

let status = 500;
globalThis.fetch = (async () => new Response('{"error":"mock"}', { status })) as typeof fetch;

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const l = console.log;
  console.log = () => undefined;
  try {
    return await fn();
  } finally {
    console.log = l;
  }
};

const BASE = {
  callId: 'mock-call-id',
  transcript: [{ role: 'user' as const, text: 'mock' }],
  fromNumber: '+15550000001',
  toNumber: '+15550000002',
};

test('probe: today the call-end payload has no unconfirmedWrites key', () => {
  const built = buildCallEndPayload(BASE);
  assert.deepEqual(Object.keys(built).sort(), ['callId', 'fromNumber', 'toNumber', 'transcript']);
});

test('probe: today the NOT_KNOWN next step follows hasOwnerChannel, whatever canDeliverOwnerRecap says', async () => {
  status = 500;
  const tools = makeCalendarTools({
    dialedPhone: '+15550000000',
    tenantUserId: '',
    getCallerPhone: () => '+15550000001',
    hasOwnerChannel: true,
    // Not read by today's tools.
    ...({ canDeliverOwnerRecap: false } as Record<string, unknown>),
  });
  const tool = tools.cancel_appointment;
  const out = await quiet(() => tool.execute(withExplicitDay(tool, { event_id: 'evt_mock1' }), {} as never) as Promise<string>);
  assert.ok(out.includes(TOOL_SENTENCES.NEXT_WITH_CHANNEL.fr));
});
