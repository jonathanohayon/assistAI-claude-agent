// The calendar date tools take the day the caller said (`day`, `next_week`,
// `time`) and resolve it to the ISO date themselves (src/resolve-day.ts).
//
// Covered, with a fetch recorder and fixed clocks:
//  - incidents A ("mardi à dix heures" → was 2026-12-09) and B ("Wednesday at
//    ten" → was the 10th): the request carries the resolved date and the reply
//    reads back the resolved weekday + date;
//  - mismatch / ambiguous / past / missing day → ONE sentence, NO web call;
//  - date-only calls: requests byte-identical to main (captured from main in
//    fixtures/day-resolver-main-requests.json);
//  - the schemas: main's (fixtures/day-resolver-schemas-main.json) plus the new
//    optional parameters only, `date` optional, and the DAY_HINT sentence;
//  - the account's zone exactly as the per-call context reads it;
//  - fail-open: a resolver throw → the given date as is, or a neutral sentence.
// Run with:  npx tsx tests/day-resolver-tools.test.ts   (and under TZ=UTC)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Mock web env only — no real host, no real secret.
process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'mock';

const { llm } = await import('@livekit/agents');
const { makeCalendarTools, DAY_HINT, DAY_REPLIES, CONFIRM_DAY_BEFORE_BOOKING } = await import('../tools/calendar.js');
const { buildPerCallContext } = await import('../src/per-call-context.js');

type Sent = { url: string; headers: Record<string, string>; body: string };
let sent: Sent[] = [];
let reply: unknown = {};
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  sent.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()), body: String(init?.body ?? '') });
  return new Response(JSON.stringify(reply), { status: 200 });
}) as typeof fetch;

const realLog = console.log;
const realError = console.error;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = async (tool: any, args: unknown): Promise<string> => {
  console.log = () => {};
  console.error = () => {};
  try {
    return (await tool.execute(args, {})) as string;
  } finally {
    console.log = realLog;
    console.error = realError;
  }
};

const JLM = 'Asia/Jerusalem';
const INCIDENT = new Date('2026-12-08T02:48:00Z'); // Tuesday 04:48 Jerusalem
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const toolsAt = (now: Date, opts: { language?: unknown; timeZone?: unknown; places?: any; resolveDay?: any } = {}): any =>
  makeCalendarTools({
    dialedPhone: '+15550000000',
    tenantUserId: '',
    getCallerPhone: () => '+15550000001',
    features: { calendar: true, crm: false },
    language: opts.language ?? 'fr',
    ...('timeZone' in opts ? { timeZone: opts.timeZone } : { timeZone: JLM }),
    ...(opts.places ? { places: opts.places } : {}),
    ...(opts.resolveDay ? { resolveDay: opts.resolveDay } : {}),
    now: () => now,
  });
const bodyOf = (i = 0) => JSON.parse(sent[i]!.body) as Record<string, unknown>;
const CONFIRM = ` ${CONFIRM_DAY_BEFORE_BOOKING}`;
const SLOTS = (iso: string) => ({ date: iso, location: null, available_slots: ['10:00', '11:00'] });

const ORIGINAL_TZ = process.env['TZ'];
for (const processZone of [ORIGINAL_TZ, 'UTC', 'Pacific/Kiritimati', 'America/Los_Angeles']) {
  if (processZone === undefined) delete process.env['TZ'];
  else process.env['TZ'] = processZone;
  const label = `TZ=${processZone ?? '(machine)'}`;

  // ── Incident A: "mardi à dix heures" at Tuesday 04:48 ──
  {
    const cal = toolsAt(INCIDENT);
    sent = [];
    reply = SLOTS('2026-12-08');
    const out = await run(cal.check_availability, { day: 'tue', time: '10:00', duration: 30 });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.body, '{"date":"2026-12-08","location":null,"duration":30}', `${label} A: body`);
    assert.equal(out, `Le mardi 8 décembre 2026 (2026-12-08), créneaux libres : 10:00, 11:00${CONFIRM}`, `${label} A: reply`);
    sent = [];
    reply = SLOTS('2026-12-15');
    await run(cal.check_availability, { day: 'tue', time: '03:00' });
    assert.equal(bodyOf().date, '2026-12-15', `${label} A: 03:00 passed → next Tuesday`);
    sent = [];
    reply = SLOTS('2026-12-09');
    await run(cal.check_availability, { day: 'tomorrow' });
    assert.equal(bodyOf().date, '2026-12-09', `${label} A: tomorrow`);
    // Booking and rescheduling resolve the same way (their time is the asked time).
    sent = [];
    reply = { success: true, summary: 'RDV le 2026-12-08 à 10:00.' };
    const booked = await run(cal.book_appointment, { name: 'Mock Client', day: 'tue', time: '10:00' });
    assert.equal(bodyOf().date, '2026-12-08', `${label} A: book`);
    assert.equal(booked, 'RDV le mardi 8 décembre 2026 (2026-12-08) à 10:00.');
    sent = [];
    reply = { success: true };
    const moved = await run(cal.reschedule_appointment, { event_id: 'evt_mock', day: 'tue', new_time: '03:00' });
    assert.equal(bodyOf().newDate, '2026-12-15', `${label} A: reschedule 03:00 → next week`);
    assert.equal(moved, 'RDV déplacé au mardi 15 décembre 2026 (2026-12-15) à 03:00.');
    sent = [];
    reply = { dates: [], requested_date: '2026-12-09', requested_date_open: true };
    const listed = await run(cal.list_available_dates, { day: 'tomorrow' });
    assert.equal(bodyOf().after, '2026-12-09', `${label} A: list after`);
    assert.ok(listed.startsWith('Le mercredi 9 décembre 2026 (2026-12-09) est ouvert.'), listed);
  }

  // ── Incident B: "Wednesday at ten", the same instant ± 1 h, English call ──
  for (const offsetMin of [-60, 0, 60]) {
    const cal = toolsAt(new Date(INCIDENT.getTime() + offsetMin * 60_000), { language: 'en' });
    sent = [];
    reply = SLOTS('2026-12-09');
    const out = await run(cal.check_availability, { day: 'wed', time: '10:00' });
    assert.equal(bodyOf().date, '2026-12-09', `${label} B ${offsetMin}: the 9th`);
    assert.notEqual(bodyOf().date, '2026-12-10', `${label} B ${offsetMin}: never the 10th`);
    assert.ok(out.startsWith('Le Wednesday, December 9, 2026 (2026-12-09), créneaux libres'), out);
    // The model's own date (the 10th, a Thursday) + day "wed" → mismatch, no web call.
    sent = [];
    const mismatch = await run(cal.check_availability, { day: 'wed', date: '2026-12-10', time: '10:00' });
    assert.equal(sent.length, 0, `${label} B: no web call on mismatch`);
    assert.equal(
      mismatch,
      'Le jour dit (Wednesday, December 9, 2026 (2026-12-09)) et la date donnée (Thursday, December 10, 2026 (2026-12-10)) ne correspondent pas : demande à la personne laquelle des deux elle veut, puis rappelle le tool avec sa réponse.',
    );
  }

  // ── mismatch / ambiguous / past / missing: one sentence, NO web call, every date tool ──
  {
    const MONDAY = new Date('2026-12-07T08:00:00Z'); // Monday 10:00 Jerusalem
    const cal = toolsAt(MONDAY);
    const NO_CALL: [string, Record<string, unknown>, string][] = [
      [
        'check_availability',
        { day: 'tue', next_week: true },
        DAY_REPLIES.ambiguous('mardi 8 décembre 2026 (2026-12-08)', 'mardi 15 décembre 2026 (2026-12-15)'),
      ],
      [
        'book_appointment',
        { name: 'Mock Client', day: 'tue', next_week: true, time: '10:00' },
        DAY_REPLIES.ambiguous('mardi 8 décembre 2026 (2026-12-08)', 'mardi 15 décembre 2026 (2026-12-15)'),
      ],
      [
        'reschedule_appointment',
        { event_id: 'evt_mock', day: 'wed', new_date: '2026-12-10', new_time: '10:00' },
        DAY_REPLIES.mismatch('mercredi 9 décembre 2026 (2026-12-09)', 'jeudi 10 décembre 2026 (2026-12-10)'),
      ],
      [
        'list_available_dates',
        { day: 'thu', next_week: true },
        DAY_REPLIES.ambiguous('jeudi 10 décembre 2026 (2026-12-10)', 'jeudi 17 décembre 2026 (2026-12-17)'),
      ],
      ['check_availability', { date: '2026-12-06' }, DAY_REPLIES.past('dimanche 6 décembre 2026 (2026-12-06)')],
      ['book_appointment', { name: 'Mock Client', date: '2026-12-06', time: '10:00' }, DAY_REPLIES.past('dimanche 6 décembre 2026 (2026-12-06)')],
      ['reschedule_appointment', { event_id: 'evt_mock', new_date: '2025-12-09', new_time: '10:00' }, DAY_REPLIES.past('mardi 9 décembre 2025 (2025-12-09)')],
      ['list_available_dates', { after: '2026-12-06' }, DAY_REPLIES.past('dimanche 6 décembre 2026 (2026-12-06)')],
      ['check_availability', {}, DAY_REPLIES.missing],
      ['check_availability', { date: null, day: null }, DAY_REPLIES.missing],
      ['book_appointment', { name: 'Mock Client', time: '10:00' }, DAY_REPLIES.missing],
      ['reschedule_appointment', { event_id: 'evt_mock', new_time: '10:00' }, DAY_REPLIES.missing],
      ['check_availability', { day: 'tue', date: '2026-02-30' }, DAY_REPLIES.missing],
    ];
    for (const [name, args, want] of NO_CALL) {
      sent = [];
      reply = { success: true, summary: 'ok', dates: [], available_slots: ['10:00'] };
      assert.equal(await run(cal[name], args), want, `${label} ${name} ${JSON.stringify(args)}`);
      assert.equal(sent.length, 0, `${label} ${name} ${JSON.stringify(args)}: no web call`);
      assert.ok(!want.includes('\n') && (want.match(/ : /g) ?? []).length >= 1, 'one sentence');
    }
    // A Hebrew call reads the dates back in Hebrew.
    sent = [];
    const he = await run(toolsAt(MONDAY, { language: 'he' }).check_availability, { day: 'tue', next_week: true });
    assert.equal(he, DAY_REPLIES.ambiguous('יום שלישי, 8 בדצמבר 2026 (2026-12-08)', 'יום שלישי, 15 בדצמבר 2026 (2026-12-15)'));
    assert.equal(sent.length, 0);
    // list_available_dates with neither day nor after: from today, as on main.
    sent = [];
    reply = { dates: [] };
    await run(cal.list_available_dates, {});
    assert.equal(sent[0]!.body, '{"location":null,"count":3}');
  }

  // ── the account's zone, exactly as the per-call context reads it ──
  {
    const LATE = new Date('2026-12-08T23:30:00Z'); // Wed 00:30 Paris · Wed 01:30 Jerusalem · Tue 18:30 New York
    for (const [timeZone, want] of [
      ['Europe/Paris', '2026-12-09'],
      ['America/New_York', '2026-12-08'],
      [undefined, '2026-12-09'],
      ['Mars/Olympus', '2026-12-09'],
    ] as const) {
      const cal = toolsAt(LATE, { timeZone });
      sent = [];
      reply = SLOTS(want);
      await run(cal.check_availability, { day: 'today' });
      assert.equal(bodyOf().date, want, `${label} zone ${String(timeZone)}: today`);
      // The same date as "today" in the per-call context the model is shown.
      const pcc = buildPerCallContext('', undefined, 'fr', LATE, timeZone).perCallContext;
      assert.ok(pcc.includes(`- Aujourd'hui : `) && pcc.includes(`(\`${want}\`)`), `${label} zone ${String(timeZone)}: per-call context today`);
    }
    // No timeZone key at all (config-fetcher drops an absent / invalid value).
    const noKey = makeCalendarTools({ dialedPhone: '+15550000000', tenantUserId: '', features: { calendar: true, crm: false }, now: () => LATE });
    sent = [];
    reply = SLOTS('2026-12-09');
    await run(noKey.check_availability, { day: 'today' });
    assert.equal(bodyOf().date, '2026-12-09', `${label} no timeZone key → Jerusalem`);
  }

  // ── fail-open: a resolver throw ──
  {
    const throwing = () => {
      throw new Error('resolver down');
    };
    const cal = toolsAt(INCIDENT, { resolveDay: throwing });
    sent = [];
    reply = SLOTS('2026-12-09');
    await run(cal.check_availability, { date: '2026-12-09', day: 'wed' });
    assert.equal(sent[0]!.body, '{"date":"2026-12-09","location":null,"duration":30}', `${label} throw + date → the date as is`);
    sent = [];
    assert.equal(await run(cal.check_availability, { day: 'wed' }), DAY_REPLIES.unreadable, `${label} throw, no date`);
    assert.equal(await run(cal.book_appointment, { name: 'Mock Client', day: 'wed', time: '10:00' }), DAY_REPLIES.unreadable);
    assert.equal(sent.length, 0, `${label} throw, no date: no web call`);
    // A throwing clock too.
    const badClock = makeCalendarTools({
      dialedPhone: '+15550000000',
      tenantUserId: '',
      features: { calendar: true, crm: false },
      now: () => {
        throw new Error('clock down');
      },
    });
    sent = [];
    reply = SLOTS('2026-12-09');
    await run(badClock.check_availability, { date: '2026-12-09' });
    assert.equal(bodyOf().date, '2026-12-09', `${label} throwing clock + date`);
  }

  // ── date-only requests: byte-identical to main (url + headers + body) ──
  {
    const fx = JSON.parse(readFileSync(new URL('./fixtures/day-resolver-main-requests.json', import.meta.url), 'utf8')) as {
      cases: { id: string; tool: string; places: unknown; args: Record<string, unknown>; main: Sent[] }[];
    };
    assert.ok(fx.cases.length >= 150);
    for (const c of fx.cases) {
      const cal = toolsAt(INCIDENT, { places: c.places });
      sent = [];
      reply = { success: true, summary: 'ok', dates: [], available_slots: [], events: [] };
      await run(cal[c.tool], c.args);
      assert.deepEqual(sent, c.main, `${label} case ${c.id} ${c.tool} ${JSON.stringify(c.args)}`);
    }
  }
}
if (ORIGINAL_TZ === undefined) delete process.env['TZ'];
else process.env['TZ'] = ORIGINAL_TZ;

// ── schemas: main's + the new optional parameters only ──
{
  const fx = JSON.parse(readFileSync(new URL('./fixtures/day-resolver-schemas-main.json', import.meta.url), 'utf8')) as {
    tools: Record<string, { description: string; parameters: { properties: Record<string, unknown>; required: string[] } }>;
  };
  const SETS = {
    none: [],
    one: [{ id: 'loc_a', name: 'Mock Place A' }],
    two: [
      { id: 'loc_a', name: 'Mock Place A' },
      { id: 'loc_b', name: 'Mock Place B' },
    ],
  };
  const NEW_PARAMS: Record<string, { date: string | null; extra: string[] }> = {
    check_availability: { date: 'date', extra: ['day', 'next_week', 'time'] },
    book_appointment: { date: 'date', extra: ['day', 'next_week'] },
    reschedule_appointment: { date: 'new_date', extra: ['day', 'next_week'] },
    list_available_dates: { date: null, extra: ['day', 'next_week'] },
  };
  const DAY_SCHEMA = {
    anyOf: [
      { type: 'string', enum: ['today', 'tomorrow', 'day_after_tomorrow', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] },
      { type: 'null' },
    ],
  };
  let seen = 0;
  for (const [k, places] of Object.entries(SETS)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tools: any = makeCalendarTools({ dialedPhone: '+15550000000', tenantUserId: '', places, timeZone: 'Europe/Paris' });
    assert.deepEqual(Object.keys(tools).sort(), Object.keys(fx.tools).filter((n) => n.startsWith(`${k}/`)).map((n) => n.slice(k.length + 1)).sort());
    for (const name of Object.keys(tools)) {
      const main = fx.tools[`${k}/${name}`]!;
      const now = JSON.parse(JSON.stringify(llm.toJsonSchema(tools[name].parameters))) as typeof main.parameters;
      const change = NEW_PARAMS[name];
      if (!change) {
        assert.deepEqual({ description: tools[name].description, parameters: now }, main, `${k}/${name}: unchanged`);
        continue;
      }
      seen++;
      // Exactly main's keys + the new ones, in that order.
      assert.deepEqual(Object.keys(now.properties), [...Object.keys(main.parameters.properties), ...change.extra], `${k}/${name}: keys`);
      assert.deepEqual(now.properties['day'], DAY_SCHEMA, `${k}/${name}: day`);
      assert.deepEqual(now.properties['next_week'], { type: ['boolean', 'null'] }, `${k}/${name}: next_week`);
      if (change.extra.includes('time')) assert.deepEqual(now.properties['time'], { type: ['string', 'null'] });
      // `date` (new_date) is now nullable; every other main property is identical.
      for (const p of Object.keys(main.parameters.properties)) {
        if (p === change.date) {
          assert.deepEqual(now.properties[p], { type: ['string', 'null'] }, `${k}/${name}: ${p} optional`);
          assert.equal((main.parameters.properties[p] as { type: string }).type, 'string');
        } else {
          assert.deepEqual(now.properties[p], main.parameters.properties[p], `${k}/${name}: ${p} unchanged`);
        }
      }
      const { properties: _a, ...restNow } = now;
      const { properties: _b, ...restMain } = main.parameters;
      assert.deepEqual(restNow, { ...restMain, required: [...restMain.required, ...change.extra] }, `${k}/${name}: rest`);
      // The description tells the model to pass the day, never compute the date.
      const d = tools[name].description as string;
      assert.match(d, /do NOT compute the date yourself/, `${k}/${name}: hint`);
      if (name === 'list_available_dates') {
        assert.ok(d.includes('`after` only if the caller gave an explicit calendar date'));
        assert.ok(!d.includes('passe `after` = CETTE date'), 'the old "pass the date" wording is gone');
      } else if (name === 'reschedule_appointment') {
        assert.equal(d, main.description.replace(/( Si la réponse| Si elle dit)/, `${DAY_HINT.replace('`date`', '`new_date`').replace('`time`', '`new_time`')}$1`));
      } else {
        assert.equal(d, main.description.replace(/( Si la réponse| Si elle dit)/, `${DAY_HINT}$1`), `${k}/${name}: description = main + hint`);
      }
    }
  }
  assert.equal(seen, 12);
  assert.equal(
    DAY_HINT,
    ' Pass `day` (e.g. "wed"; also "today", "tomorrow", "day_after_tomorrow") and `time`; do NOT compute the date yourself. `date` only if the caller gave an explicit calendar date. "prochain" / "next" + a weekday → also next_week: true.',
  );
}

console.log('day-resolver-tools: all assertions passed');
