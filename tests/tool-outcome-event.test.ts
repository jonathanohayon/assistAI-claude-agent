// The `tool_outcome` remote event: one event per NOT_KNOWN outcome of a
// calendar / contacts / orders tool, and on the first DONE per family per
// call. This first version is the PROBE: it records every /api/events
// request the tools make today and shows that no `tool_outcome` event is sent.
//
// Mock web only: fetch is replaced, no real host, no real key.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { withExplicitDay } from './helpers/day-said.js';

process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';

const { makeCalendarTools } = await import('../tools/calendar.js');
const { makeOrdersTools } = await import('../tools/orders.js');

type Script = { status: number; body: string } | { throws: unknown };
let script: Script = { status: 200, body: '{}' };
const events: { event?: unknown }[] = [];
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (new URL(url).pathname === '/api/events') {
    events.push(JSON.parse(String(init?.body ?? '{}')) as { event?: unknown });
    return new Response('{}', { status: 200 });
  }
  if ('throws' in script) throw script.throws;
  return new Response(script.body, { status: script.status });
}) as typeof fetch;
const json = (status: number, body: unknown): Script => ({ status, body: JSON.stringify(body) });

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

const DAY = '2026-12-01';
const tools = () => ({
  ...makeCalendarTools({
    dialedPhone: '+15550000000',
    tenantUserId: '',
    getCallerPhone: () => '+15550000001',
    now: () => new Date('2026-11-01T10:00:00Z'),
  }),
  ...makeOrdersTools({ dialedPhone: '+15550000000', tenantUserId: '', getCallerPhone: () => '+15550000001' }),
});
const ARGS: Record<string, unknown> = {
  check_availability: { date: DAY, duration: 30 },
  list_available_dates: { after: DAY },
  find_appointment: { phone: '+15550000001' },
  book_appointment: { name: 'Mock Client', date: DAY, time: '10:00', duration: 30 },
  cancel_appointment: { event_id: 'evt_mock1' },
  reschedule_appointment: { event_id: 'evt_mock1', new_date: DAY, new_time: '10:00' },
  save_contact: { name: 'Mock Client' },
  record_order: { item: 'Mock item' },
};

test('probe: today no tool sends a tool_outcome event (failure and success)', async () => {
  for (const name of Object.keys(ARGS)) {
    for (const s of [{ throws: new TypeError('fetch failed') }, json(500, {}), json(200, {}), json(200, { success: true })]) {
      script = s;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const tool = (tools() as any)[name];
      await quiet(() => tool.execute(withExplicitDay(tool, ARGS[name]), {}) as Promise<string>);
    }
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events.filter((e) => e.event === 'tool_outcome'), []);
});
