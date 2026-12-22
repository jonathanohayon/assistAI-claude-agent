// The `tool_outcome` remote event: one event per NOT_KNOWN outcome of a
// calendar / contacts / orders tool, and on the first DONE per family per
// call; REFUSED sends nothing. Fire-and-forget: the event never changes or
// delays the tool's output. No caller data in it.
//
// The first commit of this file was the probe (no `tool_outcome` event was
// sent by any tool); it is flipped in the first test below.
//
// Also the NEUTRAL_REFUSAL sentinel guard: no tool output holds it.
//
// Mock web only: fetch is replaced, no real host, no real key.
import assert from 'node:assert/strict';
import { foundEvents } from './helpers/found-events.js';
import { test } from 'node:test';

import { withExplicitDay } from './helpers/day-said.js';

process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';

const { makeCalendarTools, NEUTRAL_REFUSAL } = await import('../tools/calendar.js');
const { makeOrdersTools } = await import('../tools/orders.js');
const { remoteLog } = await import('../src/remote-log.js');
const { TOOL_FAMILY, TOOL_EVENT_KINDS, toolEventKind } = await import('../src/tool-outcome.js');
type Sink = NonNullable<Parameters<typeof makeCalendarTools>[0]['sendEvent']>;

// ---- mocked fetch: one scripted answer; /api/events bodies recorded ----

type Script = { status: number; body: string } | { throws: unknown };
let script: Script = { status: 200, body: '{}' };
const posted: { event?: unknown; level?: unknown; message?: unknown; metadata?: Record<string, unknown> }[] = [];
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (new URL(url).pathname === '/api/events') {
    posted.push(JSON.parse(String(init?.body ?? '{}')));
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
const settle = () => new Promise((r) => setTimeout(r, 20));

// ---- the tools of one simulated call, with an event sink ----

type Sent = { source: string; event: string; message: string; level: string; metadata: Record<string, unknown> };
const DAY = '2026-12-01';
const toolsFor = (sendEvent?: Sink) => ({
  ...makeCalendarTools({
    unconfirmedWrites: foundEvents(),
    dialedPhone: '+15550000000',
    tenantUserId: '',
    getCallerPhone: () => '+15550000001',
    now: () => new Date('2026-11-01T10:00:00Z'),
    ...(sendEvent ? { sendEvent } : {}),
  }),
  ...makeOrdersTools({
    dialedPhone: '+15550000000',
    tenantUserId: '',
    getCallerPhone: () => '+15550000001',
    ...(sendEvent ? { sendEvent } : {}),
  }),
});
const recorder = () => {
  const sent: Sent[] = [];
  const sink: Sink = (source, event, message, level, metadata) => void sent.push({ source, event, message, level, metadata });
  return { sent, tools: toolsFor(sink) };
};

const ARGS = {
  check_availability: { date: DAY, duration: 30 },
  list_available_dates: { after: DAY },
  find_appointment: { phone: '+15550000001' },
  book_appointment: { name: 'Mock Client', date: DAY, time: '10:00', duration: 30 },
  cancel_appointment: { event_id: 'evt_mock1' },
  reschedule_appointment: { event_id: 'evt_mock1', new_date: DAY, new_time: '10:00' },
  save_contact: { name: 'Mock Client' },
  record_order: { item: 'Mock item' },
} as const;
type Name = keyof typeof ARGS;
const NAMES = Object.keys(ARGS) as Name[];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const runIn = (tools: any, name: Name, s: Script, args: unknown = ARGS[name]): Promise<string> => {
  script = s;
  const tool = tools[name];
  return quiet(() => tool.execute(withExplicitDay(tool, args), {}) as Promise<string>);
};

/** Each route's explicit success shape. */
const DONE: Record<Name, unknown> = {
  check_availability: { date: DAY, location: null, available_slots: ['10:00'] },
  list_available_dates: { location: null, dates: [{ date: '2026-12-02', weekday: 'mercredi' }] },
  find_appointment: { events: [] },
  book_appointment: { success: true, eventId: 'evt_mock1', summary: `RDV confirmé le ${DAY} à 10:00 pour Mock Client` },
  cancel_appointment: { success: true },
  reschedule_appointment: { success: true },
  save_contact: { success: true },
  record_order: { success: true },
};

const timeoutError = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');
const abortError = () => new DOMException('This operation was aborted', 'AbortError');

/** [label, answer, the kind the event carries] */
const FAILURES: [string, Script, string][] = [
  ['thrown', { throws: new TypeError('fetch failed') }, 'thrown'],
  ['timeout', { throws: timeoutError() }, 'timeout'],
  // tool-outcome classifies an abort as our timeout (thrownKind)
  ['abort', { throws: abortError() }, 'timeout'],
  ['5xx', json(500, { error: 'invalid_grant for mock.person@example.com' }), '5xx'],
  ['502 non-JSON', { status: 502, body: 'Bad Gateway' }, '5xx'],
  ['401', json(401, { error: 'unauthorized_agent_caller' }), '401'],
  ['404 not allow-listed', json(404, { error: 'Tenant inconnu pour +15550000001' }), '4xx'],
  ['non-JSON 200', { status: 200, body: '<html>ok</html>' }, 'malformed'],
  ['empty 200', json(200, {}), 'malformed'],
];

/** Allow-listed refusals with nothing speakable: the formatters' neutral
 *  sentinel, turned into NOT_KNOWN by the tool (kind 4xx). */
const NEUTRAL_CASES: [Name, Script][] = [
  ['check_availability', json(409, { error: 'slot_conflict' })],
  ['check_availability', json(409, { error: 'closed_day' })],
  ['list_available_dates', json(409, { error: 'closed_day', message: 'call 0501234567' })],
  ['find_appointment', json(409, { error: 'slot_conflict' })],
  ['cancel_appointment', json(409, { error: 'slot_conflict' })],
  ['save_contact', json(409, { error: 'slot_conflict' })],
  ['book_appointment', json(409, { error: 'outside_hours' })],
  ['book_appointment', json(400, { error: 'date invalide : 2026-02-30 (YYYY-MM-DD attendu) 0501234567' })],
  ['reschedule_appointment', json(409, { error: 'location_required', message: '  ' })],
];

// ---- the flipped probe: through the real remoteLog, to /api/events ----

test('flipped probe: a tool now sends tool_outcome events to /api/events (via remoteLog)', async () => {
  posted.length = 0;
  const tools = toolsFor(remoteLog);
  await runIn(tools, 'check_availability', json(500, {}));
  await runIn(tools, 'record_order', json(200, { success: true }));
  await settle();
  const got = posted.filter((e) => e.event === 'tool_outcome');
  assert.deepEqual(
    got.map((e) => [e.level, e.metadata]),
    [
      ['warn', { family: 'calendar', access: 'read', outcome: 'not_known', kind: '5xx' }],
      ['info', { family: 'orders', access: 'write', outcome: 'done' }],
    ],
  );
});

// ---- the family / access table ----

test('family and access per tool', () => {
  assert.deepEqual(TOOL_FAMILY, {
    check_availability: { family: 'calendar', access: 'read' },
    list_available_dates: { family: 'calendar', access: 'read' },
    find_appointment: { family: 'calendar', access: 'read' },
    book_appointment: { family: 'calendar', access: 'write' },
    cancel_appointment: { family: 'calendar', access: 'write' },
    reschedule_appointment: { family: 'calendar', access: 'write' },
    save_contact: { family: 'contacts', access: 'write' },
    record_order: { family: 'orders', access: 'write' },
  });
  assert.deepEqual([...TOOL_EVENT_KINDS], ['thrown', 'timeout', 'abort', '5xx', '401', '4xx', 'malformed', 'repeat']);
  // the set is closed: anything else is 'thrown'
  for (const k of TOOL_EVENT_KINDS) assert.equal(toolEventKind(k), k);
  for (const v of ['other', undefined, null, 42, 'TIMEOUT', {}]) assert.equal(toolEventKind(v), 'thrown');
});

// ---- NOT_KNOWN: one event every time, with its kind ----

test('every NOT_KNOWN sends one warn event with its kind, every time (same call)', async () => {
  for (const name of NAMES) {
    const { sent, tools } = recorder();
    // read tools and record_order (no intent memory): every failure in the same call
    // write tools with intent memory: a fresh call per case (the repeat is tested below)
    const memory = ['book_appointment', 'cancel_appointment', 'reschedule_appointment'].includes(name);
    const expected: unknown[] = [];
    const sentAll: Sent[] = [];
    for (const [label, s, kind] of FAILURES) {
      const r = memory ? recorder() : { sent, tools };
      const before = r.sent.length;
      await runIn(r.tools, name, s);
      assert.equal(r.sent.length - before, 1, `${name} ${label}: one event`);
      if (memory) sentAll.push(...r.sent);
      expected.push({ family: TOOL_FAMILY[name].family, access: TOOL_FAMILY[name].access, outcome: 'not_known', kind });
    }
    const all = memory ? sentAll : sent;
    assert.deepEqual(all.map((e) => e.metadata), expected, name);
    for (const e of all) {
      assert.equal(e.source, 'agent');
      assert.equal(e.event, 'tool_outcome');
      assert.equal(e.level, 'warn');
    }
  }
});

test('an allow-listed refusal with nothing speakable is NOT_KNOWN: event with kind 4xx', async () => {
  for (const [name, s] of NEUTRAL_CASES) {
    const { sent, tools } = recorder();
    await runIn(tools, name, s);
    assert.deepEqual(sent.map((e) => e.metadata), [{ ...TOOL_FAMILY[name], outcome: 'not_known', kind: '4xx' }], name);
  }
});

test('the same write intent again in the call: an event with kind repeat', async () => {
  for (const name of ['book_appointment', 'cancel_appointment', 'reschedule_appointment'] as const) {
    const { sent, tools } = recorder();
    await runIn(tools, name, json(503, {}));
    await runIn(tools, name, json(200, { success: true }));
    await runIn(tools, name, json(200, { success: true }));
    assert.deepEqual(
      sent.map((e) => e.metadata['kind']),
      ['5xx', 'repeat', 'repeat'],
      name,
    );
    assert.ok(sent.every((e) => e.metadata['outcome'] === 'not_known'));
  }
});

// ---- DONE: the first per family × access per call, only ----

test('DONE: availability done then booking done in one call → two events (read, write); a 2nd booking → none; a new call → fresh', async () => {
  const { sent, tools } = recorder();
  await runIn(tools, 'check_availability', json(200, DONE.check_availability));
  await runIn(tools, 'book_appointment', json(200, DONE.book_appointment));
  await runIn(tools, 'book_appointment', json(200, DONE.book_appointment), { ...ARGS.book_appointment, time: '11:00' });
  await settle();
  assert.deepEqual(
    sent.map((e) => [e.level, e.metadata]),
    [
      ['info', { family: 'calendar', access: 'read', outcome: 'done' }],
      ['info', { family: 'calendar', access: 'write', outcome: 'done' }],
    ],
  );
  // a new call starts with no memory
  const next = recorder();
  await runIn(next.tools, 'book_appointment', json(200, DONE.book_appointment));
  assert.deepEqual(next.sent.map((e) => e.metadata), [{ family: 'calendar', access: 'write', outcome: 'done' }]);
});

test('DONE: one info event per family × access in a call, every tool twice', async () => {
  const { sent, tools } = recorder();
  for (const name of NAMES) await runIn(tools, name, json(200, DONE[name]));
  // again: nothing more in this call
  for (const name of NAMES) await runIn(tools, name, json(200, DONE[name]), name === 'book_appointment' ? { ...ARGS.book_appointment, time: '11:00' } : undefined);
  await settle();
  assert.deepEqual(
    sent.map((e) => [e.level, e.metadata]),
    [
      ['info', { family: 'calendar', access: 'read', outcome: 'done' }],
      ['info', { family: 'calendar', access: 'write', outcome: 'done' }],
      ['info', { family: 'contacts', access: 'write', outcome: 'done' }],
      ['info', { family: 'orders', access: 'write', outcome: 'done' }],
    ],
  );
});

// ---- wiring: agent.ts builds both tool factories WITH a sendEvent ----
// agent.ts cannot be imported in a test (importing it starts the worker), so
// this reads its source. Fail-closed: every makeCalendarTools( /
// makeOrdersTools( call in agent.ts is found by bracket matching and must
// pass `sendEvent: remoteLog`; a rename, a removed line or a new call
// without it turns this red, never green.

const callArgs = (src: string, fn: string): string[] => {
  const out: string[] = [];
  let i = src.indexOf(`${fn}(`);
  while (i !== -1) {
    let depth = 0;
    let j = i + fn.length;
    for (; j < src.length; j++) {
      if (src[j] === '(') depth++;
      else if (src[j] === ')' && --depth === 0) break;
    }
    out.push(src.slice(i + fn.length + 1, j));
    i = src.indexOf(`${fn}(`, j);
  }
  return out;
};

test('wiring: every tool factory call in agent.ts passes sendEvent: remoteLog', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  assert.match(src, /import \{[^}]*\bremoteLog\b[^}]*\} from '\.\/src\/remote-log\.js';/);
  for (const fn of ['makeCalendarTools', 'makeOrdersTools']) {
    const calls = callArgs(src, fn);
    assert.equal(calls.length, 1, `${fn}: one call in agent.ts`);
    for (const args of calls) assert.match(args, /^\s*sendEvent: remoteLog,$/m, `${fn}: built without sendEvent`);
  }
  // probe: the check sees a call without it
  assert.doesNotMatch(callArgs('makeOrdersTools({ dialedPhone: x, getLanguage: y })', 'makeOrdersTools')[0]!, /^\s*sendEvent: remoteLog,$/m);
});

test('the auto-save after a booking sends no event (not a caller-facing tool)', async () => {
  // the auto-save succeeds (same 200 with success: true) / fails (no success)
  for (const body of [DONE.book_appointment, { ...(DONE.book_appointment as object), success: true, ok: 1 }]) {
    const { sent, tools } = recorder();
    await runIn(tools, 'book_appointment', json(200, body));
    await settle();
    assert.deepEqual(sent.map((e) => e.metadata), [{ family: 'calendar', access: 'write', outcome: 'done' }]);
  }
  // a failing auto-save: the web answers the booking, then fails the contact save
  const { sent, tools } = recorder();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) =>
    new URL(url).pathname === '/api/sheets/contact' ? new Response('{}', { status: 500 }) : realFetch(url, init)) as typeof fetch;
  try {
    await runIn(tools, 'book_appointment', json(200, DONE.book_appointment));
    await settle();
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(sent.map((e) => e.metadata['outcome']), ['done']);
});

// ---- REFUSED: a healthy answer, no event ----

test('REFUSED (a written refusal) sends nothing', async () => {
  const CONFLICT = { error: 'slot_conflict', message: 'Le créneau 10:00 chevauche un rendez-vous existant. Créneaux libres : 11:00.' };
  const cases: [Name, Script][] = [
    ['check_availability', json(400, { error: 'date invalide : 2026-02-30 (YYYY-MM-DD attendu)' })],
    ['check_availability', json(409, { error: 'closed_day', message: 'Mock Place A is closed that day.' })],
    ['list_available_dates', json(400, { error: 'date invalide : 2026-02-30 (YYYY-MM-DD attendu)' })],
    ['find_appointment', json(400, { error: 'date invalide : 2026-02-30 (YYYY-MM-DD attendu)' })],
    ['book_appointment', json(409, CONFLICT)],
    ['book_appointment', json(409, { error: 'slot_conflict' })],
    ['reschedule_appointment', json(409, CONFLICT)],
    ['reschedule_appointment', json(400, { error: 'Date/heure invalide : 2026-13-01 10:00' })],
  ];
  for (const [name, s] of cases) {
    const { sent, tools } = recorder();
    const out = await runIn(tools, name, s);
    assert.ok(!out.startsWith('Say exactly') && !out.startsWith('Do not'), `${name}: a refusal, not NOT_KNOWN: ${out}`);
    assert.deepEqual(sent, [], `${name}: no event`);
  }
});

// ---- fire-and-forget: the sink cannot change or delay the output ----

test('a sink that throws, rejects or never resolves: same output, promptly', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const sinks: [string, Sink][] = [
      ['throws', () => {
        throw new Error('sink down');
      }],
      ['rejects', () => Promise.reject(new Error('sink down'))],
      ['hangs', () => new Promise<void>(() => {})],
    ];
    const cases: [Name, Script][] = [
      ...NAMES.map((n): [Name, Script] => [n, json(500, {})]),
      ...NAMES.map((n): [Name, Script] => [n, json(200, DONE[n])]),
      ['book_appointment', json(409, { error: 'slot_conflict' })],
    ];
    for (const [name, s] of cases) {
      const expected = await runIn(toolsFor(), name, s);
      for (const [label, sink] of sinks) {
        const t0 = Date.now();
        const out = await runIn(toolsFor(sink), name, s);
        assert.equal(out, expected, `${name} ${label}`);
        assert.ok(Date.now() - t0 < 500, `${name} ${label}: ${Date.now() - t0}ms`);
      }
    }
    await settle();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// ---- no caller data: exact keys, closed value domains, fixed messages ----

test('every event over the whole matrix: exact keys, closed domains, no caller data', async () => {
  const all: Sent[] = [];
  for (const name of NAMES) {
    for (const [, s] of FAILURES) {
      const r = recorder();
      await runIn(r.tools, name, s);
      all.push(...r.sent);
    }
    const r = recorder();
    await runIn(r.tools, name, json(200, DONE[name]));
    await runIn(r.tools, name, json(503, {}), name === 'book_appointment' ? { ...ARGS.book_appointment, time: '12:00' } : undefined);
    await runIn(r.tools, name, json(503, {}), name === 'book_appointment' ? { ...ARGS.book_appointment, time: '12:00' } : undefined);
    all.push(...r.sent);
  }
  for (const [name, s] of NEUTRAL_CASES) {
    const r = recorder();
    await runIn(r.tools, name, s);
    all.push(...r.sent);
  }
  assert.ok(all.length > 90, `${all.length} events`);
  const FORBIDDEN = ['5550000', 'Mock', 'evt_mock', '2026', '10:00', 'example.com', 'web.invalid', '/api/', 'Tenant', 'http'];
  for (const e of all) {
    const m = e.metadata;
    const keys = Object.keys(m).sort();
    if (m['outcome'] === 'done') {
      assert.deepEqual(keys, ['access', 'family', 'outcome']);
      assert.equal(e.level, 'info');
    } else {
      assert.deepEqual(keys, ['access', 'family', 'kind', 'outcome']);
      assert.equal(m['outcome'], 'not_known');
      assert.ok((TOOL_EVENT_KINDS as readonly unknown[]).includes(m['kind']), String(m['kind']));
      assert.equal(e.level, 'warn');
    }
    assert.ok(['calendar', 'contacts', 'orders'].includes(m['family'] as string));
    assert.ok(['read', 'write'].includes(m['access'] as string));
    assert.match(e.message, /^(calendar|contacts|orders) (read|write) tool: (outcome not known|done \(first in this call\))$/);
    const text = JSON.stringify(e);
    for (const f of FORBIDDEN) assert.ok(!text.includes(f), `caller data in the event (${f}): ${text}`);
  }
  // every kind the matrix can produce is seen
  const kinds = new Set(all.map((e) => e.metadata['kind']).filter(Boolean));
  for (const k of ['thrown', 'timeout', '5xx', '401', '4xx', 'malformed', 'repeat']) assert.ok(kinds.has(k), k);
});

// ---- the NEUTRAL_REFUSAL sentinel never reaches the model ----

const SENTINEL_TEXTS = [NEUTRAL_REFUSAL, 'Impossible pour le moment'];
const assertNoSentinel = (out: string, label: string): void => {
  for (const t of SENTINEL_TEXTS) assert.ok(!out.includes(t), `${label}: the sentinel reached the model: ${out}`);
};

test('sentinel: it is a token, not a sentence', () => {
  assert.equal(NEUTRAL_REFUSAL, '[[neutral-refusal]]');
  assert.doesNotMatch(NEUTRAL_REFUSAL, /\s/);
});

/** Runs the failure matrix and the neutral refusals on tools from `make`; throws on a leak. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sweepSentinel = async (make: () => any): Promise<number> => {
  let checked = 0;
  for (const name of NAMES) {
    for (const [label, s] of FAILURES) {
      assertNoSentinel(await runIn(make(), name, s), `${name} ${label}`);
      checked++;
    }
  }
  for (const [name, s] of NEUTRAL_CASES) {
    assertNoSentinel(await runIn(make(), name, s), `${name} neutral`);
    checked++;
  }
  return checked;
};

test('sentinel: no tool output equals or contains it, over the failure matrix and the neutral refusals', async () => {
  assert.ok((await sweepSentinel(() => toolsFor())) > 70);
  // probe: the same sweep over tools where one is made to return the sentinel goes red
  for (const leak of [NEUTRAL_REFUSAL, `Note: ${NEUTRAL_REFUSAL}`, 'Impossible pour le moment.']) {
    const leaky = () => ({ ...toolsFor(), cancel_appointment: { execute: async () => leak } });
    await assert.rejects(sweepSentinel(leaky), /the sentinel reached the model/, leak);
  }
});
