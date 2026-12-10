// list_available_dates with a WEEK: day_said "this_week" / "next_week" is
// resolved by the tool from the account's zone (src/week-start.ts), never by
// the model, and the answer is EVERY open date of that week.
//
// Covered, with a fake fetch, at fixed instants, under TZ=UTC and
// TZ=Asia/Jerusalem process zones, for accounts in Asia/Jerusalem (week =
// Sunday..Saturday) and Europe/Paris (week = Monday..Sunday):
//  - each weekday Sunday..Saturday: the range sent (after = range start,
//    count = LIST_DATES_MAX) and read back; next_week said on a Thursday /
//    Friday = the coming week; this_week on the week's last day = today only;
//  - 23:30 vs 00:30 local around midnight: the ACCOUNT's zone decides;
//  - only the range's first day open → it is kept; this_week with only today
//    open → today is kept (after = today is sent explicitly: without `after`
//    the web starts tomorrow);
//  - a web answer with 10 dates, some beyond the range end → only in-range kept;
//  - an empty range → the explicit empty sentence; a NOT_KNOWN keeps the
//    existing behaviour;
//  - the range sentence verbatim in fr / en / he;
//  - the model's count / after ignored for the two week values;
//  - the old values unchanged ("mon" + next_said, explicit `after`).
// What can't be unit-tested: that the model picks this_week / next_week for
// the sentence (MODEL behaviour; before, the same sentence produced
// different starts and counts on different calls).
// Run with:  npx tsx tests/week-range.test.ts
import assert from 'node:assert/strict';

// Mock web env only — no real host, no real secret.
process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'mock';

const { makeCalendarTools, DAY_REPLIES, LIST_DAY_HINT, LIST_DATES_MAX, AVAILABILITY_NOT_OPENING } = await import(
  '../tools/calendar.js'
);
const { TOOL_SENTENCES, FAITHFUL_TRANSLATION } = await import('../src/tool-outcome.js');
const { DAYS_AHEAD_WORDS, hebrewIn } = await import('../src/per-call-context.js');
const EMPTY_FR = 'Aucun jour disponible cette semaine-là.';
const RULE = ` ${AVAILABILITY_NOT_OPENING}`;
const { weekStartOf, weekRange, WEEK_START_BY_ZONE, DEFAULT_WEEK_START } = await import('../src/week-start.js');
const { LIST_DAY_SAID_VALUES } = await import('../src/resolve-day.js');

type Sent = { url: string; body: string };
let sent: Sent[] = [];
let reply: unknown = {};
let status = 200;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  sent.push({ url, body: String(init?.body ?? '') });
  return new Response(JSON.stringify(reply), { status });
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
const PARIS = 'Europe/Paris';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const toolsAt = (now: Date, timeZone: string, language = 'fr', getLanguage?: () => string): any =>
  makeCalendarTools({
    dialedPhone: '+15550000000',
    tenantUserId: '',
    features: { calendar: true, crm: false },
    language,
    ...(getLanguage ? { getLanguage } : {}),
    timeZone,
    now: () => now,
  });
const isoPlus = (iso: string, n: number) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const days = (from: string, n: number) => Array.from({ length: n }, (_, i) => ({ date: isoPlus(from, i), weekday: 'x' }));
const bodyOf = (i = 0) => JSON.parse(sent[i]!.body) as Record<string, unknown>;
const listed = (out: string) => [...out.matchAll(/\((\d{4}-\d{2}-\d{2})\)/g)].map((m) => m[1]);

// ── the week table: one place, Jerusalem → Sunday, anything else → Monday ──
assert.deepEqual(WEEK_START_BY_ZONE, { 'Asia/Jerusalem': 'sun', 'Asia/Tel_Aviv': 'sun' });
assert.equal(weekStartOf('Asia/Tel_Aviv'), 'sun', 'the IANA alias of Asia/Jerusalem starts on Sunday too');
assert.equal(DEFAULT_WEEK_START, 'mon');
assert.equal(weekStartOf(JLM), 'sun');
assert.equal(weekStartOf(PARIS), 'mon');
assert.equal(weekStartOf('America/New_York'), 'mon');
assert.equal(weekStartOf(undefined), 'sun', 'absent zone → Asia/Jerusalem, as today');
assert.equal(weekStartOf('Not/AZone'), 'sun', 'invalid zone → Asia/Jerusalem, as today');
assert.deepEqual([...LIST_DAY_SAID_VALUES].slice(-2), ['this_week', 'next_week']);
assert.equal(LIST_DATES_MAX, 10);

const WEEKDAY_FR = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const dayFr = (iso: string) => `${WEEKDAY_FR[new Date(`${iso}T12:00:00Z`).getUTCDay()]} ${Number(iso.slice(8))}`;

const ORIGINAL_TZ = process.env['TZ'];
for (const processZone of ['UTC', 'Asia/Jerusalem']) {
  process.env['TZ'] = processZone;
  const label = `TZ=${processZone}`;

  // ── every weekday, both accounts, both values ──
  // Sun 6 … Sat 12 December 2026 at 10:00 local (08:00Z Jerusalem, 09:00Z Paris).
  for (let d = 6; d <= 12; d++) {
    const today = `2026-12-${String(d).padStart(2, '0')}`;
    const EXPECT: Record<string, Record<string, [string, string]>> = {
      // Jerusalem: Sunday 6 .. Saturday 12, then 13 .. 19.
      [JLM]: { this_week: [today, '2026-12-12'], next_week: ['2026-12-13', '2026-12-19'] },
      // Paris: Sunday 6 is the LAST day of Monday 30 Nov .. Sunday 6.
      [PARIS]:
        d === 6
          ? { this_week: [today, today], next_week: ['2026-12-07', '2026-12-13'] }
          : { this_week: [today, '2026-12-13'], next_week: ['2026-12-14', '2026-12-20'] },
    };
    for (const zone of [JLM, PARIS]) {
      const now = new Date(Date.UTC(2026, 11, d, zone === JLM ? 8 : 9, 0));
      const cal = toolsAt(now, zone);
      for (const said of ['this_week', 'next_week'] as const) {
        const [start, end] = EXPECT[zone]![said]!;
        const tag = `${label} ${zone} ${today} ${said}`;
        assert.deepEqual(weekRange(said, now, zone), { start, end }, tag);
        sent = [];
        status = 200;
        reply = { location: null, dates: days(start, 10) };
        const out = await run(cal.list_available_dates, { day_said: said, next_said: false });
        assert.equal(sent.length, 1, tag);
        assert.ok(sent[0]!.url.endsWith('/api/calendar/list-dates'), tag);
        assert.deepEqual(bodyOf(), { location: null, count: 10, after: start }, `${tag}: body`);
        // Every in-range date, nothing past the end.
        const want = days(start, 10).map((x) => x.date).filter((x) => x <= end);
        assert.deepEqual(listed(out), want, `${tag}: in-range dates`);
        const head = start === end ? `Le ${dayFr(start)} décembre : ` : `Semaine du ${dayFr(start)} au ${dayFr(end)} décembre : `;
        assert.ok(out.startsWith(head), `${tag}: ${out}`);
      }
    }
  }
  // Named edges of the matrix above.
  {
    const thu = new Date('2026-12-10T08:00:00Z');
    const fri = new Date('2026-12-11T08:00:00Z');
    assert.deepEqual(weekRange('next_week', thu, JLM), { start: '2026-12-13', end: '2026-12-19' }, 'Thursday → coming Sunday');
    assert.deepEqual(weekRange('next_week', fri, JLM), { start: '2026-12-13', end: '2026-12-19' }, 'Friday → coming Sunday');
    assert.deepEqual(weekRange('next_week', thu, PARIS), { start: '2026-12-14', end: '2026-12-20' }, 'Thursday → coming Monday');
    assert.deepEqual(weekRange('next_week', fri, PARIS), { start: '2026-12-14', end: '2026-12-20' }, 'Friday → coming Monday');
    assert.deepEqual(weekRange('this_week', new Date('2026-12-12T08:00:00Z'), JLM), { start: '2026-12-12', end: '2026-12-12' }, 'Saturday, Jerusalem: today only');
    assert.deepEqual(weekRange('this_week', new Date('2026-12-13T09:00:00Z'), PARIS), { start: '2026-12-13', end: '2026-12-13' }, 'Sunday, Paris: today only');
  }

  // ── around local midnight: the ACCOUNT's zone decides ──
  {
    const CASES: [string, string, string, [string, string], [string, string]][] = [
      // Jerusalem (UTC+2): Saturday 12, 23:30 local / Sunday 13, 00:30 local (still Saturday in UTC).
      [JLM, '2026-12-12T21:30:00Z', 'Sat 23:30', ['2026-12-12', '2026-12-12'], ['2026-12-13', '2026-12-19']],
      [JLM, '2026-12-12T22:30:00Z', 'Sun 00:30', ['2026-12-13', '2026-12-19'], ['2026-12-20', '2026-12-26']],
      // Paris (UTC+1): Sunday 13, 23:30 local / Monday 14, 00:30 local (still Sunday in UTC).
      [PARIS, '2026-12-13T22:30:00Z', 'Sun 23:30', ['2026-12-13', '2026-12-13'], ['2026-12-14', '2026-12-20']],
      [PARIS, '2026-12-13T23:30:00Z', 'Mon 00:30', ['2026-12-14', '2026-12-20'], ['2026-12-21', '2026-12-27']],
    ];
    for (const [zone, instant, name, thisWeek, nextWeek] of CASES) {
      const now = new Date(instant);
      const cal = toolsAt(now, zone);
      for (const [said, [start, end]] of [['this_week', thisWeek], ['next_week', nextWeek]] as const) {
        sent = [];
        reply = { location: null, dates: days(start, 10) };
        await run(cal.list_available_dates, { day_said: said, next_said: false });
        assert.equal(bodyOf().after, start, `${label} ${zone} ${name} ${said}: start`);
        assert.deepEqual(weekRange(said, now, zone), { start, end }, `${label} ${zone} ${name} ${said}`);
      }
    }
  }
}
if (ORIGINAL_TZ === undefined) delete process.env['TZ'];
else process.env['TZ'] = ORIGINAL_TZ;

const THU = new Date('2026-12-10T08:00:00Z'); // Thursday 10:00 Jerusalem

// ── in-range filtering: a 10-date answer, some beyond the range end ──
{
  const cal = toolsAt(THU, JLM);
  sent = [];
  reply = { location: null, dates: [...days('2026-12-13', 3), ...days('2026-12-17', 7)] };
  const out = await run(cal.list_available_dates, { day_said: 'next_week', next_said: false });
  assert.deepEqual(listed(out), ['2026-12-13', '2026-12-14', '2026-12-15', '2026-12-17', '2026-12-18', '2026-12-19']);
  for (const late of ['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23']) assert.ok(!out.includes(late), late);
}

// ── the range's first day is the ONLY open day → kept (after is inclusive) ──
{
  const cal = toolsAt(THU, JLM);
  sent = [];
  reply = { location: null, dates: [{ date: '2026-12-13', weekday: 'dimanche' }, { date: '2026-12-27', weekday: 'dimanche' }] };
  const out = await run(cal.list_available_dates, { day_said: 'next_week', next_said: false });
  assert.equal(bodyOf().after, '2026-12-13');
  assert.equal(out, `Semaine du dimanche 13 au samedi 19 décembre : dimanche 13 décembre 2026 (2026-12-13).${RULE}`);
}

// ── this_week with only TODAY open → today kept; after = today is sent ──
{
  const cal = toolsAt(THU, JLM);
  sent = [];
  reply = { location: null, dates: [{ date: '2026-12-10', weekday: 'jeudi' }, { date: '2026-12-14', weekday: 'lundi' }] };
  const out = await run(cal.list_available_dates, { day_said: 'this_week', next_said: false });
  assert.deepEqual(bodyOf(), { location: null, count: 10, after: '2026-12-10' });
  assert.equal(out, `Semaine du jeudi 10 au samedi 12 décembre : jeudi 10 décembre 2026 (2026-12-10).${RULE}`);
}

// ── an empty range: said as such (DONE answers only) ──
{
  const cal = toolsAt(THU, JLM);
  for (const dates of [[], days('2026-12-20', 10)]) {
    sent = [];
    reply = { location: null, dates };
    const out = await run(cal.list_available_dates, { day_said: 'next_week', next_said: false });
    assert.equal(out, `Semaine du dimanche 13 au samedi 19 décembre : ${EMPTY_FR}${RULE}`);
  }
  // A NOT_KNOWN (5xx, malformed) keeps the existing behaviour: the same text a "none" list gets.
  for (const [st, body] of [[500, { error: 'boom' }], [200, { location: null }], [200, { dates: 'x' }]] as const) {
    status = st;
    reply = body;
    const week = await run(toolsAt(THU, JLM).list_available_dates, { day_said: 'next_week', next_said: false });
    const none = await run(toolsAt(THU, JLM).list_available_dates, { day_said: 'none', next_said: false });
    assert.equal(week, none, `NOT_KNOWN ${st}`);
    assert.ok(!week.includes(EMPTY_FR) && !week.includes(AVAILABILITY_NOT_OPENING), 'NOT_KNOWN: no empty sentence, no availability rule');
  }
  status = 200;
}

// ── the range head, the empty sentences and the availability rule, verbatim per language ──
{
  assert.equal(
    AVAILABILITY_NOT_OPENING,
    'These are the days WITH AVAILABILITY. Do not say the business is closed on the other days: a day not listed may be open and fully booked. Do not explain this to the caller; simply do not say the business is closed.',
  );
// The instruction tells the model to keep it to itself (a caller heard the internal rule spoken once).
assert.ok(AVAILABILITY_NOT_OPENING.endsWith('Do not explain this to the caller; simply do not say the business is closed.'), 'the silence clause');

  const EMPTY_WEEK = { fr: EMPTY_FR, en: 'No available days that week.', he: 'אין ימים פנויים באותו שבוע.' };
  const EMPTY_DAY = { fr: 'Aucune disponibilité ce jour-là.', en: 'No availability that day.', he: 'אין זמינות באותו יום.' };
  assert.deepEqual(TOOL_SENTENCES.EMPTY_WEEK, EMPTY_WEEK);
  assert.deepEqual(TOOL_SENTENCES.EMPTY_DAY, EMPTY_DAY);
  const two = { location: null, dates: [{ date: '2026-12-13', weekday: 'x' }, { date: '2026-12-15', weekday: 'x' }] };
  const LISTED: Record<string, string> = {
    fr: 'dimanche 13 décembre 2026 (2026-12-13), mardi 15 décembre 2026 (2026-12-15).',
    en: 'Sunday, December 13, 2026 (2026-12-13), Tuesday, December 15, 2026 (2026-12-15).',
    he: 'יום ראשון, 13 בדצמבר 2026 (2026-12-13), יום שלישי, 15 בדצמבר 2026 (2026-12-15).',
  };
  const HEAD: Record<string, string> = {
    fr: 'Semaine du dimanche 13 au samedi 19 décembre : ',
    en: 'Week from Sunday, December 13 to Saturday, December 19: ',
    he: 'שבוע מיום ראשון, 13 בדצמבר, עד יום שבת, 19 בדצמבר: ',
  };
  const SINGLE: Record<string, string> = { fr: 'Le samedi 12 décembre : ', en: 'On Saturday, December 12: ', he: 'ביום שבת, 12 בדצמבר: ' };
  const SAT = new Date('2026-12-12T08:00:00Z');
  for (const lang of ['fr', 'en', 'he'] as const) {
    reply = two;
    assert.equal(
      await run(toolsAt(THU, JLM, lang).list_available_dates, { day_said: 'next_week', next_said: false }),
      `${HEAD[lang]}${LISTED[lang]}${RULE}`,
      `${lang}: range + dates`,
    );
    reply = { location: null, dates: [] };
    assert.equal(
      await run(toolsAt(THU, JLM, lang).list_available_dates, { day_said: 'next_week', next_said: false }),
      `${HEAD[lang]}${EMPTY_WEEK[lang]}${RULE}`,
      `${lang}: empty week`,
    );
    // One day: this_week on the week's last day → the one-day head and EMPTY_DAY.
    assert.equal(
      await run(toolsAt(SAT, JLM, lang).list_available_dates, { day_said: 'this_week', next_said: false }),
      `${SINGLE[lang]}${EMPTY_DAY[lang]}${RULE}`,
      `${lang}: empty day`,
    );
    reply = { location: null, dates: [{ date: '2026-12-12', weekday: 'x' }] };
    assert.ok(
      (await run(toolsAt(SAT, JLM, lang).list_available_dates, { day_said: 'this_week', next_said: false })).startsWith(SINGLE[lang]!),
      `${lang}: one day with a date`,
    );
    // The plain list carries the availability rule too (with dates, and empty).
    reply = two;
    assert.ok((await run(toolsAt(THU, JLM, lang).list_available_dates, { day_said: 'none', next_said: false })).endsWith(RULE), `${lang}: plain list`);
    reply = { location: null, dates: [] };
    assert.ok((await run(toolsAt(THU, JLM, lang).list_available_dates, { day_said: 'none', next_said: false })).endsWith(RULE), `${lang}: plain empty`);
  }

  // The head is DATA (read-back language); only the empty sentences follow the CALLER.
  // A Hebrew caller on a French account: French head + French dates, Hebrew empty sentences.
  reply = two;
  assert.equal(
    await run(toolsAt(THU, JLM, 'fr', () => 'he').list_available_dates, { day_said: 'next_week', next_said: false }),
    `${HEAD['fr']}${LISTED['fr']}${RULE}`,
  );
  reply = { location: null, dates: [] };
  assert.equal(
    await run(toolsAt(THU, JLM, 'fr', () => 'he').list_available_dates, { day_said: 'next_week', next_said: false }),
    `${HEAD['fr']}${EMPTY_WEEK.he}${RULE}`,
  );
  assert.equal(
    await run(toolsAt(SAT, JLM, 'fr', () => 'he').list_available_dates, { day_said: 'this_week', next_said: false }),
    `${SINGLE['fr']}${EMPTY_DAY.he}${RULE}`,
  );
  // The reverse: a French caller on a Hebrew account.
  reply = two;
  assert.equal(
    await run(toolsAt(THU, JLM, 'he', () => 'fr').list_available_dates, { day_said: 'next_week', next_said: false }),
    `${HEAD['he']}${LISTED['he']}${RULE}`,
  );
  reply = { location: null, dates: [] };
  assert.equal(
    await run(toolsAt(THU, JLM, 'he', () => 'fr').list_available_dates, { day_said: 'next_week', next_said: false }),
    `${HEAD['he']}${EMPTY_WEEK.fr}${RULE}`,
  );
  assert.equal(
    await run(toolsAt(SAT, JLM, 'he', () => 'fr').list_available_dates, { day_said: 'this_week', next_said: false }),
    `${SINGLE['he']}${EMPTY_DAY.fr}${RULE}`,
  );
  // Any other caller language → the EN empty sentence + the rule + the faithful line (head: read-back).
  assert.equal(
    await run(toolsAt(THU, JLM, 'en', () => 'ru').list_available_dates, { day_said: 'next_week', next_said: false }),
    `${HEAD['en']}${EMPTY_WEEK.en}${RULE} ${FAITHFUL_TRANSLATION}`,
  );
  // A non-empty answer says nothing verbatim: no faithful line.
  reply = two;
  assert.ok(!(await run(toolsAt(THU, JLM, 'en', () => 'ru').list_available_dates, { day_said: 'next_week', next_said: false })).includes(FAITHFUL_TRANSLATION));
  // NOT_KNOWN follows the caller getter, as before.
  status = 500;
  assert.ok(
    (await run(toolsAt(THU, JLM, 'fr', () => 'en').list_available_dates, { day_said: 'next_week', next_said: false })).includes("I can't check the calendar right now."),
  );
  status = 200;

  // The place words: fr " à ", en " at ", he by the name's first character.
  const withPlace = (location: string) => ({ location, dates: [] });
  reply = withPlace('Mock Place A');
  assert.equal(
    await run(toolsAt(THU, JLM, 'fr').list_available_dates, { day_said: 'next_week', next_said: false }),
    `Semaine du dimanche 13 au samedi 19 décembre à Mock Place A : ${EMPTY_FR}${RULE}`,
  );
  assert.equal(
    await run(toolsAt(THU, JLM, 'en').list_available_dates, { day_said: 'next_week', next_said: false }),
    `Week from Sunday, December 13 to Saturday, December 19 at Mock Place A: No available days that week.${RULE}`,
  );
  for (const [name, said] of [
    ['ירושלים', 'בירושלים'],
    ['סניף נתניה', 'בסניף נתניה'],
    ['Tel Aviv Center', 'ב-Tel Aviv Center'],
    ['24 Herzl', 'ב-24 Herzl'],
  ] as const) {
    assert.equal(hebrewIn(name), said, name);
    reply = withPlace(name);
    assert.equal(
      await run(toolsAt(SAT, JLM, 'he').list_available_dates, { day_said: 'this_week', next_said: false }),
      `ביום שבת, 12 בדצמבר ${said}: ${EMPTY_DAY.he}${RULE}`,
      name,
    );
  }
  assert.equal(hebrewIn('Tel Aviv Center').codePointAt(1), 0x2d, 'ASCII hyphen-minus U+002D');
  assert.ok(!hebrewIn('24 Herzl').includes('\u05be'), 'never the maqaf');

  // Month boundary, French "1er", a year boundary.
  reply = { location: null, dates: [] };
  assert.ok(
    (await run(toolsAt(new Date('2026-11-26T09:00:00Z'), PARIS).list_available_dates, { day_said: 'next_week', next_said: false })).startsWith(
      'Semaine du lundi 30 novembre au dimanche 6 décembre : ',
    ),
  );
  assert.ok(
    (await run(toolsAt(new Date('2026-12-01T08:00:00Z'), JLM).list_available_dates, { day_said: 'this_week', next_said: false })).startsWith(
      'Semaine du mardi 1er au samedi 5 décembre : ',
    ),
  );
  assert.ok(
    (await run(toolsAt(new Date('2026-12-26T08:00:00Z'), JLM).list_available_dates, { day_said: 'next_week', next_said: false })).startsWith(
      'Semaine du dimanche 27 décembre 2026 au samedi 2 janvier 2027 : ',
    ),
  );
  assert.ok(
    (await run(toolsAt(new Date('2026-11-26T09:00:00Z'), PARIS, 'en').list_available_dates, { day_said: 'next_week', next_said: false })).startsWith(
      'Week from Monday, November 30 to Sunday, December 6: ',
    ),
  );
  assert.ok(
    (await run(toolsAt(new Date('2026-12-26T08:00:00Z'), JLM, 'en').list_available_dates, { day_said: 'next_week', next_said: false })).startsWith(
      'Week from Sunday, December 27, 2026 to Saturday, January 2, 2027: ',
    ),
  );
}

// ── ONE formatter: the head's date pieces and the listed dates move together ──
// Swapping the read-back's locale changes BOTH; a head with its own locale /
// Intl options would keep its old form here and fail.
{
  const saved = DAYS_AHEAD_WORDS.en.locale;
  try {
    DAYS_AHEAD_WORDS.en.locale = 'en-GB';
    reply = { location: null, dates: [{ date: '2026-12-13', weekday: 'x' }] };
    assert.equal(
      await run(toolsAt(THU, JLM, 'en').list_available_dates, { day_said: 'next_week', next_said: false }),
      `Week from Sunday 13 December to Saturday 19 December: Sunday, 13 December 2026 (2026-12-13).${RULE}`,
    );
  } finally {
    DAYS_AHEAD_WORDS.en.locale = saved;
  }
}

// ── the model's count / after / weekday_said ignored for the two week values ──
{
  const cal = toolsAt(THU, JLM);
  for (const extra of [{ count: 2 }, { count: 50 }, { count: null }, { after: '2026-12-24' }, { weekday_said: 'mon' }]) {
    for (const [said, start] of [['this_week', '2026-12-10'], ['next_week', '2026-12-13']] as const) {
      sent = [];
      reply = { location: null, dates: days(start, 10) };
      const out = await run(cal.list_available_dates, { day_said: said, next_said: false, ...extra });
      assert.deepEqual(bodyOf(), { location: null, count: LIST_DATES_MAX, after: start }, `${said} ${JSON.stringify(extra)}`);
      assert.equal(listed(out).length, said === 'this_week' ? 3 : 7, `${said} ${JSON.stringify(extra)}`);
    }
  }
}

// ── the old values unchanged ──
{
  const cal = toolsAt(THU, JLM);
  // « à partir de lundi » : day_said "mon" (+ next_said), the model's count, the web's list as is.
  sent = [];
  reply = { location: null, dates: days('2026-12-14', 10) };
  let out = await run(cal.list_available_dates, { day_said: 'mon', next_said: false, count: 10 });
  assert.deepEqual(bodyOf(), { location: null, count: 10, after: '2026-12-14' });
  assert.equal(listed(out).length, 10, 'not bounded to a week');
  assert.ok(out.startsWith('Prochaines dates ouvertes : '));
  sent = [];
  out = await run(cal.list_available_dates, { day_said: 'mon', next_said: false });
  assert.deepEqual(bodyOf(), { location: null, count: 3, after: '2026-12-14' }, 'default count 3');
  // An explicit `after`.
  sent = [];
  reply = { location: null, dates: days('2026-12-24', 4), requested_date: '2026-12-24', requested_date_open: true };
  out = await run(cal.list_available_dates, { day_said: 'explicit_date', next_said: false, after: '2026-12-24', count: 4 });
  assert.deepEqual(bodyOf(), { location: null, count: 4, after: '2026-12-24' });
  assert.ok(out.startsWith('Le jeudi 24 décembre 2026 (2026-12-24) est ouvert. Prochaines dates ouvertes : '), out);
  assert.equal(listed(out).length, 5);
  // A refused week value is still refused on the other tools (not in their day_said).
  sent = [];
  assert.equal(await run(cal.check_availability, { day_said: 'next_week', next_said: false }), DAY_REPLIES.resend);
  assert.equal(sent.length, 0);
}

// ── the tool description names the two values ──
assert.ok(LIST_DAY_HINT.includes('"this_week" si elle a dit « cette semaine »'));
assert.ok(LIST_DAY_HINT.includes('"next_week" si elle a dit « la semaine prochaine »'));
assert.ok(toolsAt(THU, JLM).list_available_dates.description.includes(LIST_DAY_HINT));

console.log('week-range: OK');
