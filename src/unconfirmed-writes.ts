/**
 * The writes of ONE call whose outcome was NOT_KNOWN (book / cancel / move /
 * order), sent to the web at call end as `unconfirmedWrites` so the owner
 * recap carries a fixed "to check" line for each (web: the owner recap's
 * unconfirmed lines).
 *
 * ── The call-end payload contract (POST /api/calls/end) ─────────────────
 *
 *   unconfirmedWrites?: Array<{
 *     tool: "book" | "cancel" | "move" | "order";
 *     outcome: "not_known";
 *     date?: "YYYY-MM-DD";   // the tool's own resolved date (account's zone)
 *     time?: "HH:MM";        // 24 h
 *     eventId?: string;      // the calendar event id (cancel / move)
 *   }>
 *
 *   - Optional: omitted when no write was NOT_KNOWN (today's payload).
 *   - At most UNCONFIRMED_WRITES_MAX entries.
 *   - The web drops a whole entry whose PRESENT field has the wrong shape, so
 *     a field that does not pass the same check here is OMITTED (the entry
 *     still goes, with the line's short form).
 *   - date / time come ONLY from the tool's own data (its resolved arguments,
 *     or the same call's find_appointment result for a cancel), never from
 *     the transcript. No caller name or number is ever in an entry.
 *
 * One instance per call (built with the call's tools), never module-global.
 */

export const UNCONFIRMED_WRITES_MAX = 20;
/** The web's bound on eventId (same check: non-empty after trim, at most this long). */
export const EVENT_ID_MAX = 200;

export type UnconfirmedTool = 'book' | 'cancel' | 'move' | 'order';

export interface UnconfirmedWrite {
  tool: UnconfirmedTool;
  outcome: 'not_known';
  date?: string;
  time?: string;
  eventId?: string;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** A real calendar date "YYYY-MM-DD" (2026-02-30 is not). Same check as the web. */
export function isIsoDate(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = DATE_RE.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** "HH:MM", 00:00–23:59. Same check as the web. */
export function isHhMm(v: unknown): v is string {
  return typeof v === 'string' && TIME_RE.test(v);
}

const isEventId = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '' && v.length <= EVENT_ID_MAX;

/** The fields as the tool knows them; each is kept only when it passes the contract. */
export interface UnconfirmedFields {
  date?: unknown;
  time?: unknown;
  eventId?: unknown;
}

/** One entry with only its valid fields. Pure. */
export function unconfirmedEntry(tool: UnconfirmedTool, f: UnconfirmedFields = {}): UnconfirmedWrite {
  return {
    tool,
    outcome: 'not_known',
    ...(isIsoDate(f.date) ? { date: f.date } : {}),
    ...(isHhMm(f.time) ? { time: f.time } : {}),
    ...(isEventId(f.eventId) ? { eventId: f.eventId } : {}),
  };
}

/** An explicit offset or Z: only such an instant can be read in the account's zone. */
const ZONED_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * An event start as find_appointment receives it → its date / time in the
 * account's zone. A date-only start (all-day) → the date alone. A start with
 * no offset, or unreadable → nothing (a part we cannot place is dropped,
 * never guessed). `timeZone` must be a valid IANA zone (callTimeZone).
 */
export function slotOfStart(start: unknown, timeZone: string): { date?: string; time?: string } {
  if (typeof start !== 'string') return {};
  const s = start.trim();
  if (isIsoDate(s)) return { date: s };
  if (!ZONED_INSTANT_RE.test(s)) return {};
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return {};
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(d)
        .map((p) => [p.type, p.value]),
    );
    const date = `${parts['year']}-${parts['month']}-${parts['day']}`;
    const time = `${parts['hour']}:${parts['minute']}`;
    return { ...(isIsoDate(date) ? { date } : {}), ...(isHhMm(time) ? { time } : {}) };
  } catch {
    return {};
  }
}

/**
 * The per-call log of unconfirmed writes.
 *   - record(tool, intent, fields): once per intent (a repeat of the same
 *     intent adds nothing), at most UNCONFIRMED_WRITES_MAX entries. The
 *     intent key stays in memory, it is never sent.
 *   - noteFound(eventId, start): find_appointment's DONE result, so a later
 *     cancel of that event can name its day / time.
 *   - wasFound(eventId): find_appointment returned it in THIS call. Cancel
 *     and reschedule take no other id (the model gets none from a booking).
 *   - list(): a copy of the entries, in order.
 */
export function makeUnconfirmedWrites(timeZone: string) {
  const entries: UnconfirmedWrite[] = [];
  const intents = new Set<string>();
  const found = new Map<string, { date?: string; time?: string }>();
  return {
    record(tool: UnconfirmedTool, intent: string, fields: UnconfirmedFields = {}): void {
      const key = `${tool}\u0000${intent}`;
      if (intents.has(key)) return;
      intents.add(key);
      if (entries.length >= UNCONFIRMED_WRITES_MAX) return;
      entries.push(unconfirmedEntry(tool, fields));
    },
    noteFound(eventId: unknown, start: unknown): void {
      if (!isEventId(eventId)) return;
      found.set(eventId, slotOfStart(start, timeZone));
    },
    /** The day / time find_appointment returned for this event in this call, else {}. */
    slotOf(eventId: string): { date?: string; time?: string } {
      return found.get(eventId) ?? {};
    },
    wasFound(eventId: string): boolean {
      return found.has(eventId);
    },
    list(): UnconfirmedWrite[] {
      return entries.map((e) => ({ ...e }));
    },
  };
}
export type UnconfirmedWrites = ReturnType<typeof makeUnconfirmedWrites>;

/**
 * The call-end extras with this call's unconfirmed writes added, or the
 * extras unchanged (undefined stays undefined) when there are none, so a
 * call with no NOT_KNOWN write sends exactly today's payload.
 */
export function withUnconfirmedWrites<T extends object>(
  extras: T | undefined,
  writes: readonly UnconfirmedWrite[] | undefined,
): (T & { unconfirmedWrites?: UnconfirmedWrite[] }) | undefined {
  if (!writes || writes.length === 0) return extras;
  return { ...(extras ?? ({} as T)), unconfirmedWrites: writes.slice(0, UNCONFIRMED_WRITES_MAX) };
}
