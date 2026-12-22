// G1 per-place opening hours, worker side. Covers: `calendarPlaces` read and
// validated by the config fetcher (malformed → no place, never a crash);
// the booking tools' places come from it, the business tools stay off; a
// model chooses a place by NAME only and never sees an id; a resolved place
// sends both `location_id` and `location`; with no place the
// request bodies are byte-identical to before; the four place / hours
// refusals are spoken verbatim, a 7+ digit run still falls back to neutral.
// Run with:  npx tsx tests/calendar-places.test.ts
import assert from 'node:assert/strict';
import { foundEvents } from './helpers/found-events.js';
import { withExplicitDay } from './helpers/day-said.js';
import { readFileSync } from 'node:fs';

// Mock web env only — no real host, no real secret.
process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'mock';

const { llm } = await import('@livekit/agents');
const { makeCalendarTools, NEUTRAL_REFUSAL, SPEAKABLE_REFUSALS, placeRefusalText, formatListDates } = await import(
  '../tools/calendar.js'
);
const { makeBusinessTools } = await import('../tools/business.js');
const { notKnownText } = await import('../src/tool-outcome.js');
// What each tool returns when a refusal has nothing speakable (default call: fr, no owner channel).
const notKnownFor = (name: (typeof CALLS)[number][0]) => notKnownText(name, { language: undefined, hasOwnerChannel: false });
const { calendarPlacesField, parseCalendarPlaces, fetchConfig } = await import('../src/config-fetcher.js');

// ---- mock data ----

const DAY = { open: true, openTime: '09:00', closeTime: '17:00' };
const CLOSED = { open: false, openTime: '09:00', closeTime: '17:00' };
const HOURS = { sun: DAY, mon: DAY, tue: DAY, wed: DAY, thu: DAY, fri: CLOSED, sat: CLOSED };
const PLACE_A = { id: 'loc_a', name: 'Mock Place A', hours: HOURS };
const PLACE_B = { id: 'loc_b', name: 'Mock Place B', hours: HOURS };

// ---- 1. config: calendarPlaces validated, all or nothing ----

assert.deepEqual(parseCalendarPlaces([PLACE_A, PLACE_B]), [PLACE_A, PLACE_B]);
assert.deepEqual(calendarPlacesField([PLACE_A]), { calendarPlaces: [PLACE_A] });
// extra fields are dropped, names / ids trimmed
assert.deepEqual(parseCalendarPlaces([{ ...PLACE_A, id: ' loc_a ', name: ' Mock Place A ', extra: 1 }]), [PLACE_A]);
// `hours: null` (the web's marker for invalid hours) is a valid entry: kept
// next to a valid place, alone too.
const PLACE_NULL_HOURS = { id: 'loc_n', name: 'Mock Place N', hours: null };
assert.deepEqual(parseCalendarPlaces([PLACE_NULL_HOURS, PLACE_A]), [PLACE_NULL_HOURS, PLACE_A]);
assert.deepEqual(calendarPlacesField([PLACE_NULL_HOURS]), { calendarPlaces: [PLACE_NULL_HOURS] });
// a null-hours place next to a truly malformed entry → none
assert.deepEqual(parseCalendarPlaces([PLACE_NULL_HOURS, { id: 'loc_x', name: 'Mock Place X', hours: 'x' }]), []);
assert.deepEqual(parseCalendarPlaces([PLACE_NULL_HOURS, PLACE_A, { id: 'loc_x', name: 'Mock Place X' }]), []);
const MALFORMED: unknown[] = [
  undefined,
  null,
  'x',
  42,
  {},
  { places: [PLACE_A] },
  [null],
  ['loc_a'],
  [{ name: 'Mock Place A', hours: HOURS }],
  [{ id: '', name: 'Mock Place A', hours: HOURS }],
  [{ id: 'loc_a', name: '  ', hours: HOURS }],
  [{ id: 'loc_a', name: 'Mock Place A' }],
  [{ id: 'loc_a', name: 'Mock Place A', hours: [] }],
  [{ ...PLACE_A, hours: { ...HOURS, sat: undefined } }],
  [{ ...PLACE_A, hours: { ...HOURS, mon: { ...DAY, open: 'yes' } } }],
  [{ ...PLACE_A, hours: { ...HOURS, mon: { ...DAY, openTime: '9h' } } }],
  [{ ...PLACE_A, hours: { ...HOURS, mon: { ...DAY, closeTime: 1700 } } }],
  // one bad entry drops them all (never silently default to the other place)
  [PLACE_A, { id: 'loc_b' }],
];
for (const v of MALFORMED) {
  assert.deepEqual(parseCalendarPlaces(v), [], `malformed → []: ${JSON.stringify(v)}`);
  assert.deepEqual(calendarPlacesField(v), {}, `malformed → no key: ${JSON.stringify(v)}`);
}
// a hostile getter never crashes the parser
const hostile = [{ get id(): string { throw new Error('boom'); }, name: 'x', hours: HOURS }];
assert.deepEqual(parseCalendarPlaces(hostile), []);

// fetchConfig end to end
const PAYLOAD = { instructions: 'Mock instructions', greetingInstructions: '', features: { calendar: true, crm: true } };
const configReply = (body: unknown) => {
  globalThis.fetch = (async (url: string) => {
    const path = new URL(url).pathname;
    if (path.startsWith('/api/vox')) return new Response('{}', { status: 404 });
    if (path === '/api/events') return new Response('{"ok":true}', { status: 200 });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
};
const SIP = { kind: 'sip', calledNumber: '+15550000000', channel: 'pstn' } as const;
const realWarn = console.warn;
const realLog = console.log;
const realError = console.error;
const silent = async <T>(fn: () => Promise<T>): Promise<T> => {
  console.warn = () => {};
  console.log = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.warn = realWarn;
    console.log = realLog;
    console.error = realError;
  }
};
configReply(PAYLOAD);
const today = await silent(() => fetchConfig(SIP));
assert.ok(!('calendarPlaces' in today), 'absent calendarPlaces → no key');
for (const bad of [{ calendarPlaces: 'x' }, { calendarPlaces: [{ id: 'loc_a' }] }, { calendarPlaces: null }]) {
  configReply({ ...PAYLOAD, ...bad });
  assert.deepEqual(await silent(() => fetchConfig(SIP)), today, `malformed calendarPlaces changes nothing: ${JSON.stringify(bad)}`);
}
configReply({ ...PAYLOAD, calendarPlaces: [PLACE_A] });
const served = await silent(() => fetchConfig(SIP));
assert.deepEqual(served, { ...today, calendarPlaces: [PLACE_A] });
configReply({ ...PAYLOAD, calendarPlaces: [PLACE_NULL_HOURS, PLACE_A] });
assert.deepEqual(await silent(() => fetchConfig(SIP)), { ...today, calendarPlaces: [PLACE_NULL_HOURS, PLACE_A] });

// ---- 2. calendarPlaces served, no business → no business tool is registered ----

assert.ok(!('business' in served), 'calendarPlaces never becomes business');
assert.deepEqual(makeBusinessTools(served.business), {}, 'business tools stay off');
// agent.ts wiring: the calendar tools take cfg.calendarPlaces, the business
// tools still take cfg.business (and nothing else).
const agentSrc = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
assert.match(agentSrc, /places: cfg\.calendarPlaces \?\? \[\],/);
assert.doesNotMatch(agentSrc, /cfg\.business\?*\.centres/, 'places no longer read from business');
assert.equal((agentSrc.match(/makeBusinessTools\(/g) ?? []).length, 1);
assert.match(agentSrc, /makeBusinessTools\(cfg\.business\)/);

// ---- 3. request bodies ----

let sent: Array<{ path: string; raw: string }> = [];
let reply: { status: number; body: unknown } = { status: 200, body: {} };
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  sent.push({ path: new URL(url).pathname, raw: String(init?.body ?? '') });
  return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (tool: any, args: Record<string, unknown>): Promise<string> =>
  silent(() => tool.execute(withExplicitDay(tool, args), {}) as Promise<string>);
const toolsWith = (places: { id: string; name: string }[]) =>
  makeCalendarTools({
    unconfirmedWrites: foundEvents(),
    dialedPhone: '+15550000000',
    tenantUserId: '',
    getCallerPhone: () => '0500000000',
    features: { calendar: true, crm: false },
    places,
  });

const OK = { success: true, summary: 'ok', dates: [], available_slots: [] };
const CALLS = [
  ['list_available_dates', { count: 3, after: '2030-01-07' }],
  ['check_availability', { date: '2030-01-07', duration: 45 }],
  ['book_appointment', { name: 'Mock Client', date: '2030-01-07', time: '10:00', duration: 45 }],
  ['reschedule_appointment', { event_id: 'evt_mock', new_date: '2030-01-08', new_time: '11:00' }],
] as const;

// No place: the exact bytes the worker sent before G1.
const BEFORE: Record<string, string> = {
  list_available_dates: '{"location":null,"count":3,"after":"2030-01-07"}',
  check_availability: '{"date":"2030-01-07","location":null,"duration":45}',
  book_appointment:
    '{"name":"Mock Client","phone":"0500000000","date":"2030-01-07","time":"10:00","location":null,"duration":45}',
  reschedule_appointment: '{"eventId":"evt_mock","newDate":"2030-01-08","newTime":"11:00","location":null}',
};
for (const [name, args] of CALLS) {
  sent = [];
  reply = { status: 200, body: OK };
  await run(toolsWith([])[name], { ...args });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.raw, BEFORE[name], `${name}: body byte-identical with no place`);
}

// A place chosen by name (exact or free text): the worker resolves the id
// and sends both location_id and location.
for (const locationId of ['Mock Place B', ' mock place b ']) {
  for (const [name, args] of CALLS) {
    sent = [];
    reply = { status: 200, body: OK };
    await run(toolsWith([PLACE_A, PLACE_B])[name], { ...args, place: locationId });
    const body = JSON.parse(sent[0]!.raw) as Record<string, unknown>;
    assert.equal(body['location_id'], 'loc_b', `${name} (${locationId}): location_id`);
    assert.equal(body['location'], 'Mock Place B', `${name} (${locationId}): location`);
    assert.ok(!('center' in body));
  }
}

// The place-aware tools list the account's place NAMES and tell the model to
// ask which one on location_required. (A nullish parameter's own description
// is dropped from the JSON schema, hence the list lives in the tool
// description.) The `place` schema offers the names as an enum and still
// accepts free text.
const tools = toolsWith([PLACE_A, PLACE_B]);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const schemaOf = (t: any) => JSON.stringify(llm.toJsonSchema(t.parameters));
assert.ok(!schemaOf(tools.book_appointment).includes('places'), 'nullish descriptions are dropped');
for (const name of ['book_appointment', 'check_availability', 'list_available_dates', 'reschedule_appointment'] as const) {
  const d = tools[name].description;
  assert.match(d, /location_required\), DEMANDE à la personne lequel de nos lieux/, name);
  assert.ok(d.endsWith(' Nos lieux : "Mock Place A", "Mock Place B".'), name);
  assert.doesNotMatch(toolsWith([])[name].description, /Nos lieux/, `${name} without places`);
  assert.match(schemaOf(tools[name]), /"enum":\["Mock Place A","Mock Place B"\]/, `${name}: names enum`);
  const callArgs = CALLS.find((c) => c[0] === name)![1];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const parsed = (tools[name].parameters as any).safeParse({ ...callArgs, place: 'somewhere else' });
  assert.ok(parsed.success, `${name}: free text accepted`);
}

// The ask-which-place hint only when the account has two or more places.
// With exactly one place location_required cannot happen, so no description
// or schema may tell the model to ask which place (it asked "which centre?"
// on one-place accounts); the place is still listed and the opening-hours
// hint kept. With no place: the hint as before, nothing else changes.
const ASK_WHICH = /lequel de nos lieux|DEMANDE à la personne|location_required|ask which|which place/i;
const HOURS_HINT = " Si elle dit que le lieu est fermé ce jour-là ou que l'heure est hors des horaires, répète-le simplement et propose ce qu'elle indique.";
const onePlace = toolsWith([PLACE_A]);
const noPlace = toolsWith([]);
for (const [name, t] of Object.entries(onePlace)) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tool = t as any;
  assert.doesNotMatch(tool.description, ASK_WHICH, `${name} one place: description asks which place`);
  assert.doesNotMatch(schemaOf(tool), ASK_WHICH, `${name} one place: schema asks which place`);
}
for (const name of ['book_appointment', 'check_availability', 'list_available_dates', 'reschedule_appointment'] as const) {
  const one = onePlace[name].description;
  assert.ok(one.includes(HOURS_HINT), `${name} one place: hours hint kept`);
  assert.ok(one.endsWith(' Nos lieux : "Mock Place A".'), `${name} one place: place still listed`);
  // Same text as two places, minus the ask-which-place sentence and the list.
  const two = tools[name].description.replace(' Nos lieux : "Mock Place A", "Mock Place B".', '');
  const ask = two.match(/ Si la réponse demande de choisir un lieu \(location_required\)[^.]*\./)![0];
  assert.equal(one, two.replace(ask, '') + ' Nos lieux : "Mock Place A".', `${name} one place: only the ask sentence dropped`);
  // No place: the full hint, and the two-place text minus the list.
  assert.match(noPlace[name].description, /location_required\), DEMANDE à la personne lequel de nos lieux/, `${name} no place`);
  assert.equal(noPlace[name].description, two, `${name} no place: unchanged`);
}

// ---- 3b. with places served, no place id ever reaches the model ----
// Covered for two accounts: two valid places, and a null-hours place (the
// web's marker for invalid hours) next to a valid one, as parsed from the
// served config.

const IDS = /loc_a|loc_b|loc_n|location_id/;
// Tool outputs across the replies the tools turn into text (mock web replies
// carry names only, as the web does).
const OUTPUT_REPLIES: Array<{ status: number; body: unknown }> = [
  { status: 200, body: OK },
  { status: 200, body: { location: 'Mock Place B', dates: [{ date: '2030-01-07', weekday: 'mardi' }], requested_date: '2030-01-07', requested_date_open: true } },
  { status: 200, body: { date: '2030-01-07', location: 'Mock Place B', available_slots: ['10:00'] } },
  { status: 200, body: { date: '2030-01-07', location: 'Mock Place B', available_slots: [] } },
  { status: 409, body: { error: 'slot_conflict', message: 'Slot taken. Free: 11:00.' } },
  { status: 409, body: { error: 'closed_day' } },
  { status: 409, body: { error: 'location_required' } },
  { status: 400, body: { error: 'unknown_location' } },
  { status: 409, body: { error: 'outside_hours', message: 'Open from 09:00 to 17:00.' } },
];
const ACCOUNTS = [
  ['two valid places', [PLACE_A, PLACE_B], ['Mock Place B', 'Mock Place A']],
  ['a null-hours place + a valid one', parseCalendarPlaces([PLACE_NULL_HOURS, PLACE_A]), ['Mock Place N', 'Mock Place A']],
  ['a null-hours place alone', parseCalendarPlaces([PLACE_NULL_HOURS]), ['Mock Place N']],
] as const;
for (const [account, accountPlaces, placeNames] of ACCOUNTS) {
  assert.ok(accountPlaces.length > 0, `${account}: places kept`);
  const accountTools = toolsWith([...accountPlaces]);
  for (const [name, t] of Object.entries(accountTools)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tool = t as any;
    assert.doesNotMatch(tool.description, IDS, `${account} ${name}: description holds an id`);
    assert.doesNotMatch(schemaOf(tool), IDS, `${account} ${name}: schema holds an id`);
  }
  for (const r of OUTPUT_REPLIES) {
    for (const [name, args] of CALLS) {
      for (const place of [undefined, ...placeNames, 'nowhere']) {
        reply = r;
        const out = await run(accountTools[name], { ...args, place });
        assert.doesNotMatch(out, IDS, `${account} ${name} output holds an id: ${out}`);
      }
    }
  }
}
// The null-hours place stays bookable by name: the web still gets its id.
sent = [];
reply = { status: 200, body: OK };
await run(toolsWith(parseCalendarPlaces([PLACE_NULL_HOURS, PLACE_A])).book_appointment, { ...CALLS[2][1], place: 'Mock Place N' });
{
  const body = JSON.parse(sent[0]!.raw) as Record<string, unknown>;
  assert.equal(body['location_id'], 'loc_n');
  assert.equal(body['location'], 'Mock Place N');
}

// ---- 4. the four refusals: allowlisted, spoken verbatim ----

const names = SPEAKABLE_REFUSALS.map((r) => r.name);
for (const code of ['unknown_location', 'location_required', 'outside_hours', 'closed_day']) {
  assert.ok(names.includes(code), `${code} allowlisted`);
}
assert.ok(!names.includes('wrong_day_for_center'), 'wrong_day_for_center retired');

// Mock sentences, as the web would send them in the account's language.
const REFUSALS = [
  [400, { error: 'unknown_location', message: 'We do not have that place. Which of our places would you like?' }],
  [409, { error: 'location_required', message: 'Which of our places would you like: Mock Place A or Mock Place B?' }],
  [409, { error: 'outside_hours', message: 'Mock Place A is open from 09:00 to 17:00 that day.' }],
  [409, { error: 'closed_day', message: 'Mock Place A is closed on Friday. The next open day is Sunday 2030-01-13.' }],
  [409, { error: 'closed_day', message: 'המקום סגור ביום שישי. היום הפתוח הבא: יום ראשון.' }],
] as const;
for (const [status, body] of REFUSALS) {
  for (const [name, args] of CALLS) {
    reply = { status, body };
    assert.equal(await run(tools[name], { ...args, place: 'Mock Place A' }), body.message, `${name} ${body.error}`);
  }
}
// without a usable message (absent, empty, not a string): the tool's NOT_KNOWN
// instruction, never the code, for each of the four codes, on every tool
for (const code of ['unknown_location', 'location_required', 'outside_hours', 'closed_day']) {
  for (const body of [{ error: code }, { error: code, message: '  ' }, { error: code, message: 42 }]) {
    for (const [name, args] of CALLS) {
      reply = { status: code === 'unknown_location' ? 400 : 409, body };
      const out = await run(tools[name], { ...args, place: 'Mock Place A' });
      assert.equal(out, notKnownFor(name), `${name} ${JSON.stringify(body)}`);
      assert.ok(!out.includes(code), `${name}: code spoken`);
    }
  }
  assert.equal(placeRefusalText({ error: code }), NEUTRAL_REFUSAL, `${code}: no message → neutral`);
}
// a 7+ digit run anywhere in the body → NOT_KNOWN, on every tool
for (const body of [
  { error: 'closed_day', message: 'Closed today, call 0501234567.' },
  { error: 'outside_hours', message: 'Open 09:00 to 17:00.', next: '15550000001' },
  { error: 'location_required', message: 'Which place? Ref 1234567.' },
  { error: 'unknown_location', message: 'Unknown place 9999999.' },
]) {
  for (const [name, args] of CALLS) {
    reply = { status: 409, body };
    assert.equal(await run(tools[name], { ...args, place: 'Mock Place A' }), notKnownFor(name), `${name} ${body.error} digits`);
  }
}
// the pure helpers
assert.equal(placeRefusalText({ error: 'slot_conflict', message: 'm' }), null);
assert.equal(placeRefusalText({ error: 'closed_day', message: ' Closed. ' }), 'Closed.');
assert.equal(placeRefusalText({ error: 'closed_day', message: 'call 0501234567' }), NEUTRAL_REFUSAL);
assert.equal(formatListDates({ error: 'closed_day', message: 'Closed that day.', dates: [] }), 'Closed that day.');

console.log('ALL CALENDAR-PLACES TESTS PASSED');
process.exit(0);
