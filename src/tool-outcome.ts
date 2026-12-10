/**
 * One vocabulary for the outcome of a tool's call to the web app.
 *
 *   - DONE      the route's explicit success shape (checked by each tool);
 *   - REFUSED   an allow-listed 4xx with a written reason (tools/calendar.ts
 *               SPEAKABLE_REFUSALS), handed back unchanged;
 *   - NOT_KNOWN everything else: a thrown fetch, our timeout, a 5xx, a 401, a
 *               4xx that is not allow-listed, a non-JSON body, an empty /
 *               partial / unknown 200.
 *
 * On NOT_KNOWN the tool returns a fixed instruction (notKnownText): one fixed
 * sentence in the call's language, then the next step chosen by a fact about
 * the account (can the owner recap carry the request?), then what the
 * model must not say. The wrapper is in English, like every other fixed
 * instruction the model gets (src/client-agent.ts toolResultText).
 *
 * Logs: the outcome and its kind only, never a body or caller data.
 */

import { webPost } from './web-api.js';

/** Why the outcome is not known (logs only, never the model). */
export type NotKnownKind = 'thrown' | 'timeout' | '5xx' | '401' | '4xx' | 'malformed';

/** What one web call came back as, before the tool checks its success shape. */
export type WebOutcome =
  /** A 2xx with a JSON body: the tool decides DONE or NOT_KNOWN from its shape. */
  | { kind: 'answer'; status: number; body: unknown }
  /** An allow-listed 4xx: the parsed body, unchanged. */
  | { kind: 'refused'; status: number; body: { error: string } & Record<string, unknown> }
  | { kind: 'not_known'; why: NotKnownKind; status?: number };

/** The kind of a non-2xx status that is not a REFUSED answer. */
export const statusKind = (status: number): NotKnownKind =>
  status === 401 ? '401' : status >= 500 ? '5xx' : '4xx';

/** A thrown fetch: our timeout (AbortSignal.timeout) / an abort, or anything else. */
export const thrownKind = (e: unknown): NotKnownKind => {
  const name = e && typeof e === 'object' ? (e as { name?: unknown }).name : undefined;
  return name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'thrown';
};

export interface WebOutcomeOpts {
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** A non-2xx body the caller may hand back as REFUSED (allow-listed), else null. */
  refusal?: (status: number, text: string) => ({ error: string } & Record<string, unknown>) | null;
  /** Called once per answered request (status + round-trip), for latency logs. */
  onStatus?: (status: number, ms: number) => void;
  /** The poster (tests may pass a fake). Default: src/web-api webPost. */
  post?: typeof webPost;
}

/** POSTs to the web and classifies the answer. Never throws. */
export async function webOutcome(path: string, body: unknown, opts: WebOutcomeOpts = {}): Promise<WebOutcome> {
  const post = opts.post ?? webPost;
  let res: Response;
  const t0 = Date.now();
  try {
    res = await post(path, body, { headers: opts.headers ?? {}, timeoutMs: opts.timeoutMs ?? 10_000 });
  } catch (e) {
    return { kind: 'not_known', why: thrownKind(e) };
  }
  opts.onStatus?.(res.status, Date.now() - t0);
  let text: string;
  try {
    text = await res.text();
  } catch (e) {
    return { kind: 'not_known', why: thrownKind(e), status: res.status };
  }
  if (!res.ok) {
    const refused = opts.refusal?.(res.status, text) ?? null;
    if (refused) return { kind: 'refused', status: res.status, body: refused };
    return { kind: 'not_known', why: statusKind(res.status), status: res.status };
  }
  try {
    return { kind: 'answer', status: res.status, body: JSON.parse(text) as unknown };
  } catch {
    return { kind: 'not_known', why: 'malformed', status: res.status };
  }
}

/** A JSON object (not null, not an array), else null. */
export const asObject = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

// ---- the fixed sentences (fr / en / he) ----

export type ToolLanguage = 'fr' | 'en' | 'he';

export const TOOL_SENTENCES = {
  R: {
    fr: "Je n'arrive pas à consulter l'agenda pour le moment.",
    en: "I can't check the calendar right now.",
    he: 'כרגע אין לי גישה ליומן.',
  },
  W_BOOK: {
    fr: 'Je ne peux pas vous confirmer ce rendez-vous pour le moment.',
    en: "I can't confirm this appointment right now.",
    he: 'כרגע אין באפשרותי לאשר את התור הזה.',
  },
  W_CANCEL: {
    fr: 'Je ne peux pas vous confirmer cette annulation pour le moment.',
    en: "I can't confirm this cancellation right now.",
    he: 'כרגע אין באפשרותי לאשר את הביטול הזה.',
  },
  W_MOVE: {
    fr: 'Je ne peux pas vous confirmer ce changement pour le moment.',
    en: "I can't confirm this change right now.",
    he: 'כרגע אין באפשרותי לאשר את השינוי הזה.',
  },
  ORDER: {
    fr: "Je n'ai pas pu enregistrer votre commande.",
    en: "I couldn't record your order.",
    he: 'לא הצלחתי לרשום את ההזמנה שלכם.',
  },
  TRANSFER: {
    fr: "Je n'ai pas réussi à vous mettre en relation.",
    en: "I wasn't able to put you through.",
    he: 'לא הצלחתי להעביר את השיחה.',
  },
  /** Said BEFORE the REFER (src/transfer-flow.ts): an attempt, not a claim. */
  TRANSFER_ANNOUNCE: {
    fr: "Je vous mets en relation avec l'équipe, un instant.",
    en: "I'm putting you through to the team, one moment.",
    he: 'אעביר אתכם לצוות, רגע אחד.',
  },
  NEXT_WITH_CHANNEL: {
    fr: "Je transmets votre demande à l'équipe, qui vous rappellera.",
    en: "I'll pass your request on to the team, and they'll call you back.",
    he: 'אעביר את הבקשה שלכם לצוות, והם יחזרו אליכם.',
  },
  NEXT_WITHOUT: {
    fr: 'Je vous invite à rappeler un peu plus tard.',
    en: 'Please call back a little later.',
    he: 'אתם מוזמנים להתקשר שוב קצת מאוחר יותר.',
  },
} as const satisfies Record<string, Record<ToolLanguage, string>>;

/**
 * list_available_dates with a week (this_week / next_week): the words around
 * the range (its dates come from src/per-call-context.ts spokenIsoRange, the read-back's own formatter), the
 * place, the separator before the dates, and the sentence for a week with no
 * open day. Here, next to TOOL_SENTENCES, so the SAME language rule applies
 * (toolLanguage: fr / en / he, any other language → the en words plus
 * FAITHFUL_TRANSLATION) and every fixed caller-facing wording sits in one module.
 */
export const WEEK_WORDS: Record<
  ToolLanguage,
  {
    range: (start: string, end: string) => string;
    single: (day: string) => string;
    at: (place: string) => string;
    colon: string;
    empty: string;
  }
> = {
  fr: {
    range: (a, b) => `Semaine du ${a} au ${b}`,
    single: (d) => `Le ${d}`,
    at: (p) => ` à ${p}`,
    colon: ' : ',
    empty: 'Aucun jour disponible cette semaine-là.',
  },
  en: {
    range: (a, b) => `Week from ${a} to ${b}`,
    single: (d) => `On ${d}`,
    at: (p) => ` at ${p}`,
    colon: ': ',
    empty: 'No available days that week.',
  },
  he: {
    range: (a, b) => `שבוע מ${a}, עד ${b}`,
    single: (d) => `ב${d}`,
    at: (p) => ` ב-${p}`,
    colon: ': ',
    empty: 'אין ימים פנויים באותו שבוע.',
  },
};

/** Added after the English sentences when the call is in another language. */
export const FAITHFUL_TRANSLATION = 'Say this, faithfully, in the language you are speaking; add nothing.';

/** The tools that answer NOT_KNOWN with a fixed instruction. */
export type NotKnownTool =
  | 'check_availability'
  | 'list_available_dates'
  | 'find_appointment'
  | 'book_appointment'
  | 'cancel_appointment'
  | 'reschedule_appointment'
  | 'save_contact'
  | 'record_order';

const WRITE_RULE = 'Do not say it is done and do not say it failed. Do not try again in this call.';

const NOT_KNOWN_PLAN: Record<NotKnownTool, { sentence: keyof typeof TOOL_SENTENCES | null; rule: string }> = {
  check_availability: { sentence: 'R', rule: 'Do not say there are no slots or no open dates.' },
  list_available_dates: { sentence: 'R', rule: 'Do not say there are no slots or no open dates.' },
  find_appointment: { sentence: 'R', rule: 'Do not say there is no appointment.' },
  book_appointment: { sentence: 'W_BOOK', rule: WRITE_RULE },
  cancel_appointment: { sentence: 'W_CANCEL', rule: WRITE_RULE },
  reschedule_appointment: { sentence: 'W_MOVE', rule: WRITE_RULE },
  save_contact: { sentence: null, rule: 'Do not say the details were saved.' },
  record_order: { sentence: 'ORDER', rule: 'Do not promise to try again.' },
};

/**
 * The call's language for the fixed sentences: fr / en / he as such (a
 * region suffix is ignored), absent / empty → fr (the default of
 * src/caller-turn.ts callerLanguageOf), anything else → null (the English
 * sentence plus FAITHFUL_TRANSLATION).
 */
export const toolLanguage = (raw: unknown): ToolLanguage | null => {
  const code = typeof raw === 'string' ? raw.trim().toLowerCase().split(/[-_]/)[0] ?? '' : '';
  if (code === '') return 'fr';
  return code === 'fr' || code === 'en' || code === 'he' ? code : null;
};

/** The per-call facts the NOT_KNOWN instruction depends on. */
export interface NotKnownFacts {
  /** The call's language (see toolLanguage). */
  language: unknown;
  /** True only when the owner recap can carry the request: NEXT-WITH-CHANNEL
   *  (src/owner-channel.ts canPromiseOwnerRecap: canDeliverOwnerRecap, else
   *  the hasOwnerChannel reading). */
  hasOwnerChannel: boolean;
}

/** The instruction the model gets when a tool's outcome is not known. Pure. */
export const notKnownText = (tool: NotKnownTool, facts: NotKnownFacts): string => {
  const plan = NOT_KNOWN_PLAN[tool];
  if (plan.sentence === null) return plan.rule;
  const lang = toolLanguage(facts.language);
  const say = TOOL_SENTENCES[plan.sentence][lang ?? 'en'];
  const next = TOOL_SENTENCES[facts.hasOwnerChannel ? 'NEXT_WITH_CHANNEL' : 'NEXT_WITHOUT'][lang ?? 'en'];
  const parts = [`Say exactly: «${say}»`, `Then say: «${next}»`, plan.rule];
  if (lang === null) parts.push(FAITHFUL_TRANSLATION);
  return parts.join(' ');
};

/** The one log line for a NOT_KNOWN outcome: tool, kind, status. No body. */
export const notKnownLogLine = (tool: NotKnownTool, why: NotKnownKind | 'repeat', status?: number): string =>
  `[tool-outcome] ${tool} not_known ${why}${status !== undefined ? ` status=${status}` : ''}`;

/**
 * Per-call memory of the write intents whose outcome was not known: the same
 * intent again in the same call gets the same instruction, without a request.
 * One instance per call (built with the call's tools), never module-global.
 */
export const makeNotKnownIntents = () => {
  const seen = new Set<string>();
  return {
    has: (tool: NotKnownTool, intent: string): boolean => seen.has(`${tool}\u0000${intent}`),
    add: (tool: NotKnownTool, intent: string): void => void seen.add(`${tool}\u0000${intent}`),
  };
};

// ---- the `tool_outcome` remote event ----

/** The tool's family and access, as the event names them. */
export type ToolFamily = 'calendar' | 'contacts' | 'orders';
export type ToolAccess = 'read' | 'write';

export const TOOL_FAMILY: Record<NotKnownTool, { family: ToolFamily; access: ToolAccess }> = {
  check_availability: { family: 'calendar', access: 'read' },
  list_available_dates: { family: 'calendar', access: 'read' },
  find_appointment: { family: 'calendar', access: 'read' },
  book_appointment: { family: 'calendar', access: 'write' },
  cancel_appointment: { family: 'calendar', access: 'write' },
  reschedule_appointment: { family: 'calendar', access: 'write' },
  save_contact: { family: 'contacts', access: 'write' },
  record_order: { family: 'orders', access: 'write' },
};

/** The closed set of kinds a not_known event may carry. */
export const TOOL_EVENT_KINDS = ['thrown', 'timeout', 'abort', '5xx', '401', '4xx', 'malformed', 'repeat'] as const;
export type ToolEventKind = (typeof TOOL_EVENT_KINDS)[number];

/** Any value outside the closed set is reported as 'thrown'. */
export const toolEventKind = (why: unknown): ToolEventKind =>
  (TOOL_EVENT_KINDS as readonly unknown[]).includes(why) ? (why as ToolEventKind) : 'thrown';

/** The metadata of one event: these keys only, no caller data. */
export type ToolOutcomeMetadata = {
  family: ToolFamily;
  access: ToolAccess;
  outcome: 'not_known' | 'done';
  kind?: ToolEventKind;
};

/** The remote-log signature (src/remote-log.ts remoteLog); tests pass a stub. */
export type ToolEventSink = (
  source: string,
  event: string,
  message: string,
  level: 'info' | 'warn',
  metadata: Record<string, unknown>,
) => unknown;

/**
 * Per-call reporter of the `tool_outcome` event: every NOT_KNOWN, and the
 * first DONE of each family × access in the call (at most one read-done and
 * one write-done per family: the web clears a write incident only on a done
 * write, so a done read must not use up the call's done event). One instance per call (built with
 * the call's tools), never module-global. REFUSED sends nothing.
 *
 * Fire-and-forget: the sink is never awaited, a synchronous throw and a
 * rejection are swallowed, so a failing or hanging sink cannot change or
 * delay what the tool returns. The message is fixed English text; the
 * metadata holds the family, access, outcome and kind only.
 */
export const makeToolOutcomeEvents = (send: ToolEventSink) => {
  const doneSeen = new Set<`${ToolFamily}:${ToolAccess}`>();
  const fire = (message: string, level: 'info' | 'warn', metadata: ToolOutcomeMetadata): void => {
    try {
      const p = send('agent', 'tool_outcome', message, level, metadata);
      if (p && typeof (p as PromiseLike<unknown>).then === 'function') {
        (p as PromiseLike<unknown>).then(undefined, () => undefined);
      }
    } catch {
      // best-effort: the event never affects the tool
    }
  };
  return {
    notKnown: (tool: NotKnownTool, why: unknown): void => {
      const { family, access } = TOOL_FAMILY[tool];
      fire(`${family} ${access} tool: outcome not known`, 'warn', {
        family,
        access,
        outcome: 'not_known',
        kind: toolEventKind(why),
      });
    },
    done: (tool: NotKnownTool): void => {
      const { family, access } = TOOL_FAMILY[tool];
      if (doneSeen.has(`${family}:${access}`)) return;
      doneSeen.add(`${family}:${access}`);
      fire(`${family} ${access} tool: done (first in this call)`, 'info', { family, access, outcome: 'done' });
    },
  };
};
export type ToolOutcomeEvents = ReturnType<typeof makeToolOutcomeEvents>;
