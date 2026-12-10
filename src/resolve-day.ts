/**
 * Day resolver for the calendar tools: the model passes the day the caller
 * SAID (a language-neutral code: "today", "tomorrow", "wed", ...) and the
 * tool turns it into the ISO date. The model no longer computes dates.
 *
 * Incidents (2026-12-08, a Jerusalem account): at Tuesday 04:48 local,
 * "mardi à dix heures" became check_availability(2026-12-09); about half an
 * hour later, "Is Wednesday at ten in the morning free?" became the 10th
 * (a Thursday). In both cases the model computed the ISO date itself.
 *
 * Pure: the clock and the zone are arguments. "Today" is the BUSINESS's local
 * date (the account's zone, as the per-call context states it), never the
 * caller's, never the process's. Calendar steps are taken on noon UTC of the
 * local date (as renderDaysAhead does), so DST changes and local midnight
 * cannot skip or repeat a day.
 *
 * Rules:
 *  - "today" / "tomorrow" / "day_after_tomorrow" → +0 / +1 / +2 days.
 *  - a weekday equal to today's weekday → today when no time is given or the
 *    asked time (HH:MM) is not yet past in the business zone (the current
 *    minute counts as not past), else the same weekday next week (+7).
 *  - another weekday → its next occurrence (+1..+6).
 *  - `nextWeek` ("prochain" / "next") on a weekday: see resolveNextWeek.
 *    Ignored on today / tomorrow / day_after_tomorrow.
 *  - `date` only → that date, unless it is before today ("past"); a value
 *    that is not a real calendar date → "invalid".
 *  - `date` AND `day`: they must agree. A weekday code agrees with any date
 *    on that weekday (the date then fixes the week); a relative code agrees
 *    only with its own date. Disagreement → "mismatch" (fromDay = the day's
 *    nearest reading, nextWeek ignored, since the date names the week).
 *    Agreement → that date (or "past").
 *  - neither, an unknown code, a malformed date with a day → "invalid".
 *  - an invalid zone → DEFAULT_TIME_ZONE, the same fallback as the per-call
 *    context (callTimeZone). Never throws on any input.
 */
import { callTimeZone } from './per-call-context.js';

export const DAY_CODES = [
  'today',
  'tomorrow',
  'day_after_tomorrow',
  'mon',
  'tue',
  'wed',
  'thu',
  'fri',
  'sat',
  'sun',
] as const;
export type DayCode = (typeof DAY_CODES)[number];

/**
 * What the model states the caller SAID about the day (the calendar tools'
 * required `day_said`): a day code of DAY_CODES, or "explicit_date" (the
 * caller said a calendar date; the tool then takes `date`). Mapped onto
 * resolveDay's day codes 1:1; "explicit_date" maps to a date-only (or
 * weekday + date) request.
 */
export const DAY_SAID_VALUES = [...DAY_CODES, 'explicit_date'] as const;
export type DaySaid = (typeof DAY_SAID_VALUES)[number];
/** A WEEK the caller named ("cette semaine" / "la semaine prochaine"), list_available_dates only; resolved by src/week-start.ts. */
export const WEEK_SAID_VALUES = ['this_week', 'next_week'] as const;
export type WeekSaid = (typeof WEEK_SAID_VALUES)[number];
/** list_available_dates also takes "none" (the caller named no day: a search from today, or from `after`) and a week. */
export const LIST_DAY_SAID_VALUES = [...DAY_SAID_VALUES, 'none', ...WEEK_SAID_VALUES] as const;
export type ListDaySaid = (typeof LIST_DAY_SAID_VALUES)[number];

export const WEEKDAY_CODES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type WeekdayCode = (typeof WEEKDAY_CODES)[number];

export interface DayRequest {
  day?: unknown;
  nextWeek?: unknown;
  date?: unknown;
  time?: unknown;
}

export type DayResolution =
  | { kind: 'resolved'; iso: string; weekday: WeekdayCode }
  | { kind: 'mismatch'; fromDay: string; fromDate: string }
  | { kind: 'ambiguous'; options: [string, string] }
  | { kind: 'past'; iso: string }
  | { kind: 'invalid' };

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HH_MM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Noon UTC of a real calendar date, null otherwise. */
function noonOf(iso: string): Date | null {
  const m = ISO_DATE.exec(iso);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) return null;
  return d;
}

export const addDays = (iso: string, n: number): string => {
  const d = noonOf(iso)!;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + n, 12)).toISOString().slice(0, 10);
};

export const weekdayOf = (iso: string): WeekdayCode => WEEKDAY_CODES[noonOf(iso)!.getUTCDay()]!;

/** Local date + "HH:MM" of `now` in `zone`. */
export function localNow(now: Date, zone: string): { iso: string; hhmm: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return { iso: `${get('year')}-${get('month')}-${get('day')}`, hhmm: `${get('hour')}:${get('minute')}` };
}

const isDayCode = (v: unknown): v is DayCode => typeof v === 'string' && (DAY_CODES as readonly string[]).includes(v);
const isWeekday = (v: DayCode): v is WeekdayCode => (WEEKDAY_CODES as readonly string[]).includes(v);

/**
 * "prochain" / "next" + a weekday. Its occurrence after today (+1..+7; the
 * same weekday as today is +7) can be read as "the coming one" or as "the
 * one of next week". Two readings exist exactly when the coming occurrence
 * (+1..+6) still falls in the CURRENT calendar week under either common week
 * start (Monday, as in France; Sunday, as in Israel). Then the answer is
 * "ambiguous" with both dates (+d and +d+7), never a silent pick. Otherwise
 * (the coming occurrence is already in next week under both conventions, or
 * the weekday is today's) one reading: the coming occurrence.
 *
 * Example: on a Monday, "mardi prochain" → ambiguous (tomorrow or in 8 days);
 * on a Friday, "mardi prochain" → the coming Tuesday (in 4 days); on a
 * Tuesday, "mardi prochain" → in 7 days.
 */
export function nextWeekHasTwoReadings(todayWeekday: WeekdayCode, asked: WeekdayCode): boolean {
  const today = WEEKDAY_CODES.indexOf(todayWeekday); // Sunday = 0
  const delta = (WEEKDAY_CODES.indexOf(asked) - today + 7) % 7;
  if (delta === 0) return false;
  const sundayStart = today; // index in a Sunday-first week
  const mondayStart = (today + 6) % 7; // index in a Monday-first week
  return sundayStart + delta <= 6 || mondayStart + delta <= 6;
}

export function resolveDay(req: DayRequest, now: Date, zone: unknown): DayResolution {
  try {
    return resolve(req, now, callTimeZone(zone));
  } catch {
    return { kind: 'invalid' };
  }
}

function resolve(req: DayRequest, now: Date, zone: string): DayResolution {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return { kind: 'invalid' };
  const local = localNow(now, zone);
  const today = local.iso;
  const hasDay = req.day !== undefined && req.day !== null;
  const hasDate = req.date !== undefined && req.date !== null;
  const date = typeof req.date === 'string' ? req.date.trim() : null;
  const dateOk = date !== null && noonOf(date) !== null;
  const time = typeof req.time === 'string' && HH_MM.test(req.time.trim()) ? req.time.trim() : null;

  if (!hasDay) {
    if (!hasDate || !dateOk) return { kind: 'invalid' };
    return date! < today ? { kind: 'past', iso: date! } : { kind: 'resolved', iso: date!, weekday: weekdayOf(date!) };
  }
  if (!isDayCode(req.day)) return { kind: 'invalid' };
  if (hasDate && !dateOk) return { kind: 'invalid' };
  const day = req.day;

  // The nearest reading of `day` (nextWeek ignored).
  let nearest: string;
  if (day === 'today') nearest = today;
  else if (day === 'tomorrow') nearest = addDays(today, 1);
  else if (day === 'day_after_tomorrow') nearest = addDays(today, 2);
  else {
    const delta = (WEEKDAY_CODES.indexOf(day) - noonOf(today)!.getUTCDay() + 7) % 7;
    nearest = addDays(today, delta === 0 && time !== null && time < local.hhmm ? 7 : delta);
  }

  if (hasDate) {
    const agrees = isWeekday(day) ? weekdayOf(date!) === day : date === nearest;
    if (!agrees) return { kind: 'mismatch', fromDay: nearest, fromDate: date! };
    return date! < today ? { kind: 'past', iso: date! } : { kind: 'resolved', iso: date!, weekday: weekdayOf(date!) };
  }

  if (req.nextWeek === true && isWeekday(day)) {
    const todayWeekday = weekdayOf(today);
    const delta = (WEEKDAY_CODES.indexOf(day) - WEEKDAY_CODES.indexOf(todayWeekday) + 7) % 7 || 7;
    const coming = addDays(today, delta);
    if (nextWeekHasTwoReadings(todayWeekday, day)) return { kind: 'ambiguous', options: [coming, addDays(coming, 7)] };
    return { kind: 'resolved', iso: coming, weekday: day };
  }
  return { kind: 'resolved', iso: nearest, weekday: weekdayOf(nearest) };
}
