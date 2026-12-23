// Calendar tools read every date back with its weekday, in the call's language.
//
// Incident: a caller said "Tuesday", the model sent the ISO date of Wednesday,
// and the tools only answered with that ISO date, so the caller never heard
// the mismatch. Now every availability / booking reply names the weekday +
// date ("mercredi 9 décembre 2026 (2026-12-09)"), with the words of the
// per-call context's days-ahead list, and the free-slots reply asks the model
// to repeat the day and wait for the caller's agreement before booking.
//
// Covered: fr / he / en; the incident instant with a Jerusalem account; a
// Paris account at 23:30 UTC; a date-only value never shifts a day whatever
// the process zone (several TZ values set at runtime); request bodies and
// headers byte-identical; tool descriptions + schemas pinned to main; a
// formatting failure falls back to the historical ISO-only text, never a throw.
// Run with:  npx tsx tests/date-readback.test.ts   (and under TZ=UTC)
import assert from 'node:assert/strict';
import { foundEvents } from './helpers/found-events.js';
import { withExplicitDay } from './helpers/day-said.js';
import { createHash } from 'node:crypto';

// Mock web env only — no real host, no real secret.
process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'mock';

const { llm } = await import('@livekit/agents');
const { makeCalendarTools, formatListDates, CONFIRM_DAY_BEFORE_BOOKING, AVAILABILITY_NOT_OPENING } = await import('../tools/calendar.js');
const { makeDateReadback, readBackIn } = await import('../src/date-readback.js');
const { renderDaysAhead, spokenIsoDate } = await import('../src/per-call-context.js');

// ---- fetch recorder: every request (url, headers, body) + a canned reply ----

type Sent = { url: string; headers: Record<string, string>; body: string };
let sent: Sent[] = [];
let reply: unknown = {};
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  sent.push({
    url,
    headers: Object.fromEntries(new Headers(init?.headers).entries()),
    body: String(init?.body ?? ''),
  });
  return new Response(JSON.stringify(reply), { status: 200 });
}) as typeof fetch;

const realLog = console.log;
const realError = console.error;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = async (tool: any, args: unknown): Promise<string> => {
  console.log = () => {};
  console.error = () => {};
  try {
    return (await tool.execute(withExplicitDay(tool, args), {})) as string;
  } finally {
    console.log = realLog;
    console.error = realError;
  }
};

const JERUSALEM = 'Asia/Jerusalem';
const PARIS = 'Europe/Paris';
const toolsFor = (language: unknown, timeZone: unknown = JERUSALEM) =>
  makeCalendarTools({
    unconfirmedWrites: foundEvents(),
    dialedPhone: '+15550000000',
    tenantUserId: '',
    getCallerPhone: () => '+15550000001',
    features: { calendar: true, crm: false },
    language,
    timeZone,
    // Fixed clock (the incident instant): the dates below are never "past".
    now: () => new Date('2026-12-08T02:48:00Z'),
  });

// The incident: 2026-12-08T02:48:00Z = Tuesday 04:48 in Jerusalem.
const INCIDENT = new Date('2026-12-08T02:48:00Z');
const TUE = '2026-12-08';
const WED = '2026-12-09';

const SPOKEN = {
  fr: { [TUE]: 'mardi 8 décembre 2026', [WED]: 'mercredi 9 décembre 2026' },
  en: { [TUE]: 'Tuesday, December 8, 2026', [WED]: 'Wednesday, December 9, 2026' },
  he: { [TUE]: 'יום שלישי, 8 בדצמבר 2026', [WED]: 'יום רביעי, 9 בדצמבר 2026' },
} as const;
const LANGS = ['fr', 'en', 'he'] as const;

const CONFIRM = ` ${CONFIRM_DAY_BEFORE_BOOKING}`;
assert.equal(
  CONFIRM_DAY_BEFORE_BOOKING,
  'Avant de réserver, répète ce jour et cette date à la personne et attends son accord.',
);

// ---- the core expectations, re-run under several process zones ----

async function core(processZone: string): Promise<void> {
  const where = `(process TZ=${processZone})`;
  for (const lang of LANGS) {
    const cal = toolsFor(lang);
    // The label is the days-ahead list's own words for that day.
    const list = renderDaysAhead(INCIDENT, lang, JERUSALEM);
    for (const iso of [TUE, WED]) {
      assert.equal(spokenIsoDate(iso, lang), SPOKEN[lang][iso], `${lang} ${iso} ${where}`);
      assert.ok(list.includes(`${SPOKEN[lang][iso]} (\`${iso}\`)`), `${lang}: ${iso} same words as the context ${where}`);
    }

    // check_availability(Wednesday): the wrong day is now audible.
    reply = { date: WED, location: null, available_slots: ['10:00', '11:00'] };
    assert.equal(
      await run(cal.check_availability, { date: WED, duration: 30 }),
      `Le ${SPOKEN[lang][WED]} (${WED}), créneaux libres : 10:00, 11:00${CONFIRM}`,
      `${lang}: check_availability(${WED}) ${where}`,
    );
    // check_availability(Tuesday).
    reply = { date: TUE, location: null, available_slots: ['10:00'] };
    assert.equal(
      await run(cal.check_availability, { date: TUE }),
      `Le ${SPOKEN[lang][TUE]} (${TUE}), créneaux libres : 10:00${CONFIRM}`,
      `${lang}: check_availability(${TUE}) ${where}`,
    );
    // No slot left that day.
    reply = { date: TUE, location: null, available_slots: [] };
    assert.equal(
      await run(cal.check_availability, { date: TUE }),
      `Aucun créneau disponible le ${SPOKEN[lang][TUE]} (${TUE}).`,
    );
    // The web's "no slot, next dates" reason: the asked date and each
    // suggested date are read back, the web's weekday word replaced.
    reply = {
      date: TUE,
      available_slots: [],
      reason: `Plus de créneau disponible pour le ${TUE}. Prochaines dates à Mock Place A : mercredi ${WED}.`,
      suggested_dates: [{ date: WED, weekday: 'mercredi' }],
    };
    assert.equal(
      await run(cal.check_availability, { date: TUE }),
      `Plus de créneau disponible pour le ${SPOKEN[lang][TUE]} (${TUE}). Prochaines dates à Mock Place A : ${SPOKEN[lang][WED]} (${WED}).`,
      `${lang}: reason read back ${where}`,
    );

    // list_available_dates: each item carries the worker's weekday.
    reply = { location: null, dates: [{ date: TUE, weekday: 'mardi' }, { date: WED, weekday: 'mercredi' }] };
    assert.equal(
      await run(cal.list_available_dates, {}),
      `Prochaines dates ouvertes : ${SPOKEN[lang][TUE]} (${TUE}), ${SPOKEN[lang][WED]} (${WED}). ${AVAILABILITY_NOT_OPENING}`,
    );
    reply = { location: null, dates: [{ date: WED, weekday: 'mercredi' }], requested_date: TUE, requested_date_open: false };
    assert.equal(
      await run(cal.list_available_dates, { after: TUE }),
      `Le ${SPOKEN[lang][TUE]} (${TUE}) n'est pas ouvert. Prochaines dates ouvertes : ${SPOKEN[lang][WED]} (${WED}). ${AVAILABILITY_NOT_OPENING}`,
    );

    // book_appointment: the confirmation names the weekday + date.
    reply = { success: true, summary: `RDV confirmé le ${WED} à 10:00 pour Mock Client à Mock Place A` };
    assert.equal(
      await run(cal.book_appointment, { name: 'Mock Client', date: WED, time: '10:00' }),
      `RDV confirmé le ${SPOKEN[lang][WED]} (${WED}) à 10:00 pour Mock Client à Mock Place A`,
      `${lang}: booking confirmation ${where}`,
    );
    reply = { success: true };
    assert.equal(
      await run(cal.book_appointment, { name: 'Mock Client', date: WED, time: '10:00' }),
      `RDV confirmé le ${SPOKEN[lang][WED]} (${WED}) à 10:00 pour Mock Client.`,
    );

    // reschedule_appointment: same for the new date.
    reply = { success: true, summary: `RDV déplacé au ${TUE} à 10:00 (Mock Place A).` };
    assert.equal(
      await run(cal.reschedule_appointment, { event_id: 'evt_mock1', new_date: TUE, new_time: '10:00' }),
      `RDV déplacé au ${SPOKEN[lang][TUE]} (${TUE}) à 10:00 (Mock Place A).`,
    );
    reply = { success: true };
    assert.equal(
      await run(cal.reschedule_appointment, { event_id: 'evt_mock1', new_date: TUE, new_time: '10:00' }),
      `RDV déplacé au ${SPOKEN[lang][TUE]} (${TUE}) à 10:00.`,
    );
  }

  // Paris account, 23:30 UTC on Tuesday = 00:30 Wednesday in Paris.
  {
    const cal = toolsFor('fr', PARIS);
    // A date-only value is a calendar day: no zone ever shifts it.
    reply = { date: TUE, location: null, available_slots: ['10:00'] };
    assert.equal(
      await run(cal.check_availability, { date: TUE }),
      `Le mardi 8 décembre 2026 (${TUE}), créneaux libres : 10:00${CONFIRM}`,
      `Paris: date-only unchanged ${where}`,
    );
    // An instant (event start) is read in the ACCOUNT's zone.
    reply = { events: [{ eventId: 'evt_mock1', summary: 'RDV Mock', start: '2026-12-08T23:30:00Z', end: '2026-12-09T00:00:00Z' }] };
    assert.equal(
      await run(cal.find_appointment, { phone: '+15550000001' }),
      '1. RDV Mock — mercredi 9 décembre 2026, 2026-12-08T23:30:00Z (eventId: evt_mock1)',
      `Paris: 23:30 UTC is Wednesday ${where}`,
    );
    // Same instant, a New York account: still Tuesday there.
    const ny = toolsFor('en', 'America/New_York');
    assert.equal(
      await run(ny.find_appointment, { phone: '+15550000001' }),
      '1. RDV Mock — Tuesday, December 8, 2026, 2026-12-08T23:30:00Z (eventId: evt_mock1)',
    );
  }
}

const machineZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
for (const tz of ['UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'America/Los_Angeles', JERUSALEM]) {
  process.env['TZ'] = tz;
  await core(tz);
}
process.env['TZ'] = machineZone;
await core(machineZone);

// ---- bad zone / unknown language: the same fallbacks as the context ----

assert.equal(makeDateReadback('de', 'Not/AZone').day(WED), `mercredi 9 décembre 2026 (${WED})`, 'unknown language → fr');
assert.equal(
  makeDateReadback('fr', 'Not/AZone').instantDay('2026-12-08T22:30:00Z'),
  'mercredi 9 décembre 2026',
  'bad zone → Jerusalem (00:30 Wednesday there)',
);
assert.equal(makeDateReadback(undefined, undefined).day('2026-12-01'), 'mardi 1er décembre 2026 (2026-12-01)');
for (const bad of ['2026-02-30', 'mardi', '2026-12-9', '', null, undefined, 42]) {
  assert.equal(makeDateReadback('fr', JERUSALEM).day(bad), null, `${String(bad)}: no read-back`);
}
assert.equal(readBackIn('no date here', makeDateReadback('fr', JERUSALEM), [WED]), 'no date here');

// ---- an unreadable date keeps the historical ISO-only text ----

{
  const cal = toolsFor('fr');
  reply = { date: 'mardi', location: null, available_slots: ['10:00'] };
  assert.equal(await run(cal.check_availability, { date: 'mardi' }), 'Le mardi, créneaux libres : 10:00');
}

// ---- fail open: Intl throwing → historical text, never a throw ----

{
  const cal = toolsFor('he');
  const RealDTF = Intl.DateTimeFormat;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (Intl as any).DateTimeFormat = function () {
    throw new RangeError('mock Intl failure');
  };
  try {
    reply = { date: WED, location: null, available_slots: ['10:00'] };
    assert.equal(await run(cal.check_availability, { date: WED }), `Le ${WED}, créneaux libres : 10:00`);
    reply = { date: WED, label: 'Mock Place A', available_slots: ['10:00'] };
    assert.equal(await run(cal.check_availability, { date: WED }), `Le ${WED} (centre Mock Place A), créneaux libres : 10:00`);
    reply = { date: WED, location: null, available_slots: [] };
    assert.equal(await run(cal.check_availability, { date: WED }), `Aucun créneau disponible le ${WED}.`);
    reply = { location: null, dates: [{ date: WED, weekday: 'mercredi' }], requested_date: WED, requested_date_open: true };
    assert.equal(await run(cal.list_available_dates, { after: WED }), `Le ${WED} est ouvert. Prochaines dates ouvertes : mercredi ${WED}. ${AVAILABILITY_NOT_OPENING}`);
    reply = { success: true, summary: `RDV confirmé le ${WED} à 10:00 pour Mock Client à Mock Place A` };
    assert.equal(
      await run(cal.book_appointment, { name: 'Mock Client', date: WED, time: '10:00' }),
      `RDV confirmé le ${WED} à 10:00 pour Mock Client à Mock Place A`,
    );
    reply = { success: true };
    assert.equal(
      await run(cal.book_appointment, { name: 'Mock Client', date: WED, time: '10:00' }),
      `RDV confirmé le ${WED} à 10:00 pour Mock Client.`,
    );
    assert.equal(await run(cal.reschedule_appointment, { event_id: 'evt_mock1', new_date: WED, new_time: '10:00' }), 'RDV déplacé.');
    reply = { events: [{ eventId: 'evt_mock1', summary: 'RDV Mock', start: '2026-12-08T23:30:00Z', end: '2026-12-09T00:00:00Z' }] };
    assert.equal(
      await run(cal.find_appointment, { phone: '+15550000001' }),
      '1. RDV Mock — 2026-12-08T23:30:00Z (eventId: evt_mock1)',
    );
  } finally {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Intl as any).DateTimeFormat = RealDTF;
  }
}

// formatListDates without a read-back (its historical signature): unchanged.
assert.equal(
  formatListDates({ dates: [{ date: WED, weekday: 'mercredi' }], requested_date: WED, requested_date_open: true }),
  `Le ${WED} est ouvert. Prochaines dates ouvertes : mercredi ${WED}.`,
);

// ---- requests to the web: byte-identical whatever the language ----

const CALLS: [string, unknown][] = [
  ['check_availability', { date: WED, duration: 60 }],
  ['check_availability', { date: TUE }],
  ['list_available_dates', { after: TUE, count: 5 }],
  ['list_available_dates', {}],
  ['book_appointment', { name: 'Mock Client', date: WED, time: '10:00', description: 'Mock service', duration: 45 }],
  ['reschedule_appointment', { event_id: 'evt_mock1', new_date: TUE, new_time: '11:00' }],
  ['find_appointment', { phone: '+15550000001', date: TUE }],
];
// The bodies as origin/main sends them.
const EXPECTED_BODIES = [
  '{"date":"2026-12-09","location":null,"duration":60}',
  '{"date":"2026-12-08","location":null,"duration":30}',
  '{"location":null,"count":5,"after":"2026-12-08"}',
  '{"location":null,"count":3}',
  '{"name":"Mock Client","phone":"+15550000001","date":"2026-12-09","time":"10:00","location":null,"description":"Mock service","duration":45}',
  '{"eventId":"evt_mock1","newDate":"2026-12-08","newTime":"11:00","location":null}',
  '{"phone":"+15550000001","date":"2026-12-08"}',
];
const recorded: string[] = [];
for (const lang of [undefined, 'fr', 'he', 'en', 'de']) {
  for (const zone of [undefined, JERUSALEM, PARIS, 'Not/AZone']) {
    const cal = toolsFor(lang, zone) as Record<string, unknown>;
    const lines: string[] = [];
    for (const [i, [name, args]] of CALLS.entries()) {
      sent = [];
      reply = { success: true, summary: 'ok', dates: [], available_slots: [], events: [] };
      await run(cal[name], args);
      assert.equal(sent.length, 1, `${name}: one request`);
      assert.equal(sent[0]!.body, EXPECTED_BODIES[i], `${name} body (${String(lang)}, ${String(zone)})`);
      lines.push(JSON.stringify(sent[0]));
    }
    recorded.push(lines.join('\n'));
  }
}
assert.equal(new Set(recorded).size, 1, 'url + headers + body identical for every language / zone');

// ---- tool descriptions + parameter schemas: pinned ----
// The four date tools changed on purpose with feat/day-resolver (optional
// day / next_week / time parameters, `date` optional, the DAY_HINT sentence):
// (tests/day-resolver-tools.test.ts, since replaced by tests/day-said.test.ts).
// Changed on purpose again with feat/day-said-required (required day_said /
// next_said, optional weekday_said, day / next_week removed, DAY_SAID_FIRST):
// tests/day-said.test.ts checks those schemas against main's.
// list_available_dates changed on purpose with feat/next-week-range (day_said
// gains this_week / next_week, LIST_DAY_HINT names them): tests/week-range.test.ts.

const PINS: Record<string, string> = {
  'none/book_appointment': 'eb5b3646b6f49c236ccdddf0c707c5c82dd50c71ef0a0f6b5cbbb8ba6a9a939d',
  'none/cancel_appointment': 'ae43204b0c8e8da4b25bf3693ae1ba6780fe76877428326b24de0eaf00fcda4f',
  'none/check_availability': '3b5be0f65e3056210c955dccaecb6341cb39e7d2111f461433250734a5f44546',
  'none/find_appointment': '10426a500b033da9e7c757c0c41770aea27a8befba121c114d9d502397394989',
  'none/list_available_dates': '71a41cc8f3721674d007a16e6a16382365e204bfdde972ec9af6fb414067cb07',
  'none/reschedule_appointment': '244627f5e4a8e6a7a2d48e436a70e7522048105462fb0e8e5745605ca458056c',
  'none/save_contact': '9dad5231e3eaf1571a84b54e3814956bc126bb081ce19bed26e9891ab318a41c',
  'one/book_appointment': 'dfa072088bcd7785e59df60fc4acbbe25bd1dbdabd3fb2f10486968564e7e3cf',
  'one/cancel_appointment': 'ae43204b0c8e8da4b25bf3693ae1ba6780fe76877428326b24de0eaf00fcda4f',
  'one/check_availability': '5f748024964b46458bb739710e365e82c6310471e9db9817969da07b240788c0',
  'one/find_appointment': '10426a500b033da9e7c757c0c41770aea27a8befba121c114d9d502397394989',
  'one/list_available_dates': 'e151ff60f043decc1fdb1c5b08a51be7600424ae27fe47350530db645a66cb70',
  'one/reschedule_appointment': 'f4a54b9285e1a32cfdb5dcb917d492d3627bc80951109fe33745a2992635d68b',
  'one/save_contact': '9dad5231e3eaf1571a84b54e3814956bc126bb081ce19bed26e9891ab318a41c',
  'two/book_appointment': '3f96978f576fa24dc3bbecde0aa4a5ea342d52333402646cec2cbc4e7c44773c',
  'two/cancel_appointment': 'ae43204b0c8e8da4b25bf3693ae1ba6780fe76877428326b24de0eaf00fcda4f',
  'two/check_availability': 'e0bc7f2fa76ad8a10d0af4e225a6010d573fd2d14aa2a0f0ee49c3f51584d98d',
  'two/find_appointment': '10426a500b033da9e7c757c0c41770aea27a8befba121c114d9d502397394989',
  'two/list_available_dates': '70c6bcc0ef23d87b50080c84824cfd5a889fa9603ee22243ed12038bc6083de2',
  'two/reschedule_appointment': '0f3f09ff54dc935ccf165a10a24c9fed6ba33daa50d5b57931c288ab198f49d8',
  'two/save_contact': '9dad5231e3eaf1571a84b54e3814956bc126bb081ce19bed26e9891ab318a41c',
};
const PLACE_SETS = {
  none: [],
  one: [{ id: 'loc_a', name: 'Mock Place A' }],
  two: [
    { id: 'loc_a', name: 'Mock Place A' },
    { id: 'loc_b', name: 'Mock Place B' },
  ],
} as const;
for (const lang of [undefined, 'fr', 'he', 'en']) {
  const seen: Record<string, string> = {};
  for (const [k, places] of Object.entries(PLACE_SETS)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tools: any = makeCalendarTools({ dialedPhone: '+15550000000', tenantUserId: '', places, language: lang, timeZone: PARIS });
    for (const name of Object.keys(tools).sort()) {
      const t = tools[name];
      const s = JSON.stringify({ description: t.description, parameters: llm.toJsonSchema(t.parameters) });
      seen[`${k}/${name}`] = createHash('sha256').update(s).digest('hex');
    }
  }
  assert.deepEqual(seen, PINS, `descriptions + schemas unchanged (${String(lang)})`);
}

console.log('date-readback: all assertions passed');
