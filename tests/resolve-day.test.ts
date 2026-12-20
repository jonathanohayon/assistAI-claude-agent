// The pure day resolver (src/resolve-day.ts): the model passes the day the
// caller said ("tue", "tomorrow", ...), the resolver computes the ISO date in
// the BUSINESS's zone.
//
// Incidents (2026-12-08, a Jerusalem account, Tuesday 04:48 local):
//   A. "mardi à dix heures" → the model checked 2026-12-09 (Wednesday);
//   B. "Is Wednesday at ten in the morning free?" → the model checked the
//      10th (Thursday).
//
// Fixed instants only (never "now"). The whole file runs once per process
// zone (set at runtime): the machine's, UTC, Pacific/Kiritimati (UTC+14) and
// America/Los_Angeles; the resolver must not depend on it.
// Run with:  npx tsx tests/resolve-day.test.ts   (and under TZ=UTC)
import assert from 'node:assert/strict';

const { resolveDay, nextWeekHasTwoReadings, DAY_CODES, WEEKDAY_CODES } = await import('../src/resolve-day.js');
const { renderDaysAhead, DEFAULT_TIME_ZONE } = await import('../src/per-call-context.js');

type Weekday = (typeof WEEKDAY_CODES)[number];
const JLM = 'Asia/Jerusalem';
const PARIS = 'Europe/Paris';
const NY = 'America/New_York';
const at = (iso: string) => new Date(iso);
const INCIDENT = at('2026-12-08T02:48:00Z'); // Tuesday 04:48 Jerusalem

const resolved = (iso: string) => ({ kind: 'resolved', iso, weekday: weekdayOf(iso) });
// Independent of the module: the weekday of a calendar date (noon UTC).
function weekdayOf(iso: string): Weekday {
  return WEEKDAY_CODES[new Date(`${iso}T12:00:00Z`).getUTCDay()]!;
}
// Independent oracle helpers: local date / time via Intl, calendar steps on noon UTC.
const localIso = (d: Date, zone: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const localHhmm = (d: Date, zone: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
const plus = (iso: string, n: number) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const ORIGINAL_TZ = process.env['TZ'];
const ZONES = [ORIGINAL_TZ, 'UTC', 'Pacific/Kiritimati', 'America/Los_Angeles'];

for (const processZone of ZONES) {
  if (processZone === undefined) delete process.env['TZ'];
  else process.env['TZ'] = processZone;
  const label = `process TZ=${processZone ?? '(machine)'}`;

  // ── Incident A ──
  assert.deepEqual(resolveDay({ day: 'tue', time: '10:00' }, INCIDENT, JLM), resolved('2026-12-08'), `${label} A: tue 10:00 = today`);
  assert.deepEqual(resolveDay({ day: 'tue', time: '03:00' }, INCIDENT, JLM), resolved('2026-12-15'), `${label} A: tue 03:00 passed → next week`);
  assert.deepEqual(resolveDay({ day: 'tue' }, INCIDENT, JLM), resolved('2026-12-08'), `${label} A: tue, no time = today`);
  assert.deepEqual(resolveDay({ day: 'tomorrow' }, INCIDENT, JLM), resolved('2026-12-09'), `${label} A: tomorrow`);
  // The current minute is not past.
  assert.deepEqual(resolveDay({ day: 'tue', time: '04:48' }, INCIDENT, JLM), resolved('2026-12-08'), `${label} A: the current minute`);
  assert.deepEqual(resolveDay({ day: 'tue', time: '04:47' }, INCIDENT, JLM), resolved('2026-12-15'), `${label} A: one minute ago`);
  // The mapping the model got wrong: tue + Wednesday's date → mismatch.
  assert.deepEqual(
    resolveDay({ day: 'tue', date: '2026-12-09' }, INCIDENT, JLM),
    { kind: 'mismatch', fromDay: '2026-12-08', fromDate: '2026-12-09' },
    `${label} A: tue + 2026-12-09`,
  );

  // ── Incident B: the same instant ± 1 h ──
  for (const offsetMin of [-60, -30, 0, 30, 60]) {
    const now = new Date(INCIDENT.getTime() + offsetMin * 60_000);
    const r = resolveDay({ day: 'wed', time: '10:00' }, now, JLM);
    assert.deepEqual(r, resolved('2026-12-09'), `${label} B ${offsetMin} min: wed 10:00 = the 9th`);
    assert.notEqual((r as { iso?: string }).iso, '2026-12-10', `${label} B ${offsetMin} min: never the 10th`);
    assert.deepEqual(
      resolveDay({ day: 'wed', date: '2026-12-10', time: '10:00' }, now, JLM),
      { kind: 'mismatch', fromDay: '2026-12-09', fromDate: '2026-12-10' },
      `${label} B ${offsetMin} min: wed + the 10th (Thursday) → mismatch`,
    );
  }

  // ── The BUSINESS's zone, never the process's or the caller's ──
  const LATE = at('2026-12-08T23:30:00Z'); // Wed 00:30 Paris · Wed 01:30 Jerusalem · Tue 18:30 New York
  for (const zone of [PARIS, JLM]) {
    assert.deepEqual(resolveDay({ day: 'today' }, LATE, zone), resolved('2026-12-09'), `${label} ${zone}: today = Wednesday`);
    assert.deepEqual(resolveDay({ day: 'tue' }, LATE, zone), resolved('2026-12-15'), `${label} ${zone}: tue = next week`);
    assert.deepEqual(resolveDay({ day: 'wed', time: '10:00' }, LATE, zone), resolved('2026-12-09'), `${label} ${zone}: wed 10:00 = today`);
  }
  assert.deepEqual(resolveDay({ day: 'today' }, LATE, NY), resolved('2026-12-08'), `${label} New York: today = Tuesday`);
  assert.deepEqual(resolveDay({ day: 'tomorrow' }, LATE, NY), resolved('2026-12-09'), `${label} New York: tomorrow`);
  assert.deepEqual(resolveDay({ day: 'tue', time: '19:00' }, LATE, NY), resolved('2026-12-08'), `${label} New York: tue 19:00 still ahead`);
  assert.deepEqual(resolveDay({ day: 'tue', time: '18:00' }, LATE, NY), resolved('2026-12-15'), `${label} New York: tue 18:00 passed`);

  // ── Local midnight, both ways (Jerusalem, UTC+2 in December) ──
  const BEFORE = at('2026-12-08T21:30:00Z'); // Tue 23:30 Jerusalem, Tue in UTC
  const AFTER = at('2026-12-08T22:30:00Z'); // Wed 00:30 Jerusalem, still Tue in UTC
  assert.deepEqual(resolveDay({ day: 'today' }, BEFORE, JLM), resolved('2026-12-08'), `${label} 23:30: today`);
  assert.deepEqual(resolveDay({ day: 'tomorrow' }, BEFORE, JLM), resolved('2026-12-09'), `${label} 23:30: tomorrow`);
  assert.deepEqual(resolveDay({ day: 'today' }, AFTER, JLM), resolved('2026-12-09'), `${label} 00:30: today = Wednesday`);
  assert.deepEqual(resolveDay({ day: 'wed', time: '10:00' }, AFTER, JLM), resolved('2026-12-09'), `${label} 00:30: wed 10:00`);
  assert.deepEqual(resolveDay({ day: 'tue' }, AFTER, JLM), resolved('2026-12-15'), `${label} 00:30: tue = next week`);
  assert.deepEqual(resolveDay({ date: '2026-12-08' }, AFTER, JLM), { kind: 'past', iso: '2026-12-08' }, `${label} 00:30: yesterday's date is past`);
  // The other way: a zone behind UTC (New York 19:30 Tue = 00:30 Wed UTC).
  const NY_EVENING = at('2026-12-09T00:30:00Z');
  assert.deepEqual(resolveDay({ day: 'today' }, NY_EVENING, NY), resolved('2026-12-08'), `${label} NY 19:30: today = Tuesday`);
  assert.deepEqual(resolveDay({ date: '2026-12-08' }, NY_EVENING, NY), resolved('2026-12-08'), `${label} NY 19:30: today's date not past`);

  // ── DST in Jerusalem, 2027 (verified with Intl first) ──
  // Spring forward: Friday 2027-03-26 02:00 → 03:00.
  assert.equal(localHhmm(at('2027-03-25T23:59:00Z'), JLM), '01:59');
  assert.equal(localHhmm(at('2027-03-26T00:00:00Z'), JLM), '03:00');
  // Fall back: Sunday 2027-10-31 02:00 → 01:00 (01:30 happens twice).
  assert.equal(localHhmm(at('2027-10-30T22:30:00Z'), JLM), '01:30');
  assert.equal(localHhmm(at('2027-10-30T23:30:00Z'), JLM), '01:30');
  const DST_CASES: [string, string][] = [
    ['2027-03-25T21:59:00Z', '2027-03-25'], // Thu 23:59 (UTC+2)
    ['2027-03-25T22:00:00Z', '2027-03-26'], // Fri 00:00
    ['2027-03-25T23:30:00Z', '2027-03-26'], // Fri 01:30, just before the jump
    ['2027-03-26T00:00:00Z', '2027-03-26'], // Fri 03:00, just after
    ['2027-03-26T20:59:00Z', '2027-03-26'], // Fri 23:59 (UTC+3)
    ['2027-03-26T21:00:00Z', '2027-03-27'], // Sat 00:00
    ['2027-10-30T20:59:00Z', '2027-10-30'], // Sat 23:59 (UTC+3)
    ['2027-10-30T21:00:00Z', '2027-10-31'], // Sun 00:00
    ['2027-10-30T22:30:00Z', '2027-10-31'], // Sun 01:30, first time
    ['2027-10-30T23:30:00Z', '2027-10-31'], // Sun 01:30, second time
    ['2027-10-31T21:59:00Z', '2027-10-31'], // Sun 23:59 (UTC+2)
    ['2027-10-31T22:00:00Z', '2027-11-01'], // Mon 00:00
  ];
  for (const [instant, today] of DST_CASES) {
    const now = at(instant);
    assert.equal(localIso(now, JLM), today, `${label} DST oracle ${instant}`);
    assert.deepEqual(resolveDay({ day: 'today' }, now, JLM), resolved(today), `${label} DST ${instant}: today`);
    assert.deepEqual(resolveDay({ day: 'tomorrow' }, now, JLM), resolved(plus(today, 1)), `${label} DST ${instant}: tomorrow`);
    assert.deepEqual(resolveDay({ day: 'day_after_tomorrow' }, now, JLM), resolved(plus(today, 2)), `${label} DST ${instant}: +2`);
  }
  assert.deepEqual(resolveDay({ day: 'sun' }, at('2027-03-25T23:30:00Z'), JLM), resolved('2027-03-28'), `${label} DST: sun from Fri 01:30`);
  // Minute by minute across both changes: "tomorrow" is always today + 1
  // and "today" only moves at local midnight, never skipping or repeating.
  for (const [from, to] of [
    ['2027-03-25T20:00:00Z', '2027-03-26T23:00:00Z'],
    ['2027-10-30T19:00:00Z', '2027-11-01T00:00:00Z'],
  ] as const) {
    let prev: string | null = null;
    for (let t = Date.parse(from); t <= Date.parse(to); t += 15 * 60_000) {
      const now = new Date(t);
      const today = (resolveDay({ day: 'today' }, now, JLM) as { iso: string }).iso;
      assert.equal(today, localIso(now, JLM), `${label} sweep ${now.toISOString()}: today`);
      assert.equal((resolveDay({ day: 'tomorrow' }, now, JLM) as { iso: string }).iso, plus(today, 1), `${label} sweep: tomorrow`);
      if (prev !== null) assert.ok(today === prev || today === plus(prev, 1), `${label} sweep ${now.toISOString()}: no skip / repeat`);
      prev = today;
    }
  }

  // ── The full grid: every weekday as today × every day code × time before / after / none ──
  // Oracle: count days forward from today in the zone.
  for (let i = 0; i < 7; i++) {
    // 2026-12-06 is a Sunday; 10:00 Jerusalem = 08:00Z.
    const today = plus('2026-12-06', i);
    const now = at(`${today}T08:00:00Z`);
    assert.equal(localIso(now, JLM), today);
    const todayWd = weekdayOf(today);
    for (const code of DAY_CODES) {
      for (const time of ['09:00', '11:00', undefined]) {
        let want: string;
        if (code === 'today') want = today;
        else if (code === 'tomorrow') want = plus(today, 1);
        else if (code === 'day_after_tomorrow') want = plus(today, 2);
        else {
          let n = 0;
          while (weekdayOf(plus(today, n)) !== code) n++;
          if (n === 0 && time === '09:00') n = 7; // asked 09:00 at 10:00: passed
          want = plus(today, n);
        }
        const req = time === undefined ? { day: code } : { day: code, time };
        assert.deepEqual(resolveDay(req, now, JLM), resolved(want), `${label} grid ${todayWd} ${code} ${String(time)}`);
        // The resolved date is in the days-ahead list the model is shown
        // (today + 7 days), and a weekday code lands on that weekday.
        assert.ok(renderDaysAhead(now, 'fr', JLM).includes(`(\`${want}\`)`), `${label} grid ${todayWd} ${code}: in the days list`);
        if ((WEEKDAY_CODES as readonly string[]).includes(code)) assert.equal(weekdayOf(want), code);
      }
    }
  }

  // ── next_week: every weekday said on every weekday ──
  // The rule: "prochain" + a weekday has two readings exactly when the coming
  // occurrence is later in the CURRENT week under a Monday-first OR a
  // Sunday-first week. Written out by hand (today → ambiguous weekdays):
  const AMBIGUOUS: Record<Weekday, Weekday[]> = {
    sun: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'], // Sunday-first week: all later
    mon: ['tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
    tue: ['wed', 'thu', 'fri', 'sat', 'sun'],
    wed: ['thu', 'fri', 'sat', 'sun'],
    thu: ['fri', 'sat', 'sun'],
    fri: ['sat', 'sun'],
    sat: ['sun'], // Monday-first week: Sunday is still this week
  };
  for (let i = 0; i < 7; i++) {
    const today = plus('2026-12-06', i);
    const now = at(`${today}T08:00:00Z`);
    const todayWd = weekdayOf(today);
    for (const asked of WEEKDAY_CODES) {
      let n = 1;
      while (weekdayOf(plus(today, n)) !== asked) n++; // coming occurrence, +1..+7
      const coming = plus(today, n);
      const ambiguous = AMBIGUOUS[todayWd].includes(asked);
      assert.equal(nextWeekHasTwoReadings(todayWd, asked), ambiguous, `rule ${todayWd} ${asked}`);
      for (const time of [undefined, '09:00', '11:00']) {
        const r = resolveDay({ day: asked, nextWeek: true, ...(time ? { time } : {}) }, now, JLM);
        if (ambiguous) {
          assert.deepEqual(r, { kind: 'ambiguous', options: [coming, plus(coming, 7)] }, `${label} next ${todayWd} ${asked}`);
        } else {
          assert.deepEqual(r, resolved(coming), `${label} next ${todayWd} ${asked}`);
        }
      }
    }
    // The examples of the rule's comment.
    if (todayWd === 'mon') {
      assert.deepEqual(resolveDay({ day: 'tue', nextWeek: true }, now, JLM), { kind: 'ambiguous', options: [plus(today, 1), plus(today, 8)] });
    }
    if (todayWd === 'fri') assert.deepEqual(resolveDay({ day: 'tue', nextWeek: true }, now, JLM), resolved(plus(today, 4)));
    if (todayWd === 'tue') assert.deepEqual(resolveDay({ day: 'tue', nextWeek: true }, now, JLM), resolved(plus(today, 7)));
    // next_week is ignored on relative codes, and when a date names the week.
    assert.deepEqual(resolveDay({ day: 'tomorrow', nextWeek: true }, now, JLM), resolved(plus(today, 1)));
    assert.deepEqual(resolveDay({ day: 'today', nextWeek: true }, now, JLM), resolved(today));
  }
  // "mardi prochain" said Monday 2026-12-07 with the date of the second reading → that date.
  assert.deepEqual(resolveDay({ day: 'tue', nextWeek: true, date: '2026-12-15' }, at('2026-12-07T08:00:00Z'), JLM), resolved('2026-12-15'));

  // ── date only, date + day ──
  assert.deepEqual(resolveDay({ date: '2026-12-08' }, INCIDENT, JLM), resolved('2026-12-08'), `${label} date today`);
  assert.deepEqual(resolveDay({ date: '2026-12-10' }, INCIDENT, JLM), resolved('2026-12-10'), `${label} date later`);
  assert.deepEqual(resolveDay({ date: '2026-12-07' }, INCIDENT, JLM), { kind: 'past', iso: '2026-12-07' }, `${label} date past`);
  assert.deepEqual(resolveDay({ date: '2025-12-09' }, INCIDENT, JLM), { kind: 'past', iso: '2025-12-09' }, `${label} last year`);
  assert.deepEqual(resolveDay({ day: 'mon', date: '2026-12-07' }, INCIDENT, JLM), { kind: 'past', iso: '2026-12-07' }, `${label} agreeing but past`);
  assert.deepEqual(resolveDay({ day: 'tue', date: '2026-12-15' }, INCIDENT, JLM), resolved('2026-12-15'), `${label} weekday agrees, other week`);
  assert.deepEqual(resolveDay({ day: 'tomorrow', date: '2026-12-09' }, INCIDENT, JLM), resolved('2026-12-09'), `${label} tomorrow agrees`);
  assert.deepEqual(
    resolveDay({ day: 'tomorrow', date: '2026-12-10' }, INCIDENT, JLM),
    { kind: 'mismatch', fromDay: '2026-12-09', fromDate: '2026-12-10' },
    `${label} tomorrow disagrees`,
  );
  assert.deepEqual(
    resolveDay({ day: 'tue', date: '2026-12-07', time: '03:00' }, INCIDENT, JLM),
    { kind: 'mismatch', fromDay: '2026-12-15', fromDate: '2026-12-07' },
    `${label} mismatch wins over past (the caller must confirm)`,
  );

  // ── invalid input: never a throw ──
  for (const req of [
    {},
    { day: null, date: null },
    { day: 'mardi' },
    { day: 'TUE' },
    { day: 3 },
    { date: '2026-02-30' },
    { date: '2026-13-01' },
    { date: 'demain' },
    { date: '' },
    { date: 20261208 },
    { day: 'tue', date: '2026-02-30' },
    { day: 'tue', date: 'mardi' },
  ]) {
    assert.deepEqual(resolveDay(req as never, INCIDENT, JLM), { kind: 'invalid' }, `${label} invalid ${JSON.stringify(req)}`);
  }
  assert.deepEqual(resolveDay({ day: 'today' }, new Date(NaN), JLM), { kind: 'invalid' }, `${label} invalid clock`);
  assert.deepEqual(resolveDay({ day: 'today' }, 'now' as never, JLM), { kind: 'invalid' }, `${label} not a Date`);
  // A malformed time counts as no time.
  assert.deepEqual(resolveDay({ day: 'tue', time: '25:00' }, INCIDENT, JLM), resolved('2026-12-08'), `${label} bad time`);
  assert.deepEqual(resolveDay({ day: 'tue', time: 'ten' }, INCIDENT, JLM), resolved('2026-12-08'), `${label} bad time text`);

  // ── invalid / absent zone → the per-call context's default (Jerusalem) ──
  assert.equal(DEFAULT_TIME_ZONE, JLM);
  for (const zone of [undefined, null, '', 'Mars/Olympus', 42, '  ']) {
    assert.deepEqual(resolveDay({ day: 'today' }, AFTER, zone), resolved('2026-12-09'), `${label} zone ${String(zone)} → Jerusalem`);
    assert.deepEqual(resolveDay({ day: 'tue', time: '03:00' }, INCIDENT, zone), resolved('2026-12-15'), `${label} zone ${String(zone)}`);
  }
  // A Paris account at a Jerusalem-only "Wednesday" instant stays Tuesday.
  assert.deepEqual(resolveDay({ day: 'today' }, AFTER, PARIS), resolved('2026-12-08'), `${label} Paris 23:30 Tue`);
}
if (ORIGINAL_TZ === undefined) delete process.env['TZ'];
else process.env['TZ'] = ORIGINAL_TZ;

console.log('resolve-day: all assertions passed');
