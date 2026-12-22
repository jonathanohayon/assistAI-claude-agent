// The date tools (check_availability, book_appointment,
// reschedule_appointment, list_available_dates) REQUIRE the model to state
// what the caller said about the day: `day_said` (+ `next_said`); `date` only
// with day_said = "explicit_date" (with any other value a date is only a
// cross-check of the day the tool resolves). The day is resolved by src/resolve-day.ts
// (#83's resolver, reused through a 1:1 mapping).
//
// Covered, with a fetch recorder, fixed instants, under the machine zone,
// TZ=UTC and two far zones:
//  - every day_said value → the date #83's resolver gives for that day code,
//    on every weekday of a week, for the three booking tools;
//  - the four measured calls (2026-12-08T03:52Z, Tuesday 05:52 Jerusalem);
//  - missing / unknown day_said, a date without day_said, a weekday without
//    next_said, explicit_date without a date → ONE short sentence, NO web call;
//  - a refused call followed by a valid resend: the resend is served exactly
//    like a first call (the tools keep no state between calls);
//  - the zod schema accepts a call without day_said (so the framework never
//    answers with its long validation error) and the JSON schema the model
//    receives has day_said / next_said non-nullable and in `required`;
//  - explicit-date calls send main's requests byte for byte;
//  - fail-open on a resolver throw; the per-call [tool] line carries day_said.
// What can't be unit-tested: that the real engines (OpenAI, xAI) fill
// day_said, and that a refused-then-resent call completes within one turn;
// that is proven by the maintainer's live calls after release, on both engines.
// Run with:  npx tsx tests/day-said.test.ts   (and under TZ=UTC)
import assert from 'node:assert/strict';
import { foundEvents } from './helpers/found-events.js';
import { readFileSync } from 'node:fs';

// Mock web env only — no real host, no real secret.
process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'mock';

const { llm } = await import('@livekit/agents');
const { makeCalendarTools, DAY_HINT, LIST_DAY_HINT, DAY_SAID_FIRST, DAY_REPLIES, CONFIRM_DAY_BEFORE_BOOKING } = await import(
  '../tools/calendar.js'
);
const { resolveDay, DAY_CODES, DAY_SAID_VALUES, LIST_DAY_SAID_VALUES } = await import('../src/resolve-day.js');

type Sent = { url: string; headers: Record<string, string>; body: string };
let sent: Sent[] = [];
let reply: unknown = {};
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  sent.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()), body: String(init?.body ?? '') });
  return new Response(JSON.stringify(reply), { status: 200 });
}) as typeof fetch;

const realLog = console.log;
const realError = console.error;
let logged: string[] = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = async (tool: any, args: unknown): Promise<string> => {
  logged = [];
  console.log = (...a: unknown[]) => void logged.push(a.map(String).join(' '));
  console.error = () => {};
  try {
    return (await tool.execute(args, {})) as string;
  } finally {
    console.log = realLog;
    console.error = realError;
  }
};

const JLM = 'Asia/Jerusalem';
const MEASURED = new Date('2026-12-08T03:52:00Z'); // Tuesday 05:52 Jerusalem
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const toolsAt = (now: Date, opts: { language?: unknown; timeZone?: unknown; places?: any; resolveDay?: any } = {}): any =>
  makeCalendarTools({
    unconfirmedWrites: foundEvents(),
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
const OK = { success: true, summary: 'ok', dates: [], available_slots: ['10:00'] };

/** The three booking tools, each with its date / time keys and the request key carrying the date. */
const BOOKING_TOOLS = [
  { name: 'check_availability', base: {}, dateKey: 'date', timeKey: 'time', sentKey: 'date' },
  { name: 'book_appointment', base: { name: 'Mock Client' }, dateKey: 'date', timeKey: 'time', sentKey: 'date' },
  { name: 'reschedule_appointment', base: { event_id: 'evt_mock' }, dateKey: 'new_date', timeKey: 'new_time', sentKey: 'newDate' },
] as const;

const ORIGINAL_TZ = process.env['TZ'];
for (const processZone of [ORIGINAL_TZ, 'UTC', 'Pacific/Kiritimati', 'America/Los_Angeles']) {
  if (processZone === undefined) delete process.env['TZ'];
  else process.env['TZ'] = processZone;
  const label = `TZ=${processZone ?? '(machine)'}`;

  // ── every day_said value → the date #83's resolver gives for its day code ──
  {
    // One instant per weekday (Sun 6 … Sat 12 December 2026, 10:00 Jerusalem).
    for (let d = 6; d <= 12; d++) {
      const now = new Date(Date.UTC(2026, 11, d, 8, 0));
      const cal = toolsAt(now);
      for (const code of DAY_CODES) {
        for (const next of [false, true]) {
          for (const time of ['09:00', '11:00']) {
            const want = resolveDay({ day: code, nextWeek: next, time }, now, JLM);
            for (const t of BOOKING_TOOLS) {
              sent = [];
              reply = OK;
              const out = await run(cal[t.name], { ...t.base, day_said: code, next_said: next, [t.timeKey]: time });
              const tag = `${label} ${now.toISOString()} ${t.name} ${code} next=${next} ${time}`;
              if (want.kind === 'resolved') {
                assert.equal(sent.length, 1, `${tag}: one request`);
                assert.equal(bodyOf()[t.sentKey], want.iso, tag);
              } else {
                assert.equal(want.kind, 'ambiguous', tag);
                assert.equal(sent.length, 0, `${tag}: no web call`);
                assert.ok(out.startsWith('« Prochain » a deux lectures'), tag);
              }
            }
          }
        }
      }
    }
    // At the measured instant, each value by name (next_said false).
    const cal = toolsAt(MEASURED);
    const EXPECTED: Record<string, string> = {
      today: '2026-12-08',
      tomorrow: '2026-12-09',
      day_after_tomorrow: '2026-12-10',
      mon: '2026-12-14',
      tue: '2026-12-08',
      wed: '2026-12-09',
      thu: '2026-12-10',
      fri: '2026-12-11',
      sat: '2026-12-12',
      sun: '2026-12-13',
    };
    assert.deepEqual(Object.keys(EXPECTED), [...DAY_CODES]);
    for (const [code, iso] of Object.entries(EXPECTED)) {
      sent = [];
      reply = SLOTS(iso);
      await run(cal.check_availability, { day_said: code, next_said: false });
      assert.equal(bodyOf().date, iso, `${label} ${code}`);
    }
    sent = [];
    await run(cal.check_availability, { day_said: 'explicit_date', next_said: false, date: '2026-12-20' });
    assert.equal(bodyOf().date, '2026-12-20', `${label} explicit_date`);
    // next_said is ignored on today / tomorrow / day_after_tomorrow / explicit_date.
    for (const [args, iso] of [
      [{ day_said: 'today', next_said: true }, '2026-12-08'],
      [{ day_said: 'tomorrow', next_said: true }, '2026-12-09'],
      [{ day_said: 'day_after_tomorrow' }, '2026-12-10'],
      [{ day_said: 'explicit_date', next_said: true, date: '2026-12-20' }, '2026-12-20'],
      [{ day_said: 'explicit_date', date: '2026-12-20' }, '2026-12-20'],
    ] as const) {
      sent = [];
      await run(cal.check_availability, args);
      assert.equal(bodyOf().date, iso, `${label} next_said ignored: ${JSON.stringify(args)}`);
    }
  }

  // ── the four measured calls, at 2026-12-08T03:52Z (Tuesday 05:52 Jerusalem) ──
  {
    const cal = toolsAt(MEASURED);
    // « mardi à dix heures » → today.
    sent = [];
    reply = SLOTS('2026-12-08');
    const a = await run(cal.check_availability, { day_said: 'tue', next_said: false, time: '10:00' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.body, '{"date":"2026-12-08","location":null,"duration":30}', `${label} mardi`);
    assert.equal(a, `Le mardi 8 décembre 2026 (2026-12-08), créneaux libres : 10:00, 11:00${CONFIRM}`);
    sent = [];
    reply = { success: true, summary: 'RDV le 2026-12-08 à 10:00.' };
    assert.equal(
      await run(cal.book_appointment, { day_said: 'tue', next_said: false, name: 'Mock Client', time: '10:00' }),
      'RDV le mardi 8 décembre 2026 (2026-12-08) à 10:00.',
    );
    assert.equal(bodyOf().date, '2026-12-08', `${label} mardi: book`);
    // « demain à onze heures » → the 9th.
    sent = [];
    reply = SLOTS('2026-12-09');
    await run(cal.check_availability, { day_said: 'tomorrow', next_said: false, time: '11:00' });
    assert.equal(bodyOf().date, '2026-12-09', `${label} demain`);
    // « jeudi prochain à quatorze heures » on a Tuesday: the coming Thursday
    // (the 10th) is still in the current week (Sunday- and Monday-first), so
    // #83's rule gives two readings, the 10th or the 17th: both named, no web call.
    sent = [];
    const c = await run(cal.check_availability, { day_said: 'thu', next_said: true, time: '14:00' });
    assert.equal(sent.length, 0, `${label} jeudi prochain: no web call`);
    assert.equal(c, DAY_REPLIES.ambiguous('jeudi 10 décembre 2026 (2026-12-10)', 'jeudi 17 décembre 2026 (2026-12-17)'));
    sent = [];
    assert.equal(
      await run(cal.book_appointment, { day_said: 'thu', next_said: true, name: 'Mock Client', time: '14:00' }),
      DAY_REPLIES.ambiguous('jeudi 10 décembre 2026 (2026-12-10)', 'jeudi 17 décembre 2026 (2026-12-17)'),
    );
    assert.equal(sent.length, 0);
    // EN "Wednesday at ten" → the 9th, never the 8th.
    const en = toolsAt(MEASURED, { language: 'en' });
    sent = [];
    reply = SLOTS('2026-12-09');
    const d = await run(en.check_availability, { day_said: 'wed', next_said: false, time: '10:00' });
    assert.equal(bodyOf().date, '2026-12-09', `${label} Wednesday`);
    assert.notEqual(bodyOf().date, '2026-12-08');
    assert.ok(d.startsWith('Le Wednesday, December 9, 2026 (2026-12-09), créneaux libres'), d);
    // The model's own date (the 8th, a Tuesday) with wed → mismatch, no web call.
    sent = [];
    assert.equal(
      await run(en.check_availability, { day_said: 'wed', next_said: false, date: '2026-12-08', time: '10:00' }),
      DAY_REPLIES.mismatch('Wednesday, December 9, 2026 (2026-12-09)', 'Tuesday, December 8, 2026 (2026-12-08)'),
    );
    assert.equal(sent.length, 0, `${label} Wednesday + the 8th: no web call`);
  }

  // ── a date with another day_said: only a cross-check of the day the tool resolves ──
  {
    const cal = toolsAt(MEASURED);
    for (const t of BOOKING_TOOLS) {
      const time = { [t.timeKey]: '10:00' };
      sent = [];
      reply = OK;
      await run(cal[t.name], { ...t.base, ...time, day_said: 'tomorrow', next_said: false, [t.dateKey]: '2026-12-09' });
      assert.equal(bodyOf()[t.sentKey], '2026-12-09', `${label} ${t.name}: tomorrow + the 9th agree`);
      // A weekday + the date the tool resolves (not ambiguous): the same request
      // as the weekday alone (what #84 sends for that call).
      sent = [];
      await run(cal[t.name], { ...t.base, ...time, day_said: 'wed', next_said: false });
      const alone = sent.map((x) => x.body);
      sent = [];
      await run(cal[t.name], { ...t.base, ...time, day_said: 'wed', next_said: false, [t.dateKey]: '2026-12-09' });
      assert.deepEqual(sent.map((x) => x.body), alone, `${label} ${t.name}: wed + the 9th = wed alone`);
      assert.equal(bodyOf()[t.sentKey], '2026-12-09');
      // A weekday + a later date on that weekday: the date no longer picks the
      // week (it did on #84); the tool resolves the 9th → mismatch, no web call.
      sent = [];
      assert.equal(
        await run(cal[t.name], { ...t.base, ...time, day_said: 'wed', next_said: false, [t.dateKey]: '2026-12-16' }),
        DAY_REPLIES.mismatch('mercredi 9 décembre 2026 (2026-12-09)', 'mercredi 16 décembre 2026 (2026-12-16)'),
      );
      assert.equal(sent.length, 0, `${label} ${t.name}: wed + the 16th → mismatch, no web call`);
      // "prochain" with two readings: ambiguous, both named, whichever of them the model's date is.
      for (const d of ['2026-12-10', '2026-12-17', '2026-12-24']) {
        sent = [];
        assert.equal(
          await run(cal[t.name], { ...t.base, ...time, day_said: 'thu', next_said: true, weekday_said: 'thu', [t.dateKey]: d }),
          DAY_REPLIES.ambiguous('jeudi 10 décembre 2026 (2026-12-10)', 'jeudi 17 décembre 2026 (2026-12-17)'),
          `${label} ${t.name}: thu next + ${d} → ambiguous`,
        );
        assert.equal(sent.length, 0, `${label} ${t.name}: thu next + ${d}: no web call`);
      }
      // A malformed date with a day: never sent.
      sent = [];
      assert.ok((await run(cal[t.name], { ...t.base, ...time, day_said: 'wed', next_said: false, [t.dateKey]: '2026-02-30' })).startsWith('Le jour dit'));
      assert.equal(sent.length, 0);
      sent = [];
      assert.equal(
        await run(cal[t.name], { ...t.base, ...time, day_said: 'tomorrow', next_said: false, [t.dateKey]: '2026-12-10' }),
        DAY_REPLIES.mismatch('mercredi 9 décembre 2026 (2026-12-09)', 'jeudi 10 décembre 2026 (2026-12-10)'),
      );
      assert.equal(sent.length, 0, `${label} ${t.name}: mismatch, no web call`);
    }
  }

  // ── the three calls measured live after #84, EXACTLY their args (Tuesday 2026-12-08, 06:28 Jerusalem) ──
  {
    const LIVE = new Date('2026-12-08T04:28:00Z');
    const cal = toolsAt(LIVE);
    // Call 3: « jeudi prochain à quatorze heures » arrived with the 17th, which
    // agreed with thu, so #84 sent it and the ambiguity was bypassed.
    sent = [];
    reply = SLOTS('2026-12-17');
    const call3 = await run(cal.check_availability, { date: '2026-12-17', day_said: 'thu', next_said: true, weekday_said: 'thu', time: '14:00' });
    assert.equal(call3, DAY_REPLIES.ambiguous('jeudi 10 décembre 2026 (2026-12-10)', 'jeudi 17 décembre 2026 (2026-12-17)'), `${label} call 3`);
    assert.ok(call3.includes('2026-12-10') && call3.includes('2026-12-17'));
    assert.equal(sent.length, 0, `${label} call 3: no web call`);
    // Call 1: « mardi à dix heures » with the 8th → the 8th, one web call.
    sent = [];
    reply = SLOTS('2026-12-08');
    await run(cal.check_availability, { date: '2026-12-08', day_said: 'tue', next_said: false, time: '10:00' });
    assert.equal(sent.length, 1, `${label} call 1: one web call`);
    assert.equal(sent[0]!.body, '{"date":"2026-12-08","location":null,"duration":30}', `${label} call 1`);
    // Call 2: « demain » with the 9th → the 9th.
    sent = [];
    reply = SLOTS('2026-12-09');
    await run(cal.check_availability, { date: '2026-12-09', day_said: 'tomorrow', next_said: false, time: '11:00' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.body, '{"date":"2026-12-09","location":null,"duration":30}', `${label} call 2`);
  }

  // ── explicit_date: past → "past"; weekday_said checked against the date ──
  {
    const cal = toolsAt(MEASURED);
    for (const t of BOOKING_TOOLS) {
      const base = { ...t.base, [t.timeKey]: '10:00', day_said: 'explicit_date', next_said: false };
      sent = [];
      reply = OK;
      // "le 10 décembre, un jeudi" → agree → the date as given.
      await run(cal[t.name], { ...base, [t.dateKey]: '2026-12-10', weekday_said: 'thu' });
      assert.equal(bodyOf()[t.sentKey], '2026-12-10', `${label} ${t.name}: explicit + weekday agree`);
      // "le mercredi 10 décembre" → mismatch, both named.
      sent = [];
      assert.equal(
        await run(cal[t.name], { ...base, [t.dateKey]: '2026-12-10', weekday_said: 'wed' }),
        DAY_REPLIES.mismatch('mercredi 9 décembre 2026 (2026-12-09)', 'jeudi 10 décembre 2026 (2026-12-10)'),
      );
      assert.equal(sent.length, 0, `${label} ${t.name}: explicit mismatch, no web call`);
      // A past date.
      sent = [];
      assert.equal(await run(cal[t.name], { ...base, [t.dateKey]: '2026-12-07' }), DAY_REPLIES.past('lundi 7 décembre 2026 (2026-12-07)'));
      assert.equal(sent.length, 0, `${label} ${t.name}: past, no web call`);
      // explicit_date without a date.
      sent = [];
      assert.equal(await run(cal[t.name], base), DAY_REPLIES.explicitWithoutDate);
      assert.equal(await run(cal[t.name], { ...base, [t.dateKey]: '  ' }), DAY_REPLIES.explicitWithoutDate);
      assert.equal(sent.length, 0);
      // weekday_said is only read with explicit_date: with a weekday day_said it changes nothing.
      sent = [];
      await run(cal[t.name], { ...t.base, [t.timeKey]: '10:00', day_said: 'wed', next_said: false, weekday_said: 'fri' });
      assert.equal(bodyOf()[t.sentKey], '2026-12-09', `${label} ${t.name}: weekday_said ignored`);
    }
    // list_available_dates: explicit / none / a day.
    sent = [];
    reply = { dates: [] };
    await run(cal.list_available_dates, { day_said: 'none', next_said: false });
    assert.equal(sent[0]!.body, '{"location":null,"count":3}', `${label} list none: from today, as on main`);
    sent = [];
    await run(cal.list_available_dates, { day_said: 'none', next_said: false, after: '2026-12-15' });
    assert.equal(bodyOf().after, '2026-12-15', `${label} list none + after`);
    sent = [];
    await run(cal.list_available_dates, { day_said: 'fri', next_said: false });
    assert.equal(bodyOf().after, '2026-12-11', `${label} list fri`);
    sent = [];
    assert.equal(
      await run(cal.list_available_dates, { day_said: 'thu', next_said: true }),
      DAY_REPLIES.ambiguous('jeudi 10 décembre 2026 (2026-12-10)', 'jeudi 17 décembre 2026 (2026-12-17)'),
    );
    assert.equal(await run(cal.list_available_dates, { day_said: 'none', next_said: false, after: '2026-12-01' }), DAY_REPLIES.past('mardi 1er décembre 2026 (2026-12-01)'));
    assert.equal(await run(cal.list_available_dates, { day_said: 'explicit_date', next_said: false }), DAY_REPLIES.explicitWithoutDate);
    assert.equal(sent.length, 0);
  }

  // ── refused locally: the one short sentence, NO web call ──
  {
    const cal = toolsAt(MEASURED);
    const RESEND: [string, Record<string, unknown>][] = [];
    for (const t of BOOKING_TOOLS) {
      const base = { ...t.base, [t.timeKey]: '10:00' };
      RESEND.push(
        [t.name, base], // day_said missing
        [t.name, { ...base, [t.dateKey]: '2026-12-09' }], // date without day_said (the old date-only call)
        [t.name, { ...base, [t.dateKey]: '2026-12-09', next_said: false }],
        [t.name, { ...base, day_said: null, next_said: false }],
        [t.name, { ...base, day_said: 'next_tuesday', next_said: false }], // unknown value
        [t.name, { ...base, day_said: 'mardi', next_said: false }],
        [t.name, { ...base, day_said: 'TUE', next_said: false }],
        [t.name, { ...base, day_said: 'none', next_said: false }], // list_available_dates only
        [t.name, { ...base, day_said: 3, next_said: false }],
        [t.name, { ...base, day_said: 'tue' }], // a weekday without next_said
        [t.name, { ...base, day_said: 'tue', next_said: 'true' }],
        [t.name, { ...base, day_said: 'tue', next_said: null }],
        [t.name, { ...base, day: 'tue', next_week: false }], // #83's former parameters
      );
    }
    for (const [name, args] of RESEND) {
      sent = [];
      reply = OK;
      assert.equal(await run(cal[name], args), DAY_REPLIES.resend, `${label} ${name} ${JSON.stringify(args)}`);
      assert.equal(sent.length, 0, `${label} ${name} ${JSON.stringify(args)}: no web call`);
    }
    for (const args of [{}, { after: '2026-12-09' }, { day_said: 'someday', next_said: false }, { day_said: 'mon' }]) {
      sent = [];
      assert.equal(await run(cal.list_available_dates, args), DAY_REPLIES.resendList, `${label} list ${JSON.stringify(args)}`);
      assert.equal(sent.length, 0);
    }
  }

  // ── a refusal, then a valid resend: served exactly like a first call ──
  {
    const valid = { day_said: 'wed', next_said: false, name: 'Mock Client', time: '10:00' };
    const serve = async (cal: unknown, args: unknown) => {
      sent = [];
      reply = { success: true, summary: 'RDV le 2026-12-09 à 10:00.' };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const out = await run((cal as any).book_appointment, args);
      return { out, sent: [...sent] };
    };
    const fresh = await serve(toolsAt(MEASURED), valid);
    assert.equal(fresh.sent.length, 1);
    assert.equal(fresh.out, 'RDV le mercredi 9 décembre 2026 (2026-12-09) à 10:00.');
    // Same tools instance: refusal (old date-only shape), then the resend.
    const cal = toolsAt(MEASURED);
    const refused = await serve(cal, { name: 'Mock Client', date: '2026-12-10', time: '10:00' });
    assert.deepEqual(refused, { out: DAY_REPLIES.resend, sent: [] });
    assert.deepEqual(await serve(cal, valid), fresh, `${label} resend = a first call`);
    // Several refusals of every kind, then the resend: still the same.
    for (const bad of [{}, { day_said: 'thu', next_said: true, name: 'Mock Client', time: '14:00' }, { day_said: 'explicit_date', name: 'Mock Client', time: '10:00' }]) {
      await serve(cal, bad);
    }
    assert.deepEqual(await serve(cal, valid), fresh, `${label} after several refusals`);
    // And a valid call does not change what a later invalid one gets.
    assert.deepEqual(await serve(cal, { name: 'Mock Client', time: '10:00' }), { out: DAY_REPLIES.resend, sent: [] });
  }

  // ── fail-open: a resolver throw ──
  {
    const throwing = () => {
      throw new Error('resolver down');
    };
    const cal = toolsAt(MEASURED, { resolveDay: throwing });
    sent = [];
    reply = SLOTS('2026-12-09');
    await run(cal.check_availability, { day_said: 'explicit_date', next_said: false, date: '2026-12-09', weekday_said: 'wed' });
    assert.equal(sent[0]!.body, '{"date":"2026-12-09","location":null,"duration":30}', `${label} throw + explicit date → the date as is`);
    sent = [];
    reply = { dates: [] };
    await run(cal.list_available_dates, { day_said: 'none', next_said: false, after: '2026-12-09' });
    assert.equal(bodyOf().after, '2026-12-09', `${label} throw + none + after → after as is`);
    sent = [];
    assert.equal(await run(cal.check_availability, { day_said: 'wed', next_said: false }), DAY_REPLIES.unreadable);
    assert.equal(await run(cal.book_appointment, { day_said: 'tomorrow', next_said: false, name: 'Mock Client', time: '10:00', date: '2026-12-09' }), DAY_REPLIES.unreadable);
    assert.equal(sent.length, 0, `${label} throw on a day: no web call`);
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
    await run(badClock.check_availability, { day_said: 'explicit_date', next_said: false, date: '2026-12-09' });
    assert.equal(bodyOf().date, '2026-12-09', `${label} throwing clock + explicit date`);
    assert.equal(await run(badClock.check_availability, { day_said: 'today', next_said: false }), DAY_REPLIES.unreadable);
  }

  // ── explicit-date calls: main's requests byte for byte (url + headers + body) ──
  {
    const fx = JSON.parse(readFileSync(new URL('./fixtures/day-resolver-main-requests.json', import.meta.url), 'utf8')) as {
      cases: { id: string; tool: string; places: unknown; args: Record<string, unknown>; main: Sent[] }[];
    };
    assert.ok(fx.cases.length >= 150);
    const CAPTURED = new Date('2026-12-08T02:48:00Z'); // the fixture's clock
    let same = 0;
    let blanks = 0;
    for (const c of fx.cases) {
      const cal = toolsAt(CAPTURED, { places: c.places });
      const dateKey = ['date', 'new_date', 'after'].find((k) => typeof c.args[k] === 'string');
      const blank = dateKey !== undefined && !(c.args[dateKey] as string).trim();
      const args = { day_said: dateKey ? 'explicit_date' : 'none', next_said: false, ...c.args };
      sent = [];
      reply = { success: true, summary: 'ok', dates: [], available_slots: [], events: [] };
      const out = await run(cal[c.tool], args);
      if (blank) {
        // A blank date no longer reaches the web: explicit_date needs one.
        assert.equal(out, DAY_REPLIES.explicitWithoutDate, `${label} case ${c.id}`);
        assert.equal(sent.length, 0);
        blanks++;
        continue;
      }
      assert.deepEqual(sent, c.main, `${label} case ${c.id} ${c.tool} ${JSON.stringify(args)}`);
      same++;
    }
    assert.ok(same === 153 && blanks === 21, `${label} ${same} identical, ${blanks} blank`);
  }
}
if (ORIGINAL_TZ === undefined) delete process.env['TZ'];
else process.env['TZ'] = ORIGINAL_TZ;

// ── the per-call [tool] line carries day_said / next_said ──
{
  const cal = toolsAt(MEASURED);
  sent = [];
  reply = SLOTS('2026-12-09');
  await run(cal.check_availability, { day_said: 'wed', next_said: false, time: '10:00', duration: 30 });
  assert.deepEqual(
    logged.filter((l) => l.startsWith('[tool] ')),
    ['[tool] check_availability args={"duration":30,"day_said":"wed","next_said":false,"time":"10:00"}'],
  );
  // A refused call is logged too (the line shows what the model sent).
  await run(cal.book_appointment, { name: 'Mock Client', phone: '+15550000001', date: '2026-12-09', time: '10:00' });
  assert.deepEqual(logged.filter((l) => l.startsWith('[tool] ')), ['[tool] book_appointment args={"date":"2026-12-09","time":"10:00"}']);
  await run(cal.reschedule_appointment, { day_said: 'explicit_date', next_said: false, weekday_said: 'thu', event_id: 'evt_mock', new_date: '2026-12-10', new_time: '10:00' });
  assert.deepEqual(logged.filter((l) => l.startsWith('[tool] ')), [
    '[tool] reschedule_appointment args={"event_id":"evt_mock","new_date":"2026-12-10","new_time":"10:00","day_said":"explicit_date","next_said":false,"weekday_said":"thu"}',
  ]);
  await run(cal.list_available_dates, { day_said: 'none', next_said: false });
  assert.deepEqual(logged.filter((l) => l.startsWith('[tool] ')), ['[tool] list_available_dates args={"day_said":"none","next_said":false}']);
}

// ── the refusal sentences: short, one sentence ──
for (const s of [DAY_REPLIES.resend, DAY_REPLIES.resendList, DAY_REPLIES.explicitWithoutDate, DAY_REPLIES.unreadable]) {
  assert.ok(s.length <= 130, `short: ${s.length} ${s}`);
  assert.ok(!s.includes('\n'));
  assert.equal(s.match(/[.!?](\s|$)/g)?.length, 1, `one sentence: ${s}`);
}
assert.equal(
  DAY_REPLIES.resend,
  "Renvoie l'appel avec day_said (ce que la personne a dit : today, tomorrow, mon…sun ou explicit_date) et next_said.",
);

// ── through the framework's parse: a call without day_said reaches execute ──
{
  // The agent framework parses the model's arguments with the tool's zod
  // schema before execute; a failed parse would answer the model with the
  // long zod error. day_said / next_said accept anything at parse time.
  const cal = toolsAt(MEASURED);
  for (const name of ['check_availability', 'book_appointment', 'reschedule_appointment', 'list_available_dates']) {
    const shape = cal[name].parameters;
    const base = name === 'book_appointment' ? { name: 'Mock Client', time: '10:00' } : name === 'reschedule_appointment' ? { event_id: 'evt_mock', new_time: '10:00' } : {};
    for (const extra of [{}, { day_said: 'next_tuesday' }, { day_said: null, next_said: 'yes' }, { date: '2026-12-09' }]) {
      const parsed = await shape.safeParseAsync({ ...base, ...extra });
      assert.ok(parsed.success, `${name} ${JSON.stringify(extra)}: parses`);
      sent = [];
      const out = await run(cal[name], parsed.data);
      assert.equal(out, name === 'list_available_dates' ? DAY_REPLIES.resendList : DAY_REPLIES.resend, `${name} ${JSON.stringify(extra)}`);
      assert.equal(sent.length, 0);
    }
    // A valid call parses to exactly what the model sent.
    const ok = await shape.safeParseAsync({ ...base, day_said: 'tue', next_said: true });
    assert.ok(ok.success);
    assert.equal(ok.data.day_said, 'tue');
    assert.equal(ok.data.next_said, true);
  }
}

// ── the JSON schemas the model receives ──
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
  const DAY_SAID_DESCRIPTION = 'Le jour que la personne a dit, tel quel (explicit_date = elle a dit une date précise).';
  const NEXT_SAID = {
    type: 'boolean',
    description: 'true si la personne a dit « prochain » / "next" avec un jour de la semaine, sinon false.',
  };
  const WEEKDAY_SAID = { anyOf: [{ type: 'string', enum: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] }, { type: 'null' }] };
  // main (before #83): the date key per tool, and the keys added after it.
  const CHANGES: Record<string, { date: string | null; values: readonly string[]; extra: string[] }> = {
    check_availability: { date: 'date', values: DAY_SAID_VALUES, extra: ['weekday_said', 'time'] },
    book_appointment: { date: 'date', values: DAY_SAID_VALUES, extra: ['weekday_said'] },
    reschedule_appointment: { date: 'new_date', values: DAY_SAID_VALUES, extra: ['weekday_said'] },
    list_available_dates: { date: null, values: LIST_DAY_SAID_VALUES, extra: ['weekday_said'] },
  };
  assert.deepEqual([...DAY_SAID_VALUES], ['today', 'tomorrow', 'day_after_tomorrow', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun', 'explicit_date']);
  assert.deepEqual([...LIST_DAY_SAID_VALUES], [...DAY_SAID_VALUES, 'none', 'this_week', 'next_week']);
  let seen = 0;
  for (const [k, places] of Object.entries(SETS)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tools: any = makeCalendarTools({ dialedPhone: '+15550000000', tenantUserId: '', places, timeZone: 'Europe/Paris' });
    for (const name of Object.keys(tools)) {
      const main = fx.tools[`${k}/${name}`]!;
      const now = JSON.parse(JSON.stringify(llm.toJsonSchema(tools[name].parameters))) as typeof main.parameters;
      const change = CHANGES[name];
      if (!change) {
        assert.deepEqual({ description: tools[name].description, parameters: now }, main, `${k}/${name}: unchanged`);
        continue;
      }
      seen++;
      // day_said, next_said first (the model fills them first), then main's keys, then the optional extras.
      assert.deepEqual(Object.keys(now.properties), ['day_said', 'next_said', ...Object.keys(main.parameters.properties), ...change.extra], `${k}/${name}: keys`);
      // REQUIRED and non-nullable: no "null" anywhere in their schema.
      assert.deepEqual(now.properties['day_said'], { type: 'string', enum: [...change.values], description: DAY_SAID_DESCRIPTION }, `${k}/${name}: day_said`);
      assert.deepEqual(now.properties['next_said'], NEXT_SAID, `${k}/${name}: next_said`);
      assert.ok(now.required.includes('day_said') && now.required.includes('next_said'), `${k}/${name}: required`);
      assert.deepEqual(now.properties['weekday_said'], WEEKDAY_SAID);
      if (change.extra.includes('time')) assert.deepEqual(now.properties['time'], { type: ['string', 'null'] });
      assert.ok(!('day' in now.properties) && !('next_week' in now.properties), `${k}/${name}: #83's day / next_week removed`);
      for (const p of Object.keys(main.parameters.properties)) {
        if (p === change.date) assert.deepEqual(now.properties[p], { type: ['string', 'null'] }, `${k}/${name}: ${p} nullable`);
        else assert.deepEqual(now.properties[p], main.parameters.properties[p], `${k}/${name}: ${p} unchanged`);
      }
      assert.deepEqual(now.required, Object.keys(now.properties), `${k}/${name}: required = every key (openAi target)`);
      // The description's FIRST sentence.
      const d = tools[name].description as string;
      assert.ok(d.startsWith(DAY_SAID_FIRST), `${k}/${name}: first sentence`);
      // "next_week" (quoted) is list_available_dates' day_said VALUE (tests/week-range.test.ts), not #83's parameter.
      assert.ok(!d.includes('`day`') && !d.replaceAll('"next_week"', '').includes('next_week'), `${k}/${name}: no #83 wording`);
      if (name === 'list_available_dates') assert.ok(d.includes(LIST_DAY_HINT));
      else if (name === 'reschedule_appointment') assert.ok(d.includes(DAY_HINT.replace('`date`', '`new_date`')));
      else assert.ok(d.includes(DAY_HINT));
    }
  }
  assert.equal(seen, 12);
  assert.equal(DAY_SAID_FIRST, 'Indique TOUJOURS dans day_said ce que la personne a dit (le jour), sans calculer de date. ');
  // Snapshot: check_availability's full schema, no place.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tools: any = makeCalendarTools({ dialedPhone: '+15550000000', tenantUserId: '' });
  assert.deepEqual(JSON.parse(JSON.stringify(llm.toJsonSchema(tools.check_availability.parameters))), {
    type: 'object',
    properties: {
      day_said: { type: 'string', enum: [...DAY_SAID_VALUES], description: DAY_SAID_DESCRIPTION },
      next_said: NEXT_SAID,
      date: { type: ['string', 'null'] },
      place: { type: ['string', 'null'] },
      duration: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
      weekday_said: WEEKDAY_SAID,
      time: { type: ['string', 'null'] },
    },
    required: ['day_said', 'next_said', 'date', 'place', 'duration', 'weekday_said', 'time'],
    additionalProperties: false,
    $schema: 'https://json-schema.org/draft/2019-09/schema#',
  });
}

console.log('day-said: all assertions passed');
