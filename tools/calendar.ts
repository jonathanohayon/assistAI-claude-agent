import { llm } from '@livekit/agents';
import { z } from 'zod';

import { dayRef, makeDateReadback, NO_READBACK, readBackIn, type DateReadback } from '../src/date-readback.js';
import { callTimeZone, spokenWeekHead } from '../src/per-call-context.js';
import {
  DAY_SAID_VALUES,
  LIST_DAY_SAID_VALUES,
  resolveDay as defaultResolveDay,
  WEEK_SAID_VALUES,
  WEEKDAY_CODES,
  type WeekdayCode,
  type WeekSaid,
} from '../src/resolve-day.js';
import { weekRange, type WeekRange } from '../src/week-start.js';
import { scrubLogExcerpt } from '../src/log-excerpt.js';
import { canPromiseOwnerRecap } from '../src/owner-channel.js';
import {
  asObject,
  FAITHFUL_TRANSLATION,
  makeNotKnownIntents,
  makeToolOutcomeEvents,
  notKnownLogLine,
  notKnownText,
  toolLanguage,
  TOOL_SENTENCES,
  webOutcome,
  type NotKnownKind,
  type NotKnownTool,
  type ToolEventSink,
  type WebOutcome,
} from '../src/tool-outcome.js';
import { logToolCall } from '../src/tool-log.js';
import { makeUnconfirmedWrites, type UnconfirmedWrites } from '../src/unconfirmed-writes.js';

export interface ToolFeatures {
  /** Calendar tools : list_available_dates, check_availability, book_appointment,
   *  find_appointment, cancel_appointment, reschedule_appointment. */
  calendar?: boolean;
  /** CRM tools : save_contact + auto-save dans book_appointment. */
  crm?: boolean;
}

export interface ToolContext {
  /** E.164 number that was dialed — used by the web service to route to the
   *  right tenant's Google Calendar/Sheet for SIP calls. Empty for web
   *  LiveTest sessions ; on retombe sur `tenantUserId` pour le routing.
   *  Snapshot à la construction — préférer `getDialedPhone` (live). */
  dialedPhone: string;
  /** Live getter du numéro composé — les attrs SIP peuvent arriver APRÈS
   *  la construction des tools (et après le timeout de detectOrigin). Lu
   *  au moment de chaque requête (miroir du pattern getCallerPhone) pour
   *  éviter un x-tenant-phone manquant → fallback cross-tenant côté web. */
  getDialedPhone?: () => string;
  /** User UUID du tenant — utilisé pour le routing tenant côté web quand
   *  le numéro composé est vide (cas web LiveTest). Header `x-tenant-user-id`. */
  tenantUserId: string;
  /** Live caller number getter — populated AFTER ToolContext construction
   *  via SIP attributes. The take_message tool reads it at invoke time so
   *  late-arriving attributes are picked up. Returns '' if unknown. */
  getCallerPhone?: () => string;
  /** Plan features renvoyées par /api/agent/config. Pilotent quels tools
   *  sont enregistrés. Si non fourni : tout activé (legacy). */
  features?: ToolFeatures;
  /** The account's places (cfg.calendarPlaces from the session config,
   *  never `business`). Resolves the optional place NAME the booking
   *  tools take (the model never sees a place id). Absent / empty = the account has no listed place. */
  places?: readonly BookingPlace[];
  /** The call's language (cfg.primaryLanguage, the one the per-call
   *  context's days-ahead list is written in): every date a reply names is
   *  read back with its weekday in it. Absent / unknown → fr. */
  language?: unknown;
  /** The account's zone (cfg.timeZone; absent / invalid → Asia/Jerusalem).
   *  Only used for event start instants; a date-only value has no zone. */
  timeZone?: unknown;
  /** The served hasOwnerChannel (only a literal true counts: src/owner-channel.ts).
   *  Picks the next step the model says when an outcome is not known. */
  hasOwnerChannel?: unknown;
  /** The served canDeliverOwnerRecap: when a boolean, it alone picks
   *  NEXT-WITH vs NEXT-WITHOUT; absent → hasOwnerChannel (src/owner-channel.ts
   *  canPromiseOwnerRecap). */
  canDeliverOwnerRecap?: unknown;
  /** THIS call's log of NOT_KNOWN writes (src/unconfirmed-writes.ts), shared
   *  with the orders tool and read at call end. Absent → a private one. */
  unconfirmedWrites?: UnconfirmedWrites;
  /** Live getter of the call's language for the fixed "not known" sentences
   *  (agent.ts callerLanguage, the source ask_client_agent uses). Absent →
   *  `language`. */
  getLanguage?: () => string;
  /** The clock the day resolver reads (tests pass a fixed one). Default: now. */
  now?: () => Date;
  /** The day resolver (tests inject a throwing one). Default: src/resolve-day. */
  resolveDay?: typeof defaultResolveDay;
  /** Where the `tool_outcome` events go: agent.ts passes remoteLog (tests a
   *  stub). Absent → no event (a suite that counts web requests is unchanged). */
  sendEvent?: ToolEventSink;
}

/** Appended to check_availability's free-slots reply when its date is read
 *  back: the caller confirms the day before anything is booked. */
export const CONFIRM_DAY_BEFORE_BOOKING =
  'Avant de réserver, répète ce jour et cette date à la personne et attends son accord.';

/** One of the business's places, as the session config lists it. */
export interface BookingPlace {
  id: string;
  name: string;
}

/** What the model hears when it names a place the business doesn't have. */
export const UNKNOWN_PLACE =
  'Lieu inconnu : demandez à la personne lequel de nos lieux elle souhaite.';

/** `location` is the place's name sent to the web, `id` its id (both null
 *  when no place applies). */
export type PlaceResolution =
  | { ok: true; location: string | null; id: string | null }
  | { ok: false; message: string };

/**
 * The tools' `place` (a place name; an id still resolves, defensively) →
 * the `location` (name) and `location_id` (id) sent to the web. Pure.
 *   - a known id (or the exact place name, case-insensitive) → that place's name;
 *   - exactly one place → its name (an omitted or unknown id changes nothing);
 *   - no place → null;
 *   - two or more places: an unknown id → UNKNOWN_PLACE (no request is sent);
 *     an omitted id → null, unless `requireWhenSeveral` (booking: the place
 *     must be chosen) → UNKNOWN_PLACE.
 */
export const resolveLocation = (
  rawPlaces: readonly BookingPlace[] | undefined,
  locationId: string | null | undefined,
  opts: { requireWhenSeveral?: boolean } = {},
): PlaceResolution => {
  const places = usablePlaces(rawPlaces);
  const picked = (p: BookingPlace): PlaceResolution => ({
    ok: true,
    location: p.name.trim(),
    id: typeof p.id === 'string' && p.id.trim() ? p.id.trim() : null,
  });
  const id = typeof locationId === 'string' ? locationId.trim() : '';
  if (id) {
    const lower = id.toLowerCase();
    const hit =
      places.find((p) => p.id === id) ?? places.find((p) => p.name.trim().toLowerCase() === lower);
    if (hit) return picked(hit);
  }
  if (places.length === 0) return { ok: true, location: null, id: null };
  if (places.length === 1) return picked(places[0]!);
  if (id || opts.requireWhenSeveral) return { ok: false, message: UNKNOWN_PLACE };
  return { ok: true, location: null, id: null };
};

/** Defensive: a partial payload may hold entries without a usable name. */
const usablePlaces = (rawPlaces: readonly BookingPlace[] | undefined): BookingPlace[] =>
  (Array.isArray(rawPlaces) ? rawPlaces : []).filter(
    (p): p is BookingPlace => !!p && typeof p.name === 'string' && p.name.trim().length > 0,
  );

/**
 * The place fields of a request body. No place → `{ location: null }`,
 * exactly the historical body. A resolved place → its name in `location`
 * (accepted by every web) and its id in `location_id` (G1 web).
 */
export const placeBody = (
  place: { location: string | null; id: string | null },
): { location: string | null; location_id?: string } =>
  place.location !== null && place.id ? { location: place.location, location_id: place.id } : { location: place.location };

const PLACE_DESCRIPTION =
  "The name of one of the business's places. Omit it when the business has only one place.";

/** Tool-description sentence listing the account's place NAMES ('' with
 *  none). Never an id: the caller must never hear one. It goes in the tool
 *  description because a nullish parameter's own description is dropped
 *  from the JSON schema the model receives, and the business tools that
 *  used to list the places stay off. */
export const placesSentence = (places: readonly BookingPlace[] | undefined): string => {
  const named = usablePlaces(places);
  if (named.length === 0) return '';
  return ` Nos lieux : ${named.map((p) => `"${p.name.trim()}"`).join(', ')}.`;
};

/** The model-facing `place` parameter: a place name. With places, the
 *  schema offers their names as an enum while still accepting free text
 *  (resolveLocation matches it, case-insensitive). */
const placeParam = (places: readonly BookingPlace[] | undefined) => {
  const names = [...new Set(usablePlaces(places).map((p) => p.name.trim()))];
  return names.length > 0
    ? z.union([z.enum(names as [string, ...string[]]), z.string()]).nullish().describe(PLACE_DESCRIPTION)
    : z.string().nullish().describe(PLACE_DESCRIPTION);
};

/** Tool-description sentence for the location_required refusal: ask which place. */
const ASK_WHICH_PLACE_HINT =
  " Si la réponse demande de choisir un lieu (location_required), DEMANDE à la personne lequel de nos lieux elle souhaite, puis rappelle avec son nom dans place : ne choisis JAMAIS le lieu à sa place.";
/** Tool-description sentence for the opening-hours refusals. */
const HOURS_REFUSALS_HINT =
  " Si elle dit que le lieu est fermé ce jour-là ou que l'heure est hors des horaires, répète-le simplement et propose ce qu'elle indique.";
/** Tool-description sentence for the place / opening-hours refusals. */
const PLACE_REFUSALS_HINT = ASK_WHICH_PLACE_HINT + HOURS_REFUSALS_HINT;

/** The refusals hint for this account. Exactly one place: location_required
 *  cannot happen, so no ask-which-place wording (it made the model ask
 *  "which centre?" on one-place accounts). No place or several: unchanged. */
export const placeRefusalsHint = (places: readonly BookingPlace[] | undefined): string =>
  usablePlaces(places).length === 1 ? HOURS_REFUSALS_HINT : PLACE_REFUSALS_HINT;
const DURATION_DESCRIPTION =
  'Duration in minutes: pass the duration of the chosen service, from find_service.';

/**
 * One POST to the web for a calendar / CRM tool, classified (src/tool-outcome.ts):
 * a 2xx JSON answer (the tool checks its success shape), an allow-listed 4xx
 * (REFUSED, its body unchanged), or NOT_KNOWN with its kind. Never throws.
 */
const makeCall =
  (ctx: ToolContext) =>
  (path: string, body: unknown): Promise<WebOutcome> => {
    // Tenant routing: x-tenant-phone (SIP), else x-tenant-user-id (web live
    // test). One of them must be present for the web to pick the account's
    // calendar. x-internal-secret + Content-Type are set by webPost. The
    // dialed number is read LIVE at each request (late SIP attributes).
    const dialedPhone = ctx.getDialedPhone?.() || ctx.dialedPhone;
    const headers: Record<string, string> = {};
    if (dialedPhone) {
      headers['x-tenant-phone'] = dialedPhone;
    } else if (ctx.tenantUserId) {
      headers['x-tenant-user-id'] = ctx.tenantUserId;
    }
    return webOutcome(path, body, {
      headers,
      timeoutMs: 10_000,
      // The worker→web round-trip (network + web + the calendar call on the
      // server), paired with the web's `google_events_list_latency` log.
      onStatus: (status, ms) => console.log(`[calendar-latency] ${path} → ${status} ${ms}ms`),
      // A 4xx that carries a reason (`{ error: string, ... }`) and is
      // allow-listed (see speakableRefusal) is an answer for the model (place
      // closed that day, slot taken, invalid date): handed back so the tool's
      // own branches run. Anything else is NOT_KNOWN. The log carries the
      // status + a code, never the body (it can name a number).
      refusal: (status, text) => {
        const reasoned = parseReasoned4xx(status, text);
        if (!reasoned) return null;
        console.log(`[calendar] refused ${status} ${refusalLogCode(reasoned)}`);
        return speakableRefusal(reasoned);
      },
    });
  };

/** Our code for a non-2xx web answer that is not an allow-listed refusal (logs only). */
export const webFailureCode = (status: number): string =>
  status === 401 ? 'web_unauthorized' : status >= 500 ? 'web_5xx' : 'web_unreadable_4xx';

/**
 * A log text for such an answer: path, status, our code, and the body excerpt
 * passed through scrubLogExcerpt (secrets + e-mails + phone numbers masked,
 * capped). No tool throws it any more (each tool returns its NOT_KNOWN
 * instruction); kept for log tooling and tests/tool-error-sanitizer.
 */
export const webFailureMessage = (path: string, status: number, body: string): string =>
  `${path} → HTTP ${status} code=${webFailureCode(status)} : ${scrubLogExcerpt(body)}`;

/** Parsed body of a 4xx (except 401) whose JSON has a string `error` field,
 *  else null. Never throws. */
export const parseReasoned4xx = (
  status: number,
  text: string,
): ({ error: string } & Record<string, unknown>) | null => {
  if (status < 400 || status >= 500 || status === 401) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const error = (body as Record<string, unknown>)['error'];
  if (typeof error !== 'string') return null;
  return body as { error: string } & Record<string, unknown>;
};

/** What the pure refusal formatters return for a refusal with nothing
 *  speakable: an internal sentinel, not a sentence. The tools never return
 *  it: they turn it into their NOT_KNOWN instruction (src/tool-outcome.ts).
 *  A conversion forgotten somewhere would hand the model this token, never
 *  a French sentence it could say (tests/tool-outcome-event.test.ts guards
 *  that no tool output holds it). */
export const NEUTRAL_REFUSAL = '[[neutral-refusal]]';
/** Legacy code for a refusal that is not allowlisted (the formatters still map it to NEUTRAL_REFUSAL). */
export const NEUTRAL_REFUSAL_CODE = '__neutral_refusal__';

/** A run of 7+ digits looks like a phone number: never spoken. */
const DIGIT_RUN = /\d{7,}/;

/** The ONLY refusals whose wording may reach the model: the ones the caller
 *  can act on. Matched on the web's `error` field (a code, or the French
 *  text the web routes send for invalid / past dates). Everything else
 *  (tenant unknown, calendar not connected, missing fields, unknown codes)
 *  is neutral by default. The web has no 4xx for "appointment not found"
 *  today (find answers 200 with no events), so nothing is listed for it. */
export const SPEAKABLE_REFUSALS: readonly { name: string; test: (error: string) => boolean }[] = [
  { name: 'slot_conflict', test: (e) => e === 'slot_conflict' },
  // G1 per-place opening hours: the web sends a speakable `message` in the
  // account's language (no code, no id, no phone number).
  { name: 'unknown_location', test: (e) => e === 'unknown_location' },
  { name: 'location_required', test: (e) => e === 'location_required' },
  { name: 'outside_hours', test: (e) => e === 'outside_hours' },
  { name: 'closed_day', test: (e) => e === 'closed_day' },
  // find: no number, or not a whole one (the web's `message` asks for it).
  { name: 'phone_incomplete', test: (e) => e === 'phone_incomplete' || e === 'Téléphone requis' },
  // lib/iso-date invalidDateError + lib/booking-request: "date invalide : …"
  { name: 'invalid_date', test: (e) => /^date invalide : /i.test(e) },
  // book / reschedule: "Date/heure invalide : …"
  { name: 'invalid_datetime', test: (e) => /^Date\/heure invalide : /.test(e) },
  // book / reschedule: "Le créneau … est déjà passé. …"
  { name: 'past_slot', test: (e) => /^Le créneau .* est déjà passé\./.test(e) },
  // lib/booking-request (book): "Heure invalide : … (format attendu HH:MM, …)"
  { name: 'invalid_time', test: (e) => /^Heure invalide : /.test(e) },
  // lib/booking-request (book): "Durée invalide : … (minutes, entier entre …)"
  { name: 'invalid_duration', test: (e) => /^Durée invalide : /.test(e) },
];

/** The body itself when its refusal is allowlisted and nothing in it holds a
 *  7+ digit run, else null (the caller then speaks the neutral text). */
export const speakableRefusal = <B extends { error: string }>(body: B): B | null => {
  if (!SPEAKABLE_REFUSALS.some((r) => r.test(body.error))) return null;
  if (DIGIT_RUN.test(JSON.stringify(body))) return null;
  return body;
};

/** Log-safe code for a refusal: the allowlist name, a known internal case,
 *  a code-shaped `error`, else "unrecognized". Never the message text. */
export const refusalLogCode = (body: { error: string }): string => {
  const e = body.error;
  const listed = SPEAKABLE_REFUSALS.find((r) => r.test(e));
  if (listed) return listed.name;
  if (/^Tenant inconnu/i.test(e)) return 'tenant_unknown';
  if (/Google Calendar non connecté/i.test(e)) return 'calendar_not_connected';
  if (/Google Sheet non connecté/i.test(e)) return 'sheet_not_connected';
  if (/^[a-z][a-z0-9_]{0,63}$/.test(e) && !/\d{3,}/.test(e)) return e;
  return 'unrecognized';
};

/** A bare code (`slot_conflict`, `closed_day`, ...): never spoken. */
const CODE_SHAPED = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/i;

/** The web's `error` itself may be spoken only when it is an allowlisted
 *  wording (prose such as "date invalide : ..."), never a bare code, and
 *  holds no 7+ digit run. */
const speakableErrorText = (error: unknown): error is string =>
  typeof error === 'string' &&
  !CODE_SHAPED.test(error) &&
  !DIGIT_RUN.test(error) &&
  SPEAKABLE_REFUSALS.some((r) => r.test(error));

/** The neutral text for a refusal with nothing speakable; the code goes to
 *  the log line only, never to the model. */
const neutralFor = (error: unknown): string => {
  const code = typeof error === 'string' ? refusalLogCode({ error }) : 'unrecognized';
  console.log(`[calendar] unspeakable refusal ${code}`);
  return NEUTRAL_REFUSAL;
};

/** Short text for a web refusal a tool has no dedicated branch for: the
 *  neutral text for a non-allowlisted refusal, else the web's `message`
 *  when it is a string, else the error itself only when it is an allowlisted
 *  wording (≤ 200 chars); a bare code or anything else is the neutral text,
 *  with the code in the log. */
export const formatRefusal = (data: { error?: unknown; message?: unknown }): string => {
  if (data.error === NEUTRAL_REFUSAL_CODE) return NEUTRAL_REFUSAL;
  if (typeof data.message === 'string' && data.message.trim()) {
    const text = `Impossible : ${data.message.slice(0, 200)}`;
    return DIGIT_RUN.test(text) ? NEUTRAL_REFUSAL : text;
  }
  if (!speakableErrorText(data.error)) return neutralFor(data.error);
  return `Impossible : ${data.error.slice(0, 200)}`;
};


/** Cancel / reschedule with an id find_appointment did not return in this call: no request. */
export const FIND_FIRST =
  "Impossible : cherche d'abord le rendez-vous avec find_appointment dans cet appel, puis utilise l'eventId renvoyé.";

/** The web's place / opening-hours refusal codes (G1). */
export const PLACE_REFUSAL_CODES: readonly string[] = [
  'unknown_location',
  'location_required',
  'outside_hours',
  'closed_day',
];

/** What the model hears for a place / opening-hours refusal: the web's
 *  `message` verbatim (it is already a sentence for the caller). Without a
 *  usable message (absent, empty, or holding a 7+ digit run): the neutral
 *  text, NEVER the code. Null for any other body. */
export const placeRefusalText = (data: { error?: unknown; message?: unknown }): string | null => {
  if (typeof data.error !== 'string' || !PLACE_REFUSAL_CODES.includes(data.error)) return null;
  const message = typeof data.message === 'string' ? data.message.trim() : '';
  return message && !DIGIT_RUN.test(message) ? message : neutralFor(data.error);
};

type SuggestedDate = { date: string; weekday: string };

/** Each date read back ("mardi 8 décembre 2026 (2026-12-08)"); one that
 *  cannot be keeps the web's "<weekday> <date>". */
const formatSuggested = (suggested: SuggestedDate[] | undefined, readback: DateReadback): string =>
  suggested && suggested.length > 0
    ? suggested.map((d) => readback.day(d.date) ?? `${d.weekday} ${d.date}`).join(', ')
    : '';

/** /api/calendar/list-dates response. `requested_date` / `requested_date_open`
 *  only come from a web that treats `after` as inclusive; an older web omits
 *  them. */
export interface ListDatesResponse {
  /** Legacy web: the weekday centre and its label. */
  center?: string;
  label?: string;
  /** Web that accepts `location`: the place echoed back (null = none). */
  location?: string | null;
  dates: SuggestedDate[];
  error?: string;
  message?: string;
  requested_date?: string;
  requested_date_open?: boolean;
}

/** Tool output for list_available_dates. Without `requested_date_open` the
 *  text is exactly the historical one; with it, a plain sentence about the
 *  asked date comes first so the model can't misread the list. */
export const formatListDates = (data: ListDatesResponse, readback: DateReadback = NO_READBACK): string => {
  if (data.error === NEUTRAL_REFUSAL_CODE) return NEUTRAL_REFUSAL;
  const refused = placeRefusalText(data as { error?: unknown; message?: unknown });
  if (refused) return refused;
  if (data.error) return speakableErrorText(data.error) ? `Erreur : ${data.error}` : neutralFor(data.error);
  const dates = data.dates ?? [];
  const place = data.label || (typeof data.location === 'string' ? data.location : '');
  const at = place ? ` à ${place}` : '';
  const list =
    dates.length === 0
      ? place
        ? `Aucune date trouvée pour ${place}.`
        : 'Aucune date trouvée.'
      : `Prochaines dates ouvertes${at} : ${formatSuggested(dates, readback)}.`;
  if (typeof data.requested_date_open !== 'boolean' || !data.requested_date) return list;
  const asked = dayRef(readback, data.requested_date);
  const verdict = data.requested_date_open
    ? `Le ${asked} est ouvert${at}.`
    : `Le ${asked} n'est pas ouvert${at}.`;
  return `${verdict} ${list}`;
};

/**
 * The web's list-dates cap (its LIST_DATES_MAX). A week range is at most 7
 * days and the web's `after` is INCLUSIVE, so asking for this many dates from
 * the range's first day returns EVERY open date of the range (at most 7 fit
 * in 10), plus later ones that the tool drops. Completeness depends on the
 * web's cap staying >= 7 (the web guards its own constant).
 */
export const LIST_DATES_MAX = 10;

/**
 * Appended to EVERY DONE answer of list_available_dates (plain list, week
 * range, empty included). The web lists a date only when it has at least one
 * free slot, so a missing day may be closed OR fully booked: the tool cannot
 * tell, and the model must not turn "no availability" into "closed".
 */
export const AVAILABILITY_NOT_OPENING =
  'These are the days WITH AVAILABILITY. Do not say the business is closed on the other days: a day not listed may be open and fully booked. ' +
  'Do not explain this to the caller; simply do not say the business is closed.';

/**
 * Tool output for list_available_dates with a week (this_week / next_week),
 * on a well-formed DONE answer: the range in words ONCE, then every available
 * date of the range (dates after its end, or before its start, are dropped),
 * or the empty sentence when none is left; then AVAILABILITY_NOT_OPENING.
 *  - The head is DATA, like the listed dates: the READ-BACK's language
 *    (`readbackLanguage`, the one the dates are read back in).
 *  - The empty sentence is SAID verbatim: the CALLER's language by the
 *    tool-outcome rule (toolLanguage; any other language → the en sentence
 *    plus FAITHFUL_TRANSLATION). A one-day range takes EMPTY_DAY.
 */
export const formatWeekDates = (
  data: ListDatesResponse,
  range: WeekRange,
  readback: DateReadback = NO_READBACK,
  readbackLanguage: unknown = 'fr',
  callerLanguage: unknown = 'fr',
): string => {
  const inRange = (data.dates ?? []).filter((d) => d.date >= range.start && d.date <= range.end);
  const place = data.label || (typeof data.location === 'string' ? data.location : '');
  const head = spokenWeekHead(range.start, range.end, readbackLanguage, place);
  if (inRange.length > 0) return `${head}${formatSuggested(inRange, readback)}. ${AVAILABILITY_NOT_OPENING}`;
  const lang = toolLanguage(callerLanguage);
  const empty = TOOL_SENTENCES[range.start === range.end ? 'EMPTY_DAY' : 'EMPTY_WEEK'][lang ?? 'en'];
  return `${head}${empty} ${AVAILABILITY_NOT_OPENING}${lang === null ? ` ${FAITHFUL_TRANSLATION}` : ''}`;
};

/**
 * A web confirmation (`summary`) with its date read back: in place where the
 * web wrote the ISO date, else appended as "Date : <day> à <time>.". Unchanged when
 * the date cannot be read back.
 */
export const withDayReadBack = (summary: string, readback: DateReadback, iso: string, time: string): string => {
  const read = readback.day(iso);
  if (!read) return summary;
  const said = readBackIn(summary, readback, [iso]);
  return said !== summary ? said : `${summary} Date : ${read} à ${time}.`;
};

/** An event start with its spoken day first ("mardi 8 décembre 2026, <start>"); the start alone when it cannot be. */
const startWithDay = (readback: DateReadback, start: unknown): string => {
  const read = readback.instantDay(start);
  return read ? `${read}, ${String(start)}` : String(start);
};

/** FIRST sentence of every date tool's description: the model states the day
 *  the caller said, it never computes a date. */
export const DAY_SAID_FIRST = 'Indique TOUJOURS dans day_said ce que la personne a dit (le jour), sans calculer de date. ';

/** Tool-description sentence: how to fill day_said / next_said / date. */
export const DAY_HINT =
  ' day_said : "today", "tomorrow", "day_after_tomorrow", "mon"…"sun", ou "explicit_date" si la personne a dit une date précise ; next_said : true si elle a dit « prochain » / "next", sinon false. `date` (YYYY-MM-DD) seulement avec day_said = "explicit_date" ; si elle a aussi dit un jour de la semaine, mets-le dans weekday_said.';

/** list_available_dates' variant: `after`, and "none" when no day was said. */
export const LIST_DAY_HINT =
  ' day_said : "none" si la personne n\'a dit aucun jour, sinon "today", "tomorrow", "day_after_tomorrow", "mon"…"sun", ou "explicit_date" si elle a dit une date précise, "this_week" si elle a dit « cette semaine », "next_week" si elle a dit « la semaine prochaine » (le tool calcule la semaine et renvoie tous ses jours ouverts) ; next_said : true si elle a dit « prochain » / "next", sinon false. `after` (YYYY-MM-DD) avec day_said = "explicit_date" (ou "none" pour chercher à partir d\'une date) ; si elle a aussi dit un jour de la semaine, mets-le dans weekday_said.';

/**
 * The model-facing `day_said` / `next_said` / `weekday_said` parameters.
 * day_said and next_said are REQUIRED in the JSON schema the model receives
 * (non-nullable: an enum string / a boolean, both in `required`). At parse
 * time they accept anything (`.catch` hands the raw value through): a call
 * that misses one must reach execute, where dayForTool refuses it with ONE
 * short sentence, instead of the framework's long zod error.
 */
const daySaidParam = <V extends readonly [string, ...string[]]>(values: V) =>
  z
    .enum(values as unknown as [V[number], ...V[number][]])
    .describe("Le jour que la personne a dit, tel quel (explicit_date = elle a dit une date précise).")
    .catch((c) => c.input as V[number]);
const nextSaidParam = () =>
  z
    .boolean()
    .describe('true si la personne a dit « prochain » / "next" avec un jour de la semaine, sinon false.')
    .catch((c) => c.input as boolean);
const weekdaySaidParam = () => z.enum(WEEKDAY_CODES).nullish().catch(() => undefined);

/** The one-sentence replies of the day resolution (no web call). French,
 *  like every tool text; the dates are read back in the call's language. */
export const DAY_REPLIES = {
  mismatch: (fromDay: string, fromDate: string) =>
    `Le jour dit (${fromDay}) et la date donnée (${fromDate}) ne correspondent pas : demande à la personne laquelle des deux elle veut, puis rappelle le tool avec sa réponse.`,
  ambiguous: (a: string, b: string) =>
    `« Prochain » a deux lectures, ${a} ou ${b} : demande à la personne laquelle des deux elle veut, puis rappelle le tool avec la date choisie.`,
  past: (iso: string) =>
    `Le ${iso} est déjà passé : confirme le jour avec la personne, puis rappelle le tool avec le bon jour.`,
  /** day_said missing / unknown, next_said missing on a weekday, or a date without day_said. */
  resend: "Renvoie l'appel avec day_said (ce que la personne a dit : today, tomorrow, mon…sun ou explicit_date) et next_said.",
  /** list_available_dates' variant (it also takes "none"). */
  resendList: "Renvoie l'appel avec day_said (ce qui a été dit : none, today, mon…sun, explicit_date, this_week, next_week) et next_said.",
  /** day_said = explicit_date without a date. */
  explicitWithoutDate: 'Avec day_said = explicit_date, renvoie l\'appel avec la date dite (YYYY-MM-DD).',
  unreadable: 'Je n\'ai pas pu lire ce jour : confirme le jour avec la personne, puis rappelle le tool.',
} as const;

/** What a date tool does with the model's day_said / date: the ISO date to
 *  send (the model's own `date` string, untouched, for an explicit date), or
 *  the one sentence to answer with (no web call). */
export type ToolDay = { ok: true; date: string | undefined } | { ok: false; text: string };

export interface DaySaidArgs {
  day_said?: unknown;
  next_said?: unknown;
  weekday_said?: unknown;
  date?: string | null | undefined;
  time?: unknown;
}

const isWeekSaid = (v: unknown): v is WeekSaid => typeof v === 'string' && (WEEK_SAID_VALUES as readonly string[]).includes(v);

const isWeekdayCode = (v: unknown): v is WeekdayCode =>
  typeof v === 'string' && (WEEKDAY_CODES as readonly string[]).includes(v);

/**
 * The day of a date tool call, from what the model says the caller SAID.
 *
 *  - day_said missing / not a known value, or a weekday without a boolean
 *    next_said → DAY_REPLIES.resend (no web call). next_said is ignored on
 *    today / tomorrow / day_after_tomorrow / explicit_date / none.
 *  - a day code (today … sun) → the tool resolves the day ITSELF from
 *    resolveDay({ day, nextWeek: next_said, time }) (the model's date is not
 *    an input). "prochain" with two readings → ambiguous, both dates named,
 *    even when the model's date is one of them. A `date` passed too is only a
 *    cross-check: not exactly the resolved date → mismatch. (Measured live
 *    after #84: on a Tuesday, « jeudi prochain » came with the 17th and the
 *    agreeing date bypassed the ambiguity.)
 *  - explicit_date → `date` required (else explicitWithoutDate); checked by
 *    resolveDay: before today → past; with weekday_said (the weekday the
 *    caller also named) on another weekday → mismatch. Else the model's own
 *    string is sent untouched (a malformed one: the web's own refusal).
 *  - `list` (list_available_dates): "none" too → no date (from today), or
 *    `after` as given (past → past).
 * Stateless: nothing is kept between calls. Call path: never throws; a
 * resolver throw → the given date as is for explicit_date / none, else
 * DAY_REPLIES.unreadable.
 */
export const dayForTool = (
  ctx: Pick<ToolContext, 'now' | 'resolveDay' | 'timeZone'>,
  readback: DateReadback,
  args: DaySaidArgs,
  list = false,
): ToolDay => {
  const resend: ToolDay = { ok: false, text: list ? DAY_REPLIES.resendList : DAY_REPLIES.resend };
  const daySaid = args.day_said;
  const known = (list ? (LIST_DAY_SAID_VALUES as readonly unknown[]) : (DAY_SAID_VALUES as readonly unknown[])).includes(daySaid);
  if (!known) return resend;
  if (isWeekdayCode(daySaid) && typeof args.next_said !== 'boolean') return resend;
  const given = typeof args.date === 'string' && args.date.trim() ? args.date : undefined;
  const takesDate = daySaid === 'explicit_date' || daySaid === 'none';
  if (daySaid === 'explicit_date' && given === undefined) return { ok: false, text: DAY_REPLIES.explicitWithoutDate };
  if (daySaid === 'none' && given === undefined) return { ok: true, date: undefined };
  const say = (iso: string) => readback.day(iso) ?? iso;
  try {
    const now = ctx.now ? ctx.now() : new Date();
    // The zone exactly as the per-call context reads it (cfg.timeZone, absent
    // or invalid → DEFAULT_TIME_ZONE): "today" is the day the model is shown.
    const resolve = ctx.resolveDay ?? defaultResolveDay;
    const zone = callTimeZone(ctx.timeZone);
    if (takesDate) {
      const weekday = daySaid === 'explicit_date' && isWeekdayCode(args.weekday_said) ? args.weekday_said : undefined;
      const r = resolve({ day: weekday, date: given, time: args.time }, now, zone);
      if (r.kind === 'past') return { ok: false, text: DAY_REPLIES.past(say(r.iso)) };
      if (r.kind === 'mismatch') return { ok: false, text: DAY_REPLIES.mismatch(say(r.fromDay), say(r.fromDate)) };
      // Resolved, or a malformed date: the model's own string, as before.
      return { ok: true, date: given };
    }
    // The day alone: the model's date never feeds the resolution.
    const r = resolve({ day: daySaid, nextWeek: args.next_said === true, time: args.time }, now, zone);
    switch (r.kind) {
      case 'resolved':
        // Cross-check only: any date other than the resolved one → mismatch.
        if (given !== undefined && given.trim() !== r.iso) {
          return { ok: false, text: DAY_REPLIES.mismatch(say(r.iso), say(given.trim())) };
        }
        return { ok: true, date: r.iso };
      case 'mismatch':
        return { ok: false, text: DAY_REPLIES.mismatch(say(r.fromDay), say(r.fromDate)) };
      case 'ambiguous':
        return { ok: false, text: DAY_REPLIES.ambiguous(say(r.options[0]), say(r.options[1])) };
      case 'past':
        return { ok: false, text: DAY_REPLIES.past(say(r.iso)) };
      default:
        return { ok: false, text: DAY_REPLIES.unreadable };
    }
  } catch {
    return takesDate ? { ok: true, date: given } : { ok: false, text: DAY_REPLIES.unreadable };
  }
};

/** Every entry is a string. */
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** A suggested date as the web sends it: at least its ISO `date`. */
const isSuggestedDates = (v: unknown): v is SuggestedDate[] =>
  Array.isArray(v) && v.every((d) => typeof asObject(d)?.['date'] === 'string');

export const makeCalendarTools = (ctx: ToolContext) => {
  const call = makeCall(ctx);

  /** The instruction for a NOT_KNOWN outcome, logged with its kind (no body). */
  /** The `tool_outcome` events of THIS call (first DONE per family × access is per call). */
  /** The caller's language for every fixed tool sentence (NOT_KNOWN, week words): the live getter, else cfg's. */
  const callLanguage = (): unknown => (ctx.getLanguage ? ctx.getLanguage() : ctx.language);
  const outcomeEvents = makeToolOutcomeEvents(ctx.sendEvent ?? (() => undefined));
  const notKnown = (tool: NotKnownTool, why: NotKnownKind | 'repeat', status?: number): string => {
    console.log(notKnownLogLine(tool, why, status));
    outcomeEvents.notKnown(tool, why);
    return notKnownText(tool, {
      language: callLanguage(),
      hasOwnerChannel: canPromiseOwnerRecap(ctx.canDeliverOwnerRecap, ctx.hasOwnerChannel),
    });
  };
  /** A refusal text, unless it is the neutral one: then NOT_KNOWN (a 4xx with nothing speakable). */
  const refusalOr = (tool: NotKnownTool, text: string, status?: number): string =>
    text === NEUTRAL_REFUSAL ? notKnown(tool, '4xx', status) : text;
  /** Write intents whose outcome was not known in THIS call (one per call). */
  const intents = makeNotKnownIntents();
  /** The NOT_KNOWN writes of THIS call, sent in the call-end payload. */
  const unconfirmed = ctx.unconfirmedWrites ?? makeUnconfirmedWrites(callTimeZone(ctx.timeZone));

  const places = ctx.places;
  const PLACES = placesSentence(places);
  const PLACE = placeParam(places);
  const REFUSALS_HINT = placeRefusalsHint(places);
  const readback = makeDateReadback(ctx.language, ctx.timeZone);

  const listAvailableDates = llm.tool({
    description:
      DAY_SAID_FIRST +
      "Renvoie les prochaines dates ouvertes — déterministe, source de vérité. À APPELER avant de proposer une date : ne devine JAMAIS quels jours sont ouverts. Quand la personne demande un jour précis (ex. 'demain'), mets-le dans day_said (ex. \"tomorrow\") pour le vérifier : la réponse dit alors en clair « Le <date> est ouvert / n'est pas ouvert ». Ne conclus JAMAIS qu'un jour est fermé sans cette phrase « n'est pas ouvert » OU sans avoir appelé check_availability pour ce jour — une date absente de la liste ne veut PAS dire fermé." +
      LIST_DAY_HINT +
      REFUSALS_HINT +
      PLACES,
    parameters: z.object({
      day_said: daySaidParam(LIST_DAY_SAID_VALUES),
      next_said: nextSaidParam(),
      place: PLACE,
      count: z.number().int().nullish().describe("Combien de prochaines dates retourner (défaut 3, max 10)."),
      after: z.string().nullish().describe("Optionnel : YYYY-MM-DD à partir de laquelle chercher, INCLUSE — passe la date demandée pour la vérifier. Sinon, à partir d'aujourd'hui."),
      weekday_said: weekdaySaidParam(),
    }),
    execute: async ({ day_said, next_said, place, count, after, weekday_said }) => {
      logToolCall('list_available_dates', { place, count, after, day_said, next_said, weekday_said });
      const spot = resolveLocation(places, place);
      if (!spot.ok) return spot.message;
      if (isWeekSaid(day_said)) return listWeek(day_said, spot);
      const asked = dayForTool(ctx, readback, { day_said, next_said, weekday_said, date: after }, true);
      if (!asked.ok) return asked.text;
      // Against a web that predates the `location` shape on list-dates, this
      // answers 400 "center invalide…": not allowlisted, so the model only
      // hears the NOT_KNOWN instruction, never the text.
      const out = await call('/api/calendar/list-dates', {
        ...placeBody(spot),
        count: count ?? 3,
        after: asked.date,
      });
      if (out.kind === 'not_known') return notKnown('list_available_dates', out.why, out.status);
      if (out.kind === 'refused') {
        return refusalOr('list_available_dates', formatListDates(out.body as unknown as ListDatesResponse, readback), out.status);
      }
      // DONE only when `dates` is a list of dated entries (web list-dates route).
      const data = asObject(out.body);
      if (!data || data['error'] !== undefined || !isSuggestedDates(data['dates'])) {
        return notKnown('list_available_dates', 'malformed', out.status);
      }
      outcomeEvents.done('list_available_dates');
      return `${formatListDates(data as unknown as ListDatesResponse, readback)} ${AVAILABILITY_NOT_OPENING}`;
    },
  });

  /**
   * list_available_dates with a week: the tool resolves the range from the
   * account's zone and asks the web for LIST_DATES_MAX dates from the range's
   * first day. `after` is sent EXPLICITLY: it is inclusive, and without it the
   * web starts TOMORROW, which would drop today from "this_week". The model's
   * count, after and weekday_said are ignored: the answer is every open date
   * of the week.
   */
  const listWeek = async (said: WeekSaid, spot: { location: string | null; id: string | null }): Promise<string> => {
    let range: WeekRange;
    try {
      range = weekRange(said, ctx.now ? ctx.now() : new Date(), ctx.timeZone);
    } catch {
      return DAY_REPLIES.unreadable;
    }
    const out = await call('/api/calendar/list-dates', { ...placeBody(spot), count: LIST_DATES_MAX, after: range.start });
    if (out.kind === 'not_known') return notKnown('list_available_dates', out.why, out.status);
    if (out.kind === 'refused') {
      return refusalOr('list_available_dates', formatListDates(out.body as unknown as ListDatesResponse, readback), out.status);
    }
    const data = asObject(out.body);
    if (!data || data['error'] !== undefined || !isSuggestedDates(data['dates'])) {
      return notKnown('list_available_dates', 'malformed', out.status);
    }
    outcomeEvents.done('list_available_dates');
    return formatWeekDates(data as unknown as ListDatesResponse, range, readback, ctx.language, callLanguage());
  };

  const checkAvailability = llm.tool({
    description:
      DAY_SAID_FIRST +
      "Vérifie les créneaux disponibles pour une date précise. PASSE la durée de la prestation choisie (celle de find_service) : un créneau n'est renvoyé que si la prestation ENTIÈRE y tient sans chevauchement. Si l'API renvoie suggested_dates, utilise-les directement. Si tu ne sais pas quelle date proposer, appelle d'abord list_available_dates." +
      DAY_HINT +
      REFUSALS_HINT +
      PLACES,
    parameters: z.object({
      day_said: daySaidParam(DAY_SAID_VALUES),
      next_said: nextSaidParam(),
      date: z.string().nullish().describe("Date au format YYYY-MM-DD (ex: 2026-05-12)."),
      place: PLACE,
      duration: z.number().int().nullish().describe(DURATION_DESCRIPTION),
      weekday_said: weekdaySaidParam(),
      time: z.string().nullish(),
    }),
    execute: async ({ day_said, next_said, date: givenDate, place, duration, weekday_said, time }) => {
      logToolCall('check_availability', { date: givenDate, place, duration, day_said, next_said, weekday_said, time });
      const spot = resolveLocation(places, place);
      if (!spot.ok) return spot.message;
      const asked = dayForTool(ctx, readback, { day_said, next_said, weekday_said, date: givenDate, time });
      if (!asked.ok) return asked.text;
      const date = asked.date as string;
      const out = await call('/api/calendar/availability', {
        date,
        // The `location` key (string or null) puts the web on its new path:
        // lib/booking-place.ts isNewShape is `"location" in body`, on the
        // old web too, so no weekday rule applies. `center` is never sent.
        // A resolved place also carries its `location_id` (G1 web).
        ...placeBody(spot),
        duration: duration ?? 30,
      });
      if (out.kind === 'not_known') return notKnown('check_availability', out.why, out.status);
      if (out.kind === 'refused') {
        // Place unknown / required, closed that day, outside the hours: the
        // web's own sentence, verbatim; any other allow-listed refusal
        // (invalid date, ...) through formatRefusal.
        const text = placeRefusalText(out.body) ?? formatRefusal(out.body);
        return refusalOr('check_availability', text, out.status);
      }
      // DONE only on the route's success shape: the day it checked (equal to
      // the day asked) and `available_slots` a list. Anything else (an empty
      // or partial 200) is NOT_KNOWN: never "no slot" for a day not checked.
      const body = asObject(out.body);
      if (!body || body['error'] !== undefined || body['date'] !== date || !isStringArray(body['available_slots'])) {
        return notKnown('check_availability', 'malformed', out.status);
      }
      outcomeEvents.done('check_availability');
      const data = body as {
        date: string;
        label?: string;
        available_slots: string[];
        reason?: string;
        suggested_dates?: SuggestedDate[];
        location?: string | null;
      };
      if (typeof data.reason !== 'string') delete data.reason;
      if (typeof data.label !== 'string') delete data.label;
      if (!isSuggestedDates(data.suggested_dates)) delete data.suggested_dates;
      // No slots left on this date → server gave us the next valid dates
      // for the SAME center.
      // Every date named below is read back with its weekday (dayRef /
      // readBackIn); when it cannot be, the text is the historical one.
      if (data.reason && data.suggested_dates) {
        return readBackIn(`${data.reason}`, readback, [date], data.suggested_dates);
      }
      const label = data.label || (typeof data.location === 'string' ? data.location : '');
      const day = dayRef(readback, date);
      if (data.reason) {
        const reason = readBackIn(data.reason, readback, [date]);
        return label ? `${reason} Veux-tu un créneau à ${label} le ${day} ?` : reason;
      }
      const slots = data.available_slots;
      if (slots.length === 0) {
        return label ? `Aucun créneau disponible le ${day} à ${label}.` : `Aucun créneau disponible le ${day}.`;
      }
      // The day is read back, then the caller confirms it before booking.
      const confirm = readback.day(date) ? ` ${CONFIRM_DAY_BEFORE_BOOKING}` : '';
      // Legacy web (label): its text. Location shape: the place.
      return label
        ? `Le ${day} (${data.label ? `centre ${label}` : label}), créneaux libres : ${slots.join(', ')}${confirm}`
        : `Le ${day}, créneaux libres : ${slots.join(', ')}${confirm}`;
    },
  });

  const bookAppointment = llm.tool({
    description:
      DAY_SAID_FIRST +
      "Réserve un rendez-vous dans Google Calendar. AVANT d'appeler : prénom, date, heure, prestation, et le lieu si l'entreprise en a plusieurs. Le téléphone est OPTIONNEL — par défaut on prend le numéro de l'appelant (caller ID Twilio). Ne demande JAMAIS le téléphone, sauf s'il faut le récupérer manuellement." +
      DAY_HINT +
      REFUSALS_HINT +
      PLACES,
    parameters: z.object({
      day_said: daySaidParam(DAY_SAID_VALUES),
      next_said: nextSaidParam(),
      name: z.string().describe("Nom complet du client."),
      phone: z
        .string()
        .nullish()
        .describe(
          "Téléphone OPTIONNEL. Laisse vide / null pour utiliser le caller-ID Twilio (recommandé). Ne fournir QUE si la personne t'a dicté un AUTRE numéro (par ex. tel d'un proche).",
        ),
      date: z.string().nullish().describe("Date au format YYYY-MM-DD."),
      time: z.string().describe("Heure au format HH:MM (ex. 14:30)."),
      place: PLACE,
      description: z.string().nullish().describe("Objet du rendez-vous : la prestation choisie."),
      email: z.string().nullish().describe("Email du client (optionnel)."),
      duration: z.number().int().nullish().describe(DURATION_DESCRIPTION),
      weekday_said: weekdaySaidParam(),
    }),
    execute: async ({ day_said, next_said, name, phone, date: givenDate, time, place, description, email, duration, weekday_said }) => {
      logToolCall('book_appointment', { name, phone, date: givenDate, time, place, description, email, duration, day_said, next_said, weekday_said });
      // With several places a booking must name one: ask, send nothing.
      const spot = resolveLocation(places, place, { requireWhenSeveral: true });
      if (!spot.ok) return spot.message;
      const asked = dayForTool(ctx, readback, { day_said, next_said, weekday_said, date: givenDate, time });
      if (!asked.ok) return asked.text;
      const date = asked.date as string;
      // Fallback caller-ID si le LLM ne fournit pas phone. Évite que
      // l'agent demande au client un numéro déjà connu via Twilio.
      const resolvedPhone =
        (phone && phone.trim().length > 0 ? phone : null) ??
        ctx.getCallerPhone?.() ??
        '';
      if (!resolvedPhone) {
        return "Erreur : aucun numéro de téléphone fourni et caller-ID indisponible (numéro masqué). Demande à la personne son numéro pour finaliser la réservation.";
      }
      // No retry in this call: the same booking after a NOT_KNOWN gets the
      // same instruction, with no request (the first may have been made).
      const intent = `${date}|${time}|${duration ?? 30}|${spot.id ?? spot.location ?? ''}`;
      if (intents.has('book_appointment', intent)) return notKnown('book_appointment', 'repeat');
      const unknown = (why: NotKnownKind, status?: number): string => {
        intents.add('book_appointment', intent);
        // The resolved date and the time this tool sent to the web.
        unconfirmed.record('book', intent, { date, time });
        return notKnown('book_appointment', why, status);
      };
      const out = await call('/api/calendar/book', {
        name,
        phone: resolvedPhone,
        date,
        time,
        // Always the `location` key, never `center` (see check_availability).
        ...placeBody(spot),
        description: description ?? undefined,
        email: email ?? undefined,
        duration: duration ?? 30,
      });
      if (out.kind === 'not_known') return unknown(out.why, out.status);
      if (out.kind === 'refused') {
        const data = out.body;
        // Place unknown / required, closed that day, outside the hours:
        // the web's own sentence (it names the next open date / the hours).
        const refused = placeRefusalText(data);
        if (refused) return refused === NEUTRAL_REFUSAL ? unknown('4xx', out.status) : refused;
        // Overlap with an existing booking, refused by the web: its message
        // already lists the free slots (offer them, never the same time again).
        if (data.error === 'slot_conflict') {
          return typeof data['message'] === 'string'
            ? data['message']
            : 'Ce créneau chevauche un rendez-vous existant. Propose une autre heure.';
        }
        const text = formatRefusal(data);
        return text === NEUTRAL_REFUSAL ? unknown('4xx', out.status) : text;
      }
      // DONE only on the route's explicit `success: true`.
      const data = asObject(out.body);
      if (!data || data['success'] !== true) return unknown('malformed', out.status);
      outcomeEvents.done('book_appointment');

      // Auto-save contact au CRM (Sheet) UNIQUEMENT si la feature crm est
      // activée pour ce plan. Non-blocking : log but don't fail the booking.
      // Not a caller-facing tool: it sends no `tool_outcome` event.
      if (ctx.features?.crm !== false) {
        const notes = `RDV ${date} ${time}${description ? ` — ${description}` : ''}`;
        void call('/api/sheets/contact', {
          name,
          phone: resolvedPhone,
          email: email ?? undefined,
          notes,
        })
          .then((r) => {
            // Personal data stays out of the log: no body, no message.
            if (r.kind === 'answer' && asObject(r.body)?.['success'] === true) return;
            if (r.kind === 'refused') return console.error('save_contact (auto) refused by the web');
            if (r.kind === 'not_known' && r.status !== undefined && r.why !== 'malformed') {
              return console.error(
                `save_contact (auto) failed: /api/sheets/contact → HTTP ${r.status} code=${webFailureCode(r.status)}`,
              );
            }
            console.error(`save_contact (auto) failed: ${r.kind === 'not_known' ? r.why : 'malformed'}`);
          })
          .catch(() => console.error('save_contact (auto) failed: thrown'));
      }

      // The confirmation names the booked weekday + date.
      if (typeof data['summary'] !== 'string') {
        return `RDV confirmé le ${dayRef(readback, date)} à ${time} pour ${name}.`;
      }
      return withDayReadBack(data['summary'], readback, date, time);
    },
  });

  const saveContact = llm.tool({
    description:
      "Enregistre un contact dans le CRM (Google Sheet). Le téléphone est OPTIONNEL — par défaut on prend le caller-ID Twilio. Ne demande pas le téléphone à la personne si on l'a déjà via l'appel.",
    parameters: z.object({
      name: z.string().describe("Nom complet."),
      phone: z
        .string()
        .nullish()
        .describe(
          "Téléphone OPTIONNEL. Laisse vide pour utiliser le caller-ID Twilio. Ne fournir que si la personne t'a dicté un autre numéro.",
        ),
      email: z.string().nullish().describe("Email (optionnel)."),
      notes: z.string().nullish().describe("Notes libres."),
    }),
    execute: async ({ name, phone, email, notes }) => {
      logToolCall('save_contact', { name, phone, email, notes });
      const resolvedPhone =
        (phone && phone.trim().length > 0 ? phone : null) ??
        ctx.getCallerPhone?.() ??
        '';
      if (!resolvedPhone) {
        return "Erreur : aucun numéro fourni et caller-ID indisponible. Demande à la personne son numéro.";
      }
      const out = await call('/api/sheets/contact', {
        name,
        phone: resolvedPhone,
        email: email ?? undefined,
        notes: notes ?? undefined,
      });
      if (out.kind === 'not_known') return notKnown('save_contact', out.why, out.status);
      if (out.kind === 'refused') return refusalOr('save_contact', formatRefusal(out.body), out.status);
      // DONE only on the route's explicit `success: true`.
      const data = asObject(out.body);
      if (!data || data['success'] !== true) return notKnown('save_contact', 'malformed', out.status);
      outcomeEvents.done('save_contact');
      return typeof data['message'] === 'string' ? data['message'] : 'Contact enregistré.';
    },
  });

  const findAppointment = llm.tool({
    description:
      "Cherche les rendez-vous d'un client par téléphone. Renvoie une liste avec eventId pour annuler ou déplacer ensuite.",
    parameters: z.object({
      phone: z.string().describe("Numéro de téléphone du client."),
      date: z.string().nullish().describe("Optionnel : limite la recherche à cette date (YYYY-MM-DD). Sinon cherche les 30 prochains jours."),
    }),
    execute: async ({ phone, date }) => {
      logToolCall('find_appointment', { phone, date });
      const out = await call('/api/calendar/find', { phone, date: date ?? undefined });
      if (out.kind === 'not_known') return notKnown('find_appointment', out.why, out.status);
      if (out.kind === 'refused') return refusalOr('find_appointment', formatRefusal(out.body), out.status);
      // DONE only on the route's shape `{ events: [...] }`, each with its
      // eventId; "no appointment" ONLY on an explicit empty list.
      const data = asObject(out.body);
      const raw = data?.['events'];
      if (!data || data['error'] !== undefined || !Array.isArray(raw) || !raw.every((e) => typeof asObject(e)?.['eventId'] === 'string')) {
        return notKnown('find_appointment', 'malformed', out.status);
      }
      outcomeEvents.done('find_appointment');
      const events = raw as { eventId: string; summary?: string; start?: string; end?: string }[];
      // Each event's day / time, for a later cancel of it in this call.
      for (const e of events) unconfirmed.noteFound(e.eventId, e.start);
      if (events.length === 0) return `Aucun rendez-vous trouvé pour ${phone}.`;
      return events
        .map(
          (e, i) =>
            `${i + 1}. ${e.summary ?? 'RDV'} — ${startWithDay(readback, e.start)} (eventId: ${e.eventId})`,
        )
        .join('\n');
    },
  });

  const cancelAppointment = llm.tool({
    description:
      "Annule un rendez-vous en utilisant son eventId (obtenu via find_appointment).",
    parameters: z.object({
      event_id: z.string().describe("Identifiant Google Calendar de l'événement à supprimer."),
    }),
    execute: async ({ event_id }) => {
      logToolCall('cancel_appointment', { event_id });
      if (!unconfirmed.wasFound(event_id)) {
        console.log('[calendar] cancel_appointment before a lookup: not sent');
        return FIND_FIRST;
      }
      // No retry in this call: the same appointment after a NOT_KNOWN gets
      // the same instruction, with no request.
      if (intents.has('cancel_appointment', event_id)) return notKnown('cancel_appointment', 'repeat');
      const unknown = (why: NotKnownKind, status?: number): string => {
        intents.add('cancel_appointment', event_id);
        // Day / time only from this call's find_appointment result for it.
        unconfirmed.record('cancel', event_id, { eventId: event_id, ...unconfirmed.slotOf(event_id) });
        return notKnown('cancel_appointment', why, status);
      };
      const out = await call('/api/calendar/cancel', { eventId: event_id });
      if (out.kind === 'not_known') return unknown(out.why, out.status);
      if (out.kind === 'refused') {
        const text = formatRefusal(out.body);
        return text === NEUTRAL_REFUSAL ? unknown('4xx', out.status) : text;
      }
      // DONE only on the route's explicit `success: true`.
      const data = asObject(out.body);
      if (!data || data['success'] !== true) return unknown('malformed', out.status);
      outcomeEvents.done('cancel_appointment');
      return typeof data['message'] === 'string' ? data['message'] : 'RDV annulé.';
    },
  });

  const rescheduleAppointment = llm.tool({
    description:
      DAY_SAID_FIRST +
      "Déplace un rendez-vous existant à une nouvelle date/heure. Utilise l'eventId de find_appointment. Ne passe place que si la personne change aussi de lieu." +
      DAY_HINT.replace('`date`', '`new_date`') +
      REFUSALS_HINT +
      PLACES,
    parameters: z.object({
      day_said: daySaidParam(DAY_SAID_VALUES),
      next_said: nextSaidParam(),
      event_id: z.string().describe("Identifiant Google Calendar de l'événement."),
      new_date: z.string().nullish().describe("Nouvelle date (YYYY-MM-DD)."),
      new_time: z.string().describe("Nouvelle heure (HH:MM, ex. 14:30)."),
      place: PLACE,
      duration: z.number().int().nullish().describe("Durée en minutes. Si omis, garde la durée actuelle."),
      weekday_said: weekdaySaidParam(),
    }),
    execute: async ({ day_said, next_said, event_id, new_date: givenDate, new_time, place, duration, weekday_said }) => {
      logToolCall('reschedule_appointment', { event_id, new_date: givenDate, new_time, place, duration, day_said, next_said, weekday_said });
      if (!unconfirmed.wasFound(event_id)) {
        console.log('[calendar] reschedule_appointment before a lookup: not sent');
        return FIND_FIRST;
      }
      const spot = resolveLocation(places, place);
      if (!spot.ok) return spot.message;
      const asked = dayForTool(ctx, readback, { day_said, next_said, weekday_said, date: givenDate, time: new_time });
      if (!asked.ok) return asked.text;
      const new_date = asked.date as string;
      // No retry in this call: the same appointment after a NOT_KNOWN gets
      // the same instruction, with no request.
      if (intents.has('reschedule_appointment', event_id)) return notKnown('reschedule_appointment', 'repeat');
      const unknown = (why: NotKnownKind, status?: number): string => {
        intents.add('reschedule_appointment', event_id);
        // The NEW resolved date and time this tool sent to the web.
        unconfirmed.record('move', event_id, { eventId: event_id, date: new_date, time: new_time });
        return notKnown('reschedule_appointment', why, status);
      };
      const out = await call('/api/calendar/reschedule', {
        eventId: event_id,
        newDate: new_date,
        newTime: new_time,
        // Always the `location` key, never `center`; null keeps the place.
        ...placeBody(spot),
        duration: duration ?? undefined,
      });
      if (out.kind === 'not_known') return unknown(out.why, out.status);
      if (out.kind === 'refused') {
        const data = out.body;
        // Place unknown / required, closed that day, outside the hours.
        const refused = placeRefusalText(data);
        if (refused) return refused === NEUTRAL_REFUSAL ? unknown('4xx', out.status) : refused;
        // Overlap refused by the web: its message lists the free slots.
        if (data.error === 'slot_conflict') {
          return typeof data['message'] === 'string'
            ? data['message']
            : 'Ce créneau chevauche un rendez-vous existant. Propose une autre heure.';
        }
        const text = formatRefusal(data);
        return text === NEUTRAL_REFUSAL ? unknown('4xx', out.status) : text;
      }
      // DONE only on the route's explicit `success: true`.
      const data = asObject(out.body);
      if (!data || data['success'] !== true) return unknown('malformed', out.status);
      outcomeEvents.done('reschedule_appointment');
      if (typeof data['summary'] !== 'string') {
        const read = readback.day(new_date);
        return read ? `RDV déplacé au ${read} à ${new_time}.` : 'RDV déplacé.';
      }
      return withDayReadBack(data['summary'], readback, new_date, new_time);
    },
  });

  const takeMessage = llm.tool({
    description:
      "À utiliser quand la personne NE veut PAS prendre de RDV mais veut laisser un message au proprio (ex: 'dis-lui que…', 'peux-tu lui transmettre que…', 'rappelle-moi'). Envoie le message immédiatement par WhatsApp au proprio. Le numéro de la personne est attaché automatiquement (inutile de le passer). Confirme à la personne que le message a été transmis avant de raccrocher.",
    parameters: z.object({
      message: z.string().describe("Message complet à transmettre au proprio, formulé clairement (français/hébreu, peu importe — le proprio comprend les deux)."),
      caller_name: z
        .string()
        .nullish()
        .describe("Prénom de la personne si elle l'a donné. Optionnel."),
    }),
    execute: async ({ message, caller_name }) => {
      const phone = ctx.getCallerPhone?.() ?? '';
      const out = await call('/api/whatsapp/notify', {
        message,
        callerName: caller_name ?? undefined,
        callerPhone: phone || undefined,
      });
      if (out.kind !== 'answer' || asObject(out.body)?.['ok'] !== true) return 'Erreur WhatsApp : inconnue';
      return `Message transmis au proprio par WhatsApp.${phone ? ` Numéro de la personne joint : ${phone}.` : ''}`;
    },
  });

  // take_message retiré du toolset 2026-05-13. Le tool causait un bug
  // SDK ("expected only one message generation") quand le LLM combinait
  // filler audio + tool call → l'agent stallait silencieusement. Les
  // messages sont désormais transmis post-call via le summary
  // for_owner généré par /api/calls/end (déjà envoyé en WhatsApp au
  // proprio, contient toute la conversation structurée). Le persona doit
  // dire "je transmets ton message" puis end_call — aucun tool mid-call.
  // La fonction takeMessage et l'endpoint /api/whatsapp/notify restent
  // dispo dans le code au cas où on les ressuscite.
  void takeMessage; // marqué utilisé pour ESLint, sans l'enregistrer comme tool
  const calendarEnabled = ctx.features?.calendar !== false;
  const crmEnabled = ctx.features?.crm !== false;
  return {
    ...(calendarEnabled
      ? {
          list_available_dates: listAvailableDates,
          check_availability: checkAvailability,
          book_appointment: bookAppointment,
          find_appointment: findAppointment,
          cancel_appointment: cancelAppointment,
          reschedule_appointment: rescheduleAppointment,
        }
      : {}),
    ...(crmEnabled ? { save_contact: saveContact } : {}),
  };
};
