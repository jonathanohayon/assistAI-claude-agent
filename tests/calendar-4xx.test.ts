import assert from 'node:assert/strict';
import { foundEvents } from './helpers/found-events.js';
import { withExplicitDay } from './helpers/day-said.js';

// Mock web env only — no real host, no real secret.
process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';

const { makeCalendarTools, parseReasoned4xx, formatRefusal, NEUTRAL_REFUSAL, SPEAKABLE_REFUSALS, AVAILABILITY_NOT_OPENING, FIND_FIRST } = await import(
  '../tools/calendar.js'
);
const { notKnownText } = await import('../src/tool-outcome.js');

// ---- mocked fetch: every call answers with the next (status, body) ----

let nextStatus = 200;
let nextBody = '{}';
const urls: string[] = [];
globalThis.fetch = (async (url: string) => {
  urls.push(url);
  return new Response(nextBody, { status: nextStatus });
}) as typeof fetch;
const answer = (status: number, body: unknown) => {
  nextStatus = status;
  nextBody = typeof body === 'string' ? body : JSON.stringify(body);
};

const realLog = console.log;
const realError = console.error;
let logs: string[] = [];
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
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
type ToolName = keyof Tools;
// Every `cal.<tool>` read builds the tools anew: each run below is its own
// call, so a write whose outcome was not known in one run never blocks the
// next (that per-call rule is tested in tests/tool-outcome.test.ts).
const cal = new Proxy({} as Tools, { get: (_t, k) => freshTools()[k as ToolName] });
// What a tool returns when its outcome is not known (default call: fr, no owner channel).
const nk = (name: ToolName) => notKnownText(name, { language: undefined, hasOwnerChannel: false });

const BOOK_ARGS = { name: 'Mock Client', date: '2026-12-01', time: '10:00', duration: 30 };
const RESCHEDULE_ARGS = { event_id: 'evt_mock1', new_date: '2026-12-01', new_time: '10:00' };

const WRONG_DAY = {
  error: 'wrong_day_for_center',
  message: 'Ashdod est ouvert le lundi uniquement.',
  expectedCenter: 'jerusalem',
  expectedLabel: 'Jérusalem',
  suggested_dates: [
    { date: '2026-12-07', weekday: 'lundi' },
    { date: '2026-12-14', weekday: 'lundi' },
  ],
};

// ---- helper: which bodies are handed back ----

assert.deepEqual(parseReasoned4xx(400, JSON.stringify({ error: 'x' })), { error: 'x' });
assert.deepEqual(parseReasoned4xx(409, JSON.stringify({ error: 'slot_conflict', message: 'm' })), {
  error: 'slot_conflict',
  message: 'm',
});
assert.equal(parseReasoned4xx(401, JSON.stringify({ error: 'unauthorized' })), null);
assert.equal(parseReasoned4xx(500, JSON.stringify({ error: 'boom' })), null);
assert.equal(parseReasoned4xx(502, JSON.stringify({ error: 'boom' })), null);
assert.equal(parseReasoned4xx(400, '<html>Bad Request</html>'), null);
assert.equal(parseReasoned4xx(400, JSON.stringify({ message: 'no error field' })), null);
assert.equal(parseReasoned4xx(400, JSON.stringify({ error: 42 })), null);
assert.equal(parseReasoned4xx(400, JSON.stringify(['error'])), null);
assert.equal(parseReasoned4xx(400, 'null'), null);
assert.equal(formatRefusal({ error: 'code', message: 'Le message.' }), 'Impossible : Le message.');
// without a speakable message, a bare code is never spoken: neutral text, code in the log only
assert.equal(await quiet(async () => formatRefusal({ error: 'code' })), NEUTRAL_REFUSAL);
assert.deepEqual(logs, ['[calendar] unspeakable refusal code']);
assert.equal(await quiet(async () => formatRefusal({ error: 'code', message: 7 })), NEUTRAL_REFUSAL);
assert.deepEqual(logs, ['[calendar] unspeakable refusal code']);
assert.equal(await quiet(async () => formatRefusal({ error: 'x'.repeat(500) })), NEUTRAL_REFUSAL);
// an allowlisted wording is still capped at 200 chars
assert.equal(
  formatRefusal({ error: `date invalide : ${'x'.repeat(500)}` }).length,
  'Impossible : '.length + 200,
);

// ---- the retired wrong_day_for_center (the web no longer emits it) is NOT_KNOWN ----

answer(400, WRONG_DAY);
{
  const out = await run(cal.book_appointment, BOOK_ARGS);
  assert.equal(out, nk('book_appointment'));
  assert.ok(logs.some((l) => l.startsWith('[calendar-latency] /api/calendar/book → 400 ')));
  // the auto-save to the CRM only runs on a successful booking
  assert.ok(!urls.some((u) => u.endsWith('/api/sheets/contact')));
}
answer(400, WRONG_DAY);
assert.equal(await run(cal.reschedule_appointment, RESCHEDULE_ARGS), nk('reschedule_appointment'));

// ---- slot_conflict (409) → the existing branch text ----

const CONFLICT = {
  error: 'slot_conflict',
  message: 'Le créneau 10:00 (30 min) chevauche un rendez-vous existant le 2026-12-01. Créneaux libres : 11:00, 12:00.',
  available_slots: ['11:00', '12:00'],
};
answer(409, CONFLICT);
assert.equal(await run(cal.book_appointment, BOOK_ARGS), CONFLICT.message);
answer(409, CONFLICT);
assert.equal(await run(cal.reschedule_appointment, RESCHEDULE_ARGS), CONFLICT.message);
answer(409, { error: 'slot_conflict' });
assert.equal(
  await run(cal.book_appointment, BOOK_ARGS),
  'Ce créneau chevauche un rendez-vous existant. Propose une autre heure.',
);

// ---- "date invalide" 400 → a neutral text with the reason, in every tool ----

const INVALID = { error: 'Date/heure invalide : 2026-13-01 10:00' };
answer(400, INVALID);
assert.equal(await run(cal.book_appointment, BOOK_ARGS), `Impossible : ${INVALID.error}`);
answer(400, INVALID);
assert.equal(await run(cal.reschedule_appointment, RESCHEDULE_ARGS), `Impossible : ${INVALID.error}`);
// ---- refusals the caller cannot act on → the tool's NOT_KNOWN instruction ----

// The formatters' neutral result is an internal sentinel, not a sentence.
assert.equal(NEUTRAL_REFUSAL, '[[neutral-refusal]]');

answer(400, { error: 'date requise (YYYY-MM-DD)' });
// An empty date no longer reaches the web (day_said = explicit_date needs a
// date: refused locally, tests/day-said.test.ts); the web's refusal is
// exercised with a dated call, its body mocked.
assert.equal(await run(cal.check_availability, { date: '2030-01-07', duration: 30 }), nk('check_availability'));
answer(400, { error: 'center invalide. Valeurs : jerusalem, ashdod, natanya' });
assert.equal(await run(cal.list_available_dates, {}), nk('list_available_dates'));
answer(400, { error: 'Téléphone requis' });
assert.equal(await run(cal.find_appointment, { phone: '' }), 'Impossible : Téléphone requis');
answer(400, { error: 'eventId requis' });
assert.equal(await run(cal.cancel_appointment, { event_id: '' }), FIND_FIRST);
answer(400, { error: 'Nom et téléphone requis' });
assert.equal(await run(cal.save_contact, { name: 'Mock Client' }), nk('save_contact'));
answer(400, { error: 'some_code', message: 'Une raison lisible.' });
assert.equal(await run(cal.cancel_appointment, { event_id: 'evt_mock1' }), nk('cancel_appointment'));

// a 404 for an unknown tenant: NOT_KNOWN to the model, code-only log (no digits of the number)
for (const [name, args] of [
  ['book_appointment', BOOK_ARGS],
  ['reschedule_appointment', RESCHEDULE_ARGS],
  ['find_appointment', { phone: '+15550000002' }],
  ['cancel_appointment', { event_id: 'evt_mock1' }],
  ['check_availability', { date: '2026-12-01' }],
  ['list_available_dates', {}],
] as const) {
  answer(404, { error: 'Tenant inconnu pour +15550000001' });
  assert.equal(await run(cal[name], args), nk(name));
  assert.ok(logs.some((l) => /^\[calendar\] refused 404 tenant_unknown$/.test(l)), logs.join('\n'));
  for (const l of logs) assert.ok(!l.includes('5550000001') && !l.includes('Tenant inconnu'), `leak: ${l}`);
}

// a 409 "Google Calendar not connected" → NOT_KNOWN, logged by code
answer(409, { error: 'Google Calendar non connecté pour ce compte.' });
assert.equal(await run(cal.find_appointment, { phone: '+15550000001' }), nk('find_appointment'));
assert.ok(logs.includes('[calendar] refused 409 calendar_not_connected'));
assert.ok(logs.includes('[tool-outcome] find_appointment not_known 4xx status=409'), logs.join('\n'));
answer(409, { error: 'Google Calendar non connecté pour ce compte.' });
assert.equal(await run(cal.book_appointment, BOOK_ARGS), nk('book_appointment'));

// an unknown 400 code can never be spoken (random codes, every tool)
const ALL_TOOLS = [
  ['book_appointment', BOOK_ARGS],
  ['reschedule_appointment', RESCHEDULE_ARGS],
  ['find_appointment', { phone: '+15550000001' }],
  ['cancel_appointment', { event_id: 'evt_mock1' }],
  ['check_availability', { date: '2026-12-01' }],
  ['list_available_dates', {}],
  ['save_contact', { name: 'Mock Client' }],
] as const;
for (let i = 0; i < 20; i++) {
  const code = `zz_${Math.random().toString(36).slice(2, 10)}`;
  for (const [name, args] of ALL_TOOLS) {
    answer(400, { error: code, message: `secret wording ${code}` });
    assert.equal(await run(cal[name], args), nk(name), code);
  }
}
answer(400, { error: 'unknown_internal_code' });
assert.equal(await run(cal.book_appointment, BOOK_ARGS), nk('book_appointment'));
assert.ok(logs.includes('[calendar] refused 400 unknown_internal_code'));

// the allowlist is exactly the actionable refusals
assert.deepEqual(
  SPEAKABLE_REFUSALS.map((r) => r.name),
  [
    'slot_conflict',
    'unknown_location',
    'location_required',
    'outside_hours',
    'closed_day',
    'phone_incomplete',
    'invalid_date',
    'invalid_datetime',
    'past_slot',
    'invalid_time',
    'invalid_duration',
  ],
);

// the web's invalid time / duration wordings (lib/booking-request) reach the model verbatim: it can retry
const BAD_TIME = 'Heure invalide : 25:00 (format attendu HH:MM, 00:00–23:59)';
const BAD_DURATION = 'Durée invalide : 1000 (minutes, entier entre 5 et 480)';
for (const [name, args] of [
  ['book_appointment', BOOK_ARGS],
  ['reschedule_appointment', RESCHEDULE_ARGS],
] as const) {
  const tool = cal[name];
  answer(400, { error: BAD_TIME });
  assert.equal(await run(tool, args), `Impossible : ${BAD_TIME}`);
  assert.ok(logs.includes('[calendar] refused 400 invalid_time'), logs.join('\n'));
  answer(400, { error: BAD_DURATION });
  assert.equal(await run(tool, args), `Impossible : ${BAD_DURATION}`);
  assert.ok(logs.includes('[calendar] refused 400 invalid_duration'), logs.join('\n'));
  // allowlisted but carrying a 7+ digit run → NOT_KNOWN (each in its own call)
  answer(400, { error: 'Heure invalide : 15550000001 (format attendu HH:MM, 00:00–23:59)' });
  assert.equal(await run(cal[name], args), nk(name));
  answer(400, { error: 'Durée invalide : 15550000001 (minutes, entier entre 5 et 480)' });
  assert.equal(await run(cal[name], args), nk(name));
  // the other book-side refusal is NOT_KNOWN too
  answer(400, { error: 'Champs requis manquants (name, phone, date, time)' });
  assert.equal(await run(cal[name], args), nk(name));
  // anchored: the wording must start the message
  answer(400, { error: 'Erreur : Heure invalide : 25:00' });
  assert.equal(await run(cal[name], args), nk(name));
}

// the web's own invalid / past date wordings stay verbatim
answer(400, { error: 'date invalide : 2026-02-30 (YYYY-MM-DD attendu)' });
assert.equal(
  await run(cal.find_appointment, { phone: '+15550000001' }),
  'Impossible : date invalide : 2026-02-30 (YYYY-MM-DD attendu)',
);
answer(400, { error: 'Date invalide : 2026-2-3 (format attendu YYYY-MM-DD)' });
assert.equal(
  await run(cal.book_appointment, BOOK_ARGS),
  'Impossible : Date invalide : 2026-2-3 (format attendu YYYY-MM-DD)',
);
answer(400, { error: 'date invalide : 2026-02-30 (YYYY-MM-DD attendu)' });
assert.equal(
  await run(cal.list_available_dates, {}),
  'Erreur : date invalide : 2026-02-30 (YYYY-MM-DD attendu)',
);
const PAST = 'Le créneau 2026-01-05 10:00 est déjà passé. Propose un horaire futur.';
answer(400, { error: PAST });
assert.equal(await run(cal.reschedule_appointment, RESCHEDULE_ARGS), `Impossible : ${PAST}`);
assert.ok(logs.includes('[calendar] refused 400 past_slot'));

// ---- property: no 7+ digit run ever reaches the model, on any refusal path ----

const DIGITS = /\d{7,}/;
const NUMBERS = ['+15550000001', '15550000001', '5550000', '0000000'];
const bodies = (n: string): unknown[] => [
  { error: `Tenant inconnu pour ${n}` },
  { error: `Google Calendar non connecté pour ${n}` },
  { error: `date invalide : ${n} (YYYY-MM-DD attendu)` },
  { error: `Date/heure invalide : ${n} 10:00` },
  { error: `Le créneau ${n} 10:00 est déjà passé.` },
  { error: `Heure invalide : ${n} (format attendu HH:MM, 00:00–23:59)` },
  { error: `Durée invalide : ${n} (minutes, entier entre 5 et 480)` },
  { error: 'slot_conflict', message: `Le créneau chevauche ; rappeler le ${n}.` },
  { error: 'slot_conflict', message: 'm', available_slots: [n] },
  { error: 'wrong_day_for_center', message: `Ouvert le lundi, contact ${n}.`, suggested_dates: [] },
  { ...WRONG_DAY, suggested_dates: [{ date: n, weekday: 'lundi' }] },
  { error: 'wrong_day_for_center', message: 'm', expectedLabel: n },
  { error: n },
  { error: 'some_code', message: n },
];
for (const n of NUMBERS) {
  for (const body of bodies(n)) {
    for (const status of [400, 404, 409, 422]) {
      for (const [name, args] of ALL_TOOLS) {
        answer(status, body);
        const out = await run(cal[name], args);
        assert.ok(!DIGITS.test(out), `digits reached the model: ${out} (${status} ${JSON.stringify(body)})`);
        assert.equal(out, nk(name), `${status} ${JSON.stringify(body)}`);
        for (const l of logs) assert.ok(!DIGITS.test(l), `digits in log: ${l}`);
      }
    }
  }
}
// formatRefusal itself never speaks a digit run either
assert.equal(formatRefusal({ error: 'x', message: 'appeler le 0501234567' }), NEUTRAL_REFUSAL);

// ---- 401 / 500 / non-JSON 400 / JSON 400 without `error` → NOT_KNOWN, never thrown ----

const expectNotKnown = async (status: number, body: string, name: ToolName, args: unknown, kind: string) => {
  answer(status, body);
  assert.equal(await run(cal[name], args), nk(name), `${name} ${status}`);
  assert.ok(logs.includes(`[tool-outcome] ${name} not_known ${kind} status=${status}`), logs.join('\n'));
  // The body never reaches a log line.
  for (const l of logs) if (body) assert.ok(!l.includes(body), `body in log: ${l}`);
};
const UNAUTH = JSON.stringify({ error: 'unauthorized_agent_caller' });
await expectNotKnown(401, UNAUTH, 'book_appointment', BOOK_ARGS, '401');
await expectNotKnown(401, UNAUTH, 'check_availability', { date: '2026-12-01' }, '401');
await expectNotKnown(500, JSON.stringify({ error: 'boom' }), 'book_appointment', BOOK_ARGS, '5xx');
await expectNotKnown(500, JSON.stringify({ error: 'boom' }), 'reschedule_appointment', RESCHEDULE_ARGS, '5xx');
await expectNotKnown(502, 'Bad Gateway', 'find_appointment', { phone: '+15550000001' }, '5xx');
await expectNotKnown(400, '<html>Bad Request</html>', 'book_appointment', BOOK_ARGS, '4xx');
await expectNotKnown(400, '', 'cancel_appointment', { event_id: 'evt_mock1' }, '4xx');
await expectNotKnown(400, JSON.stringify({ message: 'no error field' }), 'book_appointment', BOOK_ARGS, '4xx');
await expectNotKnown(400, 'word '.repeat(60).trim(), 'list_available_dates', {}, '4xx');

// ---- 2xx → unchanged ----

urls.length = 0;
answer(200, { success: true, summary: 'RDV confirmé le 2026-12-07 à 10:00.' });
// The web's confirmation with its date read back (weekday + date).
assert.equal(await run(cal.book_appointment, { ...BOOK_ARGS, date: '2026-12-07' }), 'RDV confirmé le lundi 7 décembre 2026 (2026-12-07) à 10:00.');
// a successful booking still triggers the CRM auto-save
await new Promise((r) => setTimeout(r, 10));
assert.ok(urls.some((u) => u.endsWith('/api/sheets/contact')));

answer(200, { date: '2026-12-07', label: 'Ashdod', available_slots: ['10:00', '11:00'] });
assert.equal(
  await run(cal.check_availability, { date: '2026-12-07', duration: 30 }),
  'Le lundi 7 décembre 2026 (2026-12-07) (centre Ashdod), créneaux libres : 10:00, 11:00 Avant de réserver, répète ce jour et cette date à la personne et attends son accord.',
);
// a 200 carrying a refusal is not the route's success shape: NOT_KNOWN
answer(200, { ...WRONG_DAY, date: '2026-12-01' });
assert.equal(await run(cal.check_availability, { date: '2026-12-01' }), nk('check_availability'));
answer(200, { success: true, summary: 'RDV déplacé au 2026-12-07.' });
// The summary names 2026-12-07, not the requested new_date (2026-12-01): only
// new_date is read back, so it is appended.
assert.equal(
  await run(cal.reschedule_appointment, RESCHEDULE_ARGS),
  'RDV déplacé au 2026-12-07. Date : mardi 1er décembre 2026 (2026-12-01) à 10:00.',
);
answer(200, { success: true, message: 'RDV annulé.' });
assert.equal(await run(cal.cancel_appointment, { event_id: 'evt_mock1' }), 'RDV annulé.');
answer(200, { events: [] });
assert.equal(await run(cal.find_appointment, { phone: '+15550000001' }), 'Aucun rendez-vous trouvé pour +15550000001.');
answer(200, { success: true, message: 'Contact enregistré.' });
assert.equal(await run(cal.save_contact, { name: 'Mock Client' }), 'Contact enregistré.');
answer(200, { center: 'ashdod', label: 'Ashdod', dates: [{ date: '2026-12-07', weekday: 'lundi' }] });
assert.equal(
  await run(cal.list_available_dates, {}),
  `Prochaines dates ouvertes à Ashdod : lundi 7 décembre 2026 (2026-12-07). ${AVAILABILITY_NOT_OPENING}`,
);

// ---- auto-save failed on the web (a 4xx that is not allow-listed) is logged without personal data ----

let call = 0;
globalThis.fetch = (async (url: string) => {
  call++;
  if (url.endsWith('/api/sheets/contact')) {
    return new Response(JSON.stringify({ error: 'Google Sheet non connecté pour ce compte.' }), { status: 409 });
  }
  return new Response(JSON.stringify({ success: true, summary: 'ok' }), { status: 200 });
}) as typeof fetch;
{
  logs = [];
  console.log = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
  console.error = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // A summary without the ISO date gets the booked day appended.
    assert.equal(
      await (cal.book_appointment as any).execute(withExplicitDay(cal.book_appointment, BOOK_ARGS), {}),
      'ok Date : mardi 1er décembre 2026 (2026-12-01) à 10:00.',
    );
    await new Promise((r) => setTimeout(r, 10));
  } finally {
    console.log = realLog;
    console.error = realError;
  }
  assert.equal(call, 2);
  assert.ok(logs.includes('save_contact (auto) failed: /api/sheets/contact → HTTP 409 code=web_unreadable_4xx'), logs.join('\n'));
  for (const l of logs) assert.ok(!l.includes('Mock Client') && !l.includes('+15550000001'), `leak: ${l}`);
}

console.log('calendar-4xx.test.ts OK');
