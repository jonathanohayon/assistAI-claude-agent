// The owner recap line for an unconfirmed write, worker half: every write
// whose outcome is NOT_KNOWN is recorded per call and sent in the call-end
// payload as `unconfirmedWrites`; NEXT-WITH-CHANNEL follows the web's
// `canDeliverOwnerRecap` (absent → today's hasOwnerChannel reading).
//
// The first commit of this file probed today's behaviour: no
// `unconfirmedWrites` key, and the next step following hasOwnerChannel even
// when canDeliverOwnerRecap said false (flipped below).
//
// Mock web only: fetch is replaced, no real host, no real key.
import assert from 'node:assert/strict';
import { foundEvents } from './helpers/found-events.js';
import { test } from 'node:test';

import { withExplicitDay } from './helpers/day-said.js';

process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';

const { makeCalendarTools } = await import('../tools/calendar.js');
const { makeOrdersTools } = await import('../tools/orders.js');
const { buildCallEndPayload } = await import('../src/post-call.js');
const { TOOL_SENTENCES } = await import('../src/tool-outcome.js');
const { canPromiseOwnerRecap } = await import('../src/owner-channel.js');
const {
  makeUnconfirmedWrites,
  slotOfStart,
  unconfirmedEntry,
  withUnconfirmedWrites,
  UNCONFIRMED_WRITES_MAX,
} = await import('../src/unconfirmed-writes.js');

// ---- mocked fetch: one scripted answer per path ----

type Answer = { status: number; body: unknown } | { throws: true };
const answers = new Map<string, Answer>();
const NOT_KNOWN: Answer = { status: 500, body: { error: 'mock' } };
const DONE: Answer = { status: 200, body: { success: true } };
const REFUSED: Answer = { status: 400, body: { error: 'Date invalide : format attendu YYYY-MM-DD.' } };
globalThis.fetch = (async (url: string) => {
  const a = answers.get(new URL(url).pathname) ?? NOT_KNOWN;
  if ('throws' in a) throw new TypeError('fetch failed');
  return new Response(JSON.stringify(a.body), { status: a.status });
}) as typeof fetch;

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const l = console.log;
  const e = console.error;
  console.log = () => undefined;
  console.error = () => undefined;
  try {
    return await fn();
  } finally {
    console.log = l;
    console.error = e;
  }
};

const CALLER_PHONE = '+15550000001';
const CALLER_NAME = 'Mock Client';
const TZ = 'Europe/Paris';

/** A NEW call: its own log, shared by its calendar and orders tools. */
const newCall = (f: { hasOwnerChannel?: unknown; canDeliverOwnerRecap?: unknown } = {}) => {
  const log = makeUnconfirmedWrites(TZ);
  // Cancel and reschedule take only ids already returned in this call.
  for (const id of ['evt_mock1', 'evt_mock2', 'evt_mock9']) log.noteFound(id, undefined);
  const common = {
    dialedPhone: '+15550000000',
    tenantUserId: '',
    getCallerPhone: () => CALLER_PHONE,
    hasOwnerChannel: f.hasOwnerChannel,
    canDeliverOwnerRecap: f.canDeliverOwnerRecap,
    unconfirmedWrites: log,
  };
  const tools = {
    ...makeCalendarTools({ ...common, now: () => new Date('2026-11-01T10:00:00Z'), timeZone: TZ }),
    ...makeOrdersTools(common),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const run = (name: string, args: unknown, a: Answer): Promise<string> => {
    for (const p of ['/api/calendar/book', '/api/calendar/cancel', '/api/calendar/reschedule', '/api/orders/record', '/api/calendar/find', '/api/sheets/contact']) {
      answers.set(p, a);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tool = (tools as any)[name];
    return quiet(() => tool.execute(withExplicitDay(tool, args), {}) as Promise<string>);
  };
  return { log, run, tools };
};

const BOOK = { name: CALLER_NAME, date: '2026-12-01', time: '10:00', duration: 30 };
const CANCEL = { event_id: 'evt_mock1' };
const MOVE = { event_id: 'evt_mock2', new_date: '2026-12-03', new_time: '15:30' };
const ORDER = { item: 'Mock item', name: CALLER_NAME };

const CASES = [
  { name: 'book_appointment', args: BOOK, entry: { tool: 'book', outcome: 'not_known', date: '2026-12-01', time: '10:00' } },
  { name: 'cancel_appointment', args: CANCEL, entry: { tool: 'cancel', outcome: 'not_known', eventId: 'evt_mock1' } },
  { name: 'reschedule_appointment', args: MOVE, entry: { tool: 'move', outcome: 'not_known', date: '2026-12-03', time: '15:30', eventId: 'evt_mock2' } },
  { name: 'record_order', args: ORDER, entry: { tool: 'order', outcome: 'not_known' } },
] as const;

// ---- recording, per tool ----

for (const c of CASES) {
  test(`${c.name}: a NOT_KNOWN records exactly one entry with its own fields`, async () => {
    const call = newCall();
    await call.run(c.name, c.args, NOT_KNOWN);
    assert.deepEqual(call.log.list(), [c.entry]);
  });

  test(`${c.name}: a thrown fetch (NOT_KNOWN) records one entry`, async () => {
    const call = newCall();
    await call.run(c.name, c.args, { throws: true });
    assert.deepEqual(call.log.list(), [c.entry]);
  });

  test(`${c.name}: DONE records nothing`, async () => {
    const call = newCall();
    await call.run(c.name, c.args, DONE);
    assert.deepEqual(call.log.list(), []);
  });

  if (c.name !== 'record_order') {
    // The orders route has no refusal: any non-2xx is NOT_KNOWN.
    test(`${c.name}: REFUSED records nothing`, async () => {
      const call = newCall();
      const out = await call.run(c.name, c.args, REFUSED);
      assert.ok(out.includes('Date invalide'), 'the refusal is handed back');
      assert.deepEqual(call.log.list(), []);
    });
  }

  test(`${c.name}: the same intent again adds nothing`, async () => {
    const call = newCall();
    await call.run(c.name, c.args, NOT_KNOWN);
    await call.run(c.name, c.args, NOT_KNOWN);
    await call.run(c.name, c.args, NOT_KNOWN);
    assert.equal(call.log.list().length, 1);
  });

  test(`${c.name}: no caller name or number in the entries`, async () => {
    const call = newCall();
    await call.run(c.name, c.args, NOT_KNOWN);
    const sent = JSON.stringify(call.log.list());
    assert.ok(!sent.includes(CALLER_NAME));
    assert.ok(!sent.includes(CALLER_PHONE));
    assert.ok(!sent.includes('5550000001'));
    for (const e of call.log.list()) {
      assert.deepEqual(
        Object.keys(e).filter((k) => !['tool', 'outcome', 'date', 'time', 'eventId'].includes(k)),
        [],
      );
    }
  });
}

test('save_contact NOT_KNOWN is not recorded', async () => {
  const call = newCall();
  await call.run('save_contact', { name: CALLER_NAME }, NOT_KNOWN);
  assert.deepEqual(call.log.list(), []);
});

test('two different intents record two entries, in order', async () => {
  const call = newCall();
  await call.run('book_appointment', BOOK, NOT_KNOWN);
  await call.run('book_appointment', { ...BOOK, time: '11:00' }, NOT_KNOWN);
  await call.run('cancel_appointment', CANCEL, NOT_KNOWN);
  await call.run('cancel_appointment', { event_id: 'evt_mock9' }, NOT_KNOWN);
  await call.run('record_order', ORDER, NOT_KNOWN);
  await call.run('record_order', { item: 'Other mock item' }, NOT_KNOWN);
  assert.deepEqual(
    call.log.list().map((e) => [e.tool, e.time ?? e.eventId ?? '']),
    [
      ['book', '10:00'],
      ['book', '11:00'],
      ['cancel', 'evt_mock1'],
      ['cancel', 'evt_mock9'],
      ['order', ''],
      ['order', ''],
    ],
  );
});

test('21 different NOT_KNOWN writes → capped at 20', async () => {
  const call = newCall();
  for (let i = 0; i < 21; i++) {
    call.log.noteFound(`evt_mock${i}`, undefined);
    await call.run('cancel_appointment', { event_id: `evt_mock${i}` }, NOT_KNOWN);
  }
  assert.equal(UNCONFIRMED_WRITES_MAX, 20);
  const list = call.log.list();
  assert.equal(list.length, 20);
  assert.equal(list[19]?.eventId, 'evt_mock19');
});

test('a new call starts empty (per-call isolation)', async () => {
  const first = newCall();
  await first.run('book_appointment', BOOK, NOT_KNOWN);
  assert.equal(first.log.list().length, 1);
  const second = newCall();
  assert.deepEqual(second.log.list(), []);
  // The same intent in the new call is recorded again (not a repeat there).
  await second.run('book_appointment', BOOK, NOT_KNOWN);
  assert.equal(second.log.list().length, 1);
  assert.equal(first.log.list().length, 1);
});

test('tools built without a shared log still record per call (private log)', async () => {
  const a = makeCalendarTools({ unconfirmedWrites: foundEvents(), dialedPhone: '+15550000000', tenantUserId: '' });
  const b = makeCalendarTools({ unconfirmedWrites: foundEvents(), dialedPhone: '+15550000000', tenantUserId: '' });
  answers.set('/api/calendar/cancel', NOT_KNOWN);
  await quiet(() => a.cancel_appointment.execute(CANCEL, {} as never) as Promise<string>);
  // A second set of tools (another call) does not see the first call's intent.
  const out = await quiet(() => b.cancel_appointment.execute(CANCEL, {} as never) as Promise<string>);
  assert.ok(out.includes(TOOL_SENTENCES.W_CANCEL.fr));
});

// ---- cancel: day / time from the same call's find_appointment ----

const FOUND: Answer = {
  status: 200,
  body: {
    events: [
      { eventId: 'evt_mock1', summary: 'RDV Mock', start: '2026-12-02T09:30:00+01:00' },
      { eventId: 'evt_allday', summary: 'RDV Mock', start: '2026-12-04' },
      { eventId: 'evt_naive', summary: 'RDV Mock', start: '2026-12-05T09:30:00' },
    ],
  },
};

test('cancel after find_appointment in the same call: date / time from its result (account zone)', async () => {
  const call = newCall();
  await call.run('find_appointment', { phone: CALLER_PHONE }, FOUND);
  await call.run('cancel_appointment', CANCEL, NOT_KNOWN);
  assert.deepEqual(call.log.list(), [
    { tool: 'cancel', outcome: 'not_known', date: '2026-12-02', time: '09:30', eventId: 'evt_mock1' },
  ]);
});

test('cancel without a find_appointment in the call: eventId only', async () => {
  const call = newCall();
  await call.run('cancel_appointment', CANCEL, NOT_KNOWN);
  assert.deepEqual(call.log.list(), [{ tool: 'cancel', outcome: 'not_known', eventId: 'evt_mock1' }]);
});

test('cancel: a find in ANOTHER call gives nothing', async () => {
  const other = newCall();
  await other.run('find_appointment', { phone: CALLER_PHONE }, FOUND);
  const call = newCall();
  await call.run('cancel_appointment', CANCEL, NOT_KNOWN);
  assert.deepEqual(call.log.list(), [{ tool: 'cancel', outcome: 'not_known', eventId: 'evt_mock1' }]);
});

test('cancel: a find that was NOT_KNOWN gives nothing', async () => {
  const call = newCall();
  await call.run('find_appointment', { phone: CALLER_PHONE }, NOT_KNOWN);
  await call.run('cancel_appointment', CANCEL, NOT_KNOWN);
  assert.deepEqual(call.log.list(), [{ tool: 'cancel', outcome: 'not_known', eventId: 'evt_mock1' }]);
});

test('cancel: an all-day start gives the date only; a start with no offset gives nothing', async () => {
  const call = newCall();
  await call.run('find_appointment', { phone: CALLER_PHONE }, FOUND);
  await call.run('cancel_appointment', { event_id: 'evt_allday' }, NOT_KNOWN);
  await call.run('cancel_appointment', { event_id: 'evt_naive' }, NOT_KNOWN);
  assert.deepEqual(call.log.list(), [
    { tool: 'cancel', outcome: 'not_known', date: '2026-12-04', eventId: 'evt_allday' },
    { tool: 'cancel', outcome: 'not_known', eventId: 'evt_naive' },
  ]);
});

test('slotOfStart reads the instant in the given zone', () => {
  assert.deepEqual(slotOfStart('2026-12-01T23:30:00Z', 'Asia/Jerusalem'), { date: '2026-12-02', time: '01:30' });
  assert.deepEqual(slotOfStart('2026-12-01T23:30:00Z', 'UTC'), { date: '2026-12-01', time: '23:30' });
  assert.deepEqual(slotOfStart('nope', 'UTC'), {});
  assert.deepEqual(slotOfStart(undefined, 'UTC'), {});
});

// ---- the contract, locally ----

test('a field that the web would reject is omitted, the entry kept', () => {
  assert.deepEqual(unconfirmedEntry('book', { date: '2026-02-30', time: '9:30' }), { tool: 'book', outcome: 'not_known' });
  assert.deepEqual(unconfirmedEntry('book', { date: 'demain', time: '24:00' }), { tool: 'book', outcome: 'not_known' });
  assert.deepEqual(unconfirmedEntry('move', { eventId: '   ' }), { tool: 'move', outcome: 'not_known' });
  assert.deepEqual(unconfirmedEntry('move', { eventId: 'x'.repeat(201) }), { tool: 'move', outcome: 'not_known' });
  assert.deepEqual(unconfirmedEntry('move', { eventId: 'x'.repeat(200) }).eventId?.length, 200);
  assert.deepEqual(unconfirmedEntry('book', { date: '2026-12-01', time: '23:59' }), {
    tool: 'book',
    outcome: 'not_known',
    date: '2026-12-01',
    time: '23:59',
  });
});

test('book with a time the web would reject: the entry goes without it', async () => {
  const call = newCall();
  await call.run('book_appointment', { ...BOOK, time: '10h00' }, NOT_KNOWN);
  assert.deepEqual(call.log.list(), [{ tool: 'book', outcome: 'not_known', date: '2026-12-01' }]);
});

// ---- the call-end payload ----

const BASE = {
  callId: 'mock-call-id',
  transcript: [{ role: 'user' as const, text: 'mock' }],
  fromNumber: '+15550000001',
  toNumber: '+15550000002',
};
const TODAY_KEYS = ['callId', 'fromNumber', 'toNumber', 'transcript'];

test('call-end payload: key ABSENT when no write was NOT_KNOWN (exact key set unchanged)', () => {
  assert.deepEqual(Object.keys(buildCallEndPayload(BASE)).sort(), TODAY_KEYS);
  assert.deepEqual(
    Object.keys(buildCallEndPayload({ ...BASE, extras: withUnconfirmedWrites(undefined, []) ?? {} })).sort(),
    TODAY_KEYS,
  );
  assert.equal(withUnconfirmedWrites(undefined, []), undefined, 'no extras → still undefined');
  assert.equal(withUnconfirmedWrites(undefined, undefined), undefined);
  const reach = { clientAgentReached: true };
  assert.equal(withUnconfirmedWrites(reach, []), reach, 'other extras unchanged');
  assert.deepEqual(
    Object.keys(buildCallEndPayload({ ...BASE, extras: { unconfirmedWrites: [] } })).sort(),
    TODAY_KEYS,
  );
});

test('call-end payload: key present with the entries, the other keys unchanged', async () => {
  const call = newCall();
  await call.run('book_appointment', BOOK, NOT_KNOWN);
  await call.run('record_order', ORDER, NOT_KNOWN);
  const extras = withUnconfirmedWrites({ clientAgentReached: false }, call.log.list());
  const built = buildCallEndPayload({ ...BASE, extras: extras! });
  assert.deepEqual(Object.keys(built).sort(), [...TODAY_KEYS, 'clientAgentReached', 'unconfirmedWrites'].sort());
  assert.equal(
    JSON.stringify((built as { unconfirmedWrites?: unknown }).unconfirmedWrites),
    '[{"tool":"book","outcome":"not_known","date":"2026-12-01","time":"10:00"},{"tool":"order","outcome":"not_known"}]',
  );
});

// ---- the flag: NEXT-WITH iff canDeliverOwnerRecap (absent → hasOwnerChannel) ----

const FLAG_CASES: [string, unknown, unknown, boolean][] = [
  ['key true, hasOwnerChannel false', true, undefined, true],
  ['key true, hasOwnerChannel true', true, true, true],
  ['key false, hasOwnerChannel true', false, true, false],
  ['key false, hasOwnerChannel false', false, undefined, false],
  ['key absent, hasOwnerChannel true', undefined, true, true],
  ['key absent, hasOwnerChannel absent', undefined, undefined, false],
  ['key absent, hasOwnerChannel "true" (not a literal true)', undefined, 'true', false],
  ['key "true" (not a boolean) → hasOwnerChannel absent', 'true', undefined, false],
];

for (const [label, key, has, withChannel] of FLAG_CASES) {
  test(`flag: ${label} → NEXT-${withChannel ? 'WITH' : 'WITHOUT'}`, async () => {
    assert.equal(canPromiseOwnerRecap(key, has), withChannel);
    for (const c of CASES) {
      const call = newCall({ canDeliverOwnerRecap: key, hasOwnerChannel: has });
      const out = await call.run(c.name, c.args, NOT_KNOWN);
      assert.ok(
        out.includes(TOOL_SENTENCES[withChannel ? 'NEXT_WITH_CHANNEL' : 'NEXT_WITHOUT'].fr),
        `${c.name}: ${out}`,
      );
    }
  });
}
