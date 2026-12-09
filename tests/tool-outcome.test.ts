// Probe: what the calendar / order tools tell the model TODAY when the web's
// answer is empty, partial or a failure. Each assertion pins a false or
// misleading output, so the harness provably sees it before it is changed.
//
// Mock web only: fetch is replaced, no real host, no real key.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { withExplicitDay } from './helpers/day-said.js';

process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';

const { makeCalendarTools } = await import('../tools/calendar.js');
const { makeOrdersTools } = await import('../tools/orders.js');

let nextStatus = 200;
let nextBody = '{}';
globalThis.fetch = (async () => new Response(nextBody, { status: nextStatus })) as typeof fetch;
const answer = (status: number, body: unknown) => {
  nextStatus = status;
  nextBody = typeof body === 'string' ? body : JSON.stringify(body);
};

const realLog = console.log;
const realError = console.error;
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  console.log = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = realLog;
    console.error = realError;
  }
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (tool: any, args: unknown) => quiet(() => tool.execute(withExplicitDay(tool, args), {}) as Promise<string>);

const cal = makeCalendarTools({
  dialedPhone: '+15550000000',
  tenantUserId: '',
  getCallerPhone: () => '+15550000001',
  now: () => new Date('2026-11-01T10:00:00Z'),
});
const orders = makeOrdersTools({ dialedPhone: '+15550000000', tenantUserId: '', getCallerPhone: () => '+15550000001' });

test('probe: cancel_appointment on an empty 200 claims the cancellation', async () => {
  answer(200, {});
  assert.equal(await run(cal.cancel_appointment, { event_id: 'evt_mock1' }), 'RDV annulé.');
});

test('probe: reschedule_appointment on a 200 without success claims the move', async () => {
  answer(200, { summary: null });
  const out = await run(cal.reschedule_appointment, { event_id: 'evt_mock1', new_date: '2026-12-01', new_time: '10:00' });
  assert.ok(out.startsWith('RDV déplacé'), out);
});

test('probe: check_availability on an empty 200 says there is no slot', async () => {
  answer(200, {});
  const out = await run(cal.check_availability, { date: '2026-12-01', duration: 30 });
  assert.ok(out.startsWith('Aucun créneau disponible'), out);
});

test('probe: record_order on a 500 promises a retry that does not exist', async () => {
  answer(500, { error: 'mock' });
  const out = await quiet(() => orders.record_order.execute({ item: 'Mock item' }, {} as never) as Promise<string>);
  assert.ok(out.includes('je réessaie plus tard'), out);
});
