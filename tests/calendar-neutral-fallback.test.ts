import assert from 'node:assert/strict';
import { foundEvents } from './helpers/found-events.js';
import { withExplicitDay } from './helpers/day-said.js';

// Mock web env only — no real host, no real secret.
process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';

const { makeCalendarTools, formatListDates, formatRefusal, NEUTRAL_REFUSAL } = await import('../tools/calendar.js');
const { notKnownText } = await import('../src/tool-outcome.js');

// A refusal without a speakable message must never reach the model as a raw
// code: the pure formatters return the neutral sentence, and the tools turn
// it into their NOT_KNOWN instruction; the code goes to the log line only.

let nextStatus = 200;
let nextBody = '{}';
globalThis.fetch = (async () => new Response(nextBody, { status: nextStatus })) as typeof fetch;
const answer = (status: number, body: unknown) => {
  nextStatus = status;
  nextBody = JSON.stringify(body);
};

const realLog = console.log;
const realError = console.error;
let logs: string[] = [];
const quiet = async <T>(fn: () => Promise<T> | T): Promise<T> => {
  logs = [];
  console.log = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
  console.error = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
  try {
    return await fn();
  } finally {
    console.log = realLog;
    console.error = realError;
  }
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (tool: any, args: unknown) => quiet(() => tool.execute(withExplicitDay(tool, args), {}) as Promise<string>);

const freshTools = () =>
  makeCalendarTools({
    unconfirmedWrites: foundEvents(),
    dialedPhone: '+15550000000',
    tenantUserId: '',
    getCallerPhone: () => '+15550000001',
    // A fixed clock before every date below: a past date is refused locally.
    now: () => new Date('2026-11-01T10:00:00Z'),
  });
type Tools = ReturnType<typeof freshTools>;
// Each `cal.<tool>` read is a new call (no per-call write memory carried over).
const cal = new Proxy({} as Tools, { get: (_t, k) => freshTools()[k as keyof Tools] });
const nk = (name: keyof Tools) => notKnownText(name, { language: undefined, hasOwnerChannel: false });

const CODE_TOKEN = /[a-z]+_[a-z_]+/;
const assertNeutral = (out: string, code: string, label: string, expected: string = NEUTRAL_REFUSAL) => {
  assert.equal(out, expected, label);
  assert.ok(!CODE_TOKEN.test(out), `code-shaped token reached the model: ${out} (${label})`);
  assert.ok(!out.includes(code), `code reached the model: ${out} (${label})`);
  assert.ok(
    logs.includes(`[calendar] unspeakable refusal ${code}`),
    `code missing from the log (${label}):\n${logs.join('\n')}`,
  );
};

const ARGS = {
  check_availability: { date: '2026-12-01', duration: 30 },
  book_appointment: { name: 'Mock Client', date: '2026-12-01', time: '10:00', duration: 30 },
  reschedule_appointment: { event_id: 'evt_mock1', new_date: '2026-12-01', new_time: '10:00' },
  find_appointment: { phone: '+15550000001' },
  cancel_appointment: { event_id: 'evt_mock1' },
  save_contact: { name: 'Mock Client' },
  list_available_dates: {},
} as const;
const TOOLS = Object.fromEntries(Object.keys(ARGS).map((n) => [n, [cal[n as keyof Tools], ARGS[n as keyof typeof ARGS]]])) as {
  [K in keyof typeof ARGS]: readonly [unknown, (typeof ARGS)[K]];
};

// ---- slot_conflict over HTTP 409 without a message: tools with no dedicated branch → NOT_KNOWN ----

for (const name of ['check_availability', 'find_appointment', 'cancel_appointment', 'save_contact'] as const) {
  answer(409, { error: 'slot_conflict' });
  assertNeutral(await run(cal[name], ARGS[name]), 'slot_conflict', `${name} 409 slot_conflict`, nk(name));
}

// ---- an HTTP-200 reply carrying { error: "<code>" }: not a success shape → NOT_KNOWN, every tool ----

for (const code of [
  'slot_conflict',
  'calendar_busy',
  'some_internal_code',
  'wrong_day_for_center',
  'unknown_location',
  'location_required',
  'outside_hours',
  'closed_day',
]) {
  for (const name of Object.keys(ARGS) as (keyof typeof ARGS)[]) {
    answer(200, { success: false, error: code });
    const out = await run(cal[name], ARGS[name]);
    assert.equal(out, nk(name), `${name} 200 ${code}`);
    assert.ok(!out.includes(code), `code reached the model: ${out}`);
    assert.ok(logs.includes(`[tool-outcome] ${name} not_known malformed status=200`), logs.join('\n'));
  }
}

// (wrong_day_for_center is retired: the web no longer emits it, the worker
// has no branch for it any more; it is covered as an ordinary code below.)

// ---- formatListDates / formatRefusal directly ----

assertNeutral(await quiet(() => formatListDates({ dates: [], error: 'slot_conflict' })), 'slot_conflict', 'formatListDates');
assertNeutral(await quiet(() => formatRefusal({ error: 'slot_conflict' })), 'slot_conflict', 'formatRefusal');
// a non-string error never leaks either
assert.equal(await quiet(() => formatRefusal({ error: true })), NEUTRAL_REFUSAL);
assert.ok(logs.includes('[calendar] unspeakable refusal unrecognized'));

// ---- unchanged: a speakable message, the dedicated slot_conflict wordings, allowlisted prose ----

answer(409, { error: 'slot_conflict', message: 'Ce créneau est pris. Créneaux libres : 11:00.' });
assert.equal(
  await run(...TOOLS.check_availability),
  'Impossible : Ce créneau est pris. Créneaux libres : 11:00.',
);
answer(409, { error: 'slot_conflict' });
assert.equal(
  await run(...TOOLS.book_appointment),
  'Ce créneau chevauche un rendez-vous existant. Propose une autre heure.',
);
answer(409, { error: 'slot_conflict' });
assert.equal(
  await run(...TOOLS.reschedule_appointment),
  'Ce créneau chevauche un rendez-vous existant. Propose une autre heure.',
);
answer(400, { error: 'date invalide : 2026-02-30 (YYYY-MM-DD attendu)' });
assert.equal(
  await run(...TOOLS.find_appointment),
  'Impossible : date invalide : 2026-02-30 (YYYY-MM-DD attendu)',
);
assert.equal(
  formatListDates({ dates: [], error: 'date invalide : 2026-02-30 (YYYY-MM-DD attendu)' }),
  'Erreur : date invalide : 2026-02-30 (YYYY-MM-DD attendu)',
);

console.log('calendar-neutral-fallback.test.ts OK');
