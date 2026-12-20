/**
 * Date read-back for the calendar tools' replies.
 *
 * Every date a calendar tool names in its reply is stated with its weekday
 * and spoken date in the call's language, ISO date alongside for the model:
 * "mardi 8 décembre 2026 (2026-12-08)". The words are those of the
 * per-call context's days-ahead list (same function), so the model hears the
 * same label in both places. A tool that maps "mardi" to the wrong ISO date
 * now reads back "mercredi 9 décembre", and the caller can hear the mismatch.
 *
 * Call path: never throws. Any failure (unparseable date, Intl unavailable or
 * throwing) yields null, and the tool keeps its historical ISO-only text.
 */
import { isoDateOfInstant, spokenIsoDate } from './per-call-context.js';

export interface DateReadback {
  /** "<weekday + date> (<iso>)" for an ISO calendar date, null when it cannot. */
  day(iso: unknown): string | null;
  /** The spoken date an instant (event start) falls on in the account's zone, null when it cannot. */
  instantDay(instant: unknown): string | null;
}

/**
 * @param language The call's language as the per-call context receives it
 *                 (cfg.primaryLanguage; fr / he / en, anything else → fr).
 * @param timeZone The account's zone, untrusted (cfg.timeZone; absent or
 *                 invalid → Asia/Jerusalem). Only instants use it: a
 *                 date-only value is never read in a zone.
 */
export function makeDateReadback(language: unknown, timeZone: unknown): DateReadback {
  return {
    day(iso) {
      try {
        const spoken = spokenIsoDate(iso, language);
        return spoken ? `${spoken} (${iso as string})` : null;
      } catch {
        return null;
      }
    },
    instantDay(instant) {
      try {
        return spokenIsoDate(isoDateOfInstant(instant, timeZone), language);
      } catch {
        return null;
      }
    },
  };
}

/** No read-back at all: every reply keeps its ISO-only text. */
export const NO_READBACK: DateReadback = { day: () => null, instantDay: () => null };

/** The date as a tool reply names it: read back when possible, else the ISO date itself. */
export function dayRef(readback: DateReadback, iso: string): string {
  return readback.day(iso) ?? iso;
}

/**
 * A web-written sentence with the given ISO date read back where it appears.
 * `pairs` (e.g. the web's "mercredi 2026-12-09" suggested-date items) are
 * replaced first, whole, so their web weekday is not repeated. Text without
 * any of them, or a date that cannot be read back, is returned unchanged.
 */
export function readBackIn(
  text: string,
  readback: DateReadback,
  isoDates: readonly string[],
  pairs: readonly { weekday: string; date: string }[] = [],
): string {
  let out = text;
  for (const p of pairs) {
    if (typeof p?.date !== 'string' || typeof p?.weekday !== 'string') continue;
    const read = readback.day(p.date);
    if (read) out = out.replaceAll(`${p.weekday} ${p.date}`, () => read);
  }
  for (const iso of isoDates) {
    const read = readback.day(iso);
    if (!read) continue;
    // Only bare occurrences: one already read back (followed by ")" from the
    // pairs above, or preceded by "(") stays as it is.
    out = out.replace(new RegExp(`(?<!\\()${escapeRegExp(iso)}(?!\\))`, 'g'), () => read);
  }
  return out;
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
