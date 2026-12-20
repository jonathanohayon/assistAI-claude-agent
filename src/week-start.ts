/**
 * The week a caller names ("cette semaine", "la semaine prochaine") as a
 * range of calendar dates, resolved by the tool, never by the model.
 *
 * The week's FIRST DAY follows the account's time zone: the one table below,
 * default Monday. A new convention is one line in WEEK_START_BY_ZONE.
 *
 * Pure: the clock and the zone are arguments. "Today" is the business's local
 * date in its zone (absent / invalid zone → DEFAULT_TIME_ZONE, as the per-call
 * context reads it), never the process's. Steps are calendar steps on the
 * local date (resolve-day's addDays), so DST and local midnight cannot skip a day.
 */
import { callTimeZone } from './per-call-context.js';
import { addDays, localNow, weekdayOf, WEEKDAY_CODES, type WeekdayCode, type WeekSaid } from './resolve-day.js';

/** The first day of the week per account zone; any zone not listed → DEFAULT_WEEK_START. */
export const WEEK_START_BY_ZONE: Readonly<Record<string, WeekdayCode>> = {
  'Asia/Jerusalem': 'sun',
  'Asia/Tel_Aviv': 'sun', // IANA alias of Asia/Jerusalem
};
export const DEFAULT_WEEK_START: WeekdayCode = 'mon';

/** The first day of the week for an account zone (untrusted; absent / invalid → DEFAULT_TIME_ZONE's). */
export function weekStartOf(zone: unknown): WeekdayCode {
  return WEEK_START_BY_ZONE[callTimeZone(zone)] ?? DEFAULT_WEEK_START;
}

/** An inclusive range of ISO calendar dates. */
export interface WeekRange {
  start: string;
  end: string;
}

/**
 *  - "this_week": from TODAY to the last day of the current week (never a
 *    past day; on the week's last day, today only);
 *  - "next_week": the 7 days starting on the first day of the week AFTER the
 *    current one (said on any day, including the last days of the week).
 */
export function weekRange(said: WeekSaid, now: Date, zone: unknown): WeekRange {
  const tz = callTimeZone(zone);
  const today = localNow(now, tz).iso;
  const first = WEEKDAY_CODES.indexOf(weekStartOf(tz));
  const offset = (WEEKDAY_CODES.indexOf(weekdayOf(today)) - first + 7) % 7;
  const currentStart = addDays(today, -offset);
  if (said === 'this_week') return { start: today, end: addDays(currentStart, 6) };
  const nextStart = addDays(currentStart, 7);
  return { start: nextStart, end: addDays(nextStart, 6) };
}
