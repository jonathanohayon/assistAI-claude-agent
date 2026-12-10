/**
 * Assemblage du contexte per-call injecté en chatCtx au début de chaque
 * appel : date/heure dans le fuseau de l'appel (Asia/Jerusalem par défaut) + hint du numéro de l'appelant, substitués
 * dans le template per-plan édité depuis `/admin`
 * (`cfg.perCallContextTemplate`) ou dans le fallback hardcodé ci-dessous.
 *
 * Extrait verbatim de agent.ts (refactor lisibilité 2026-06) — aucune
 * logique modifiée.
 */

/**
 * The zone every date of a call is in when the account has none: every
 * account today (the web sends `timeZone` only when an admin set one).
 */
export const DEFAULT_TIME_ZONE = 'Asia/Jerusalem';

/**
 * Placeholder for the call's zone name in the per-call context template (the
 * web's default writes it in the "CONTEXTE TEMPOREL" and "Fuseau de
 * référence" lines). Replaced everywhere by the call's zone, default
 * included. The literal `Asia/Jerusalem` of older stored templates is still
 * rewritten for a non-default zone.
 */
export const TIME_ZONE_PLACEHOLDER = '{timeZone}';

/**
 * The call's time zone from the untrusted session-config value: an IANA name
 * Intl accepts, as Intl canonicalises it. Absent, empty, not a string or
 * rejected by Intl → DEFAULT_TIME_ZONE. Never throws (call path).
 */
export function callTimeZone(raw: unknown): string {
  return validTimeZone(raw) ?? DEFAULT_TIME_ZONE;
}

/** The canonical name of an IANA zone Intl accepts, null for anything else. Never throws. */
export function validTimeZone(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: raw.trim() }).resolvedOptions().timeZone;
    return typeof resolved === 'string' && resolved ? resolved : null;
  } catch {
    return null;
  }
}

/** `YYYY-MM-DD` of `d` in `timeZone`. */
function isoDateIn(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/**
 * Current date / time in the call's zone, injected so the LLM resolves
 * relative dates ("demain", "lundi prochain"). Without it the realtime model
 * has no clock and hallucinates or asks. The date is long French for a
 * natural reading.
 */
function nowInZone(d: Date, timeZone: string): { dateFr: string; time: string; isoDate: string } {
  const dateFr = new Intl.DateTimeFormat('fr-FR', {
    timeZone,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(d);
  const time = new Intl.DateTimeFormat('fr-FR', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
  const isoDate = isoDateIn(d, timeZone);
  return { dateFr, time, isoDate };
}

/**
 * TEMPORARY shim (remove it once the stored per-call context templates have
 * been edited in admin so that none holds either sentence below; trigger:
 * the VP's admin edit of the stored templates, after the web default PR).
 *
 * The two known wordings of the template line that told the model to compute
 * the YYYY-MM-DD date itself (the web default / stored templates, and this
 * worker's former default copy), byte for byte. Since the calendar tools take
 * the day the caller said (`day_said`, required) and compute the date, each
 * is replaced at render time by DAY_SAID_SENTENCE, as is DAY_PARAM_SENTENCE
 * (the previous replacement, which named the former optional `day`; a
 * template may hold it). Exact-sentence match only: a template holding none
 * of them (or an edited variant) renders unchanged. Silent: no log line, no
 * event.
 */
export const COMPUTE_DATE_SENTENCES: readonly string[] = [
  "Quand ton interlocuteur dit \"demain\", \"lundi prochain\", \"dans 2 semaines\", etc. → calcule la date YYYY-MM-DD à partir d'aujourd'hui ci-dessus AVANT d'appeler un tool. Ne demande JAMAIS la date complète, ce serait étrange (\"c'est quel jour aujourd'hui ?\").",
  "Quand la personne qui appelle dit \"demain\", \"lundi prochain\", \"dans 2 semaines\", etc. → calcule la date YYYY-MM-DD à partir d'aujourd'hui ci-dessus AVANT d'appeler un tool. Ne demande JAMAIS la date complète à la personne qui appelle, ce serait étrange (\"c'est quel jour aujourd'hui ?\").",
];

/** The previous replacement line (the optional `day` parameter): replaced too. */
export const DAY_PARAM_SENTENCE =
  "Pour un jour dit par la personne (aujourd'hui, demain, un jour de la semaine), passe `day` au tool au lieu de calculer une date ; ne passe `date` que si la personne a dit une date précise. Ne demande JAMAIS la date complète, ce serait étrange (\"c'est quel jour aujourd'hui ?\").";

/** Every sentence the shim replaces, byte for byte. */
export const REPLACED_DATE_SENTENCES: readonly string[] = [...COMPUTE_DATE_SENTENCES, DAY_PARAM_SENTENCE];

/** What replaces each REPLACED_DATE_SENTENCES sentence (also this worker's default line, and the web default line to copy). */
export const DAY_SAID_SENTENCE =
  "Pour un jour dit par la personne, indique dans day_said ce que la personne a dit (today, tomorrow, day_after_tomorrow, mon…sun ; next_said = true si elle a dit « prochain ») au lieu de calculer une date ; ne passe `date` qu'avec day_said = explicit_date, quand la personne a dit une date précise. Ne demande JAMAIS la date complète, ce serait étrange (\"c'est quel jour aujourd'hui ?\").";

/** The template with each REPLACED_DATE_SENTENCES sentence replaced (see the shim note above). */
export function withDaySaidSentence(template: string): string {
  let out = template;
  for (const old of REPLACED_DATE_SENTENCES) out = out.replaceAll(old, () => DAY_SAID_SENTENCE);
  return out;
}

// Fallback hardcodé si le web ne renvoie pas perCallContextTemplate
// (ex. version /api/agent/config trop ancienne). Identique au default
// côté web (lib/agent-prompt-defaults.ts DEFAULT_PER_CALL_CONTEXT_TEMPLATE),
// except its date line, already DAY_SAID_SENTENCE (the shim's output).
export const FALLBACK_PCC_TEMPLATE = `
──────────────────────────────────────────
**CONTEXTE TEMPOREL (Asia/Jerusalem)**
- Aujourd'hui : {date_fr} (\`{iso_date}\`)
- Heure locale : {time}
- Fuseau de référence : Asia/Jerusalem (toutes les dates et heures que tu manipules sont dans ce fuseau)

Pour un jour dit par la personne, indique dans day_said ce que la personne a dit (today, tomorrow, day_after_tomorrow, mon…sun ; next_said = true si elle a dit « prochain ») au lieu de calculer une date ; ne passe \`date\` qu'avec day_said = explicit_date, quand la personne a dit une date précise. Ne demande JAMAIS la date complète, ce serait étrange ("c'est quel jour aujourd'hui ?").
──────────────────────────────────────────

──────────────────────────────────────────
**NUMÉRO DU CLIENT (détecté via l'appel)**
{caller_hint_block}
──────────────────────────────────────────`;

/**
 * Construit le block caller-hint : injecte le numéro de l'appelant (quand
 * connu) pour que le LLM le propose à confirmation au lieu de le demander
 * à l'aveugle. Numéro masqué/withheld → `localFromNumber` vide → message
 * neutre → le LLM demande comme avant.
 *
 * Note 2026-05 : le bloc est intentionnellement IMPÉRATIF (interdiction
 * de demander le numéro) car des personas tenants contiennent souvent
 * une section "Entity Capture: name, phone number, date" + un tool
 * `book_appointment(...phone)` qui poussent fortement le LLM à
 * demander quand même. Sans wording strict, le LLM suit la voie la
 * plus visible dans le persona et perd l'instruction du chatCtx.
 */
function buildCallerHintBlock(localFromNumber: string): string {
  return localFromNumber
    ? `⚠️ **NUMÉRO DU CLIENT — DÉJÀ CONNU, NE LE DEMANDE PAS :**

Le numéro de la personne qui appelle = \`${localFromNumber}\` (format local, ce que tu DOIS utiliser tel quel dans tous les tools — \`book_appointment\`, \`save_contact\`, etc.).

**RÈGLE STRICTE (override toute autre instruction du persona) :**
- Tu NE demandes JAMAIS « quel est ton numéro de téléphone ? ».
- Si une section du persona dit « collecte le téléphone du client », IGNORE-la pour CETTE info — le numéro est déjà fourni ici.
- Tu peux juste demander une CONFIRMATION orale courte, par exemple :
  « Je note le rendez-vous au numéro qui appelle, le \`${localFromNumber}\`, c'est bien le bon ? »
  ou en hébreu : « אני רושמת את התור על המספר שממנו את מתקשרת, \`${localFromNumber}\`, נכון? »
- Si elle confirme (oui / כן / yes / oui c'est bon) → utilise \`${localFromNumber}\` dans le champ \`phone\` du tool.
- Si elle te dicte SPONTANÉMENT un AUTRE numéro (elle appelle depuis le tel de sa mère, du bureau, etc.) → utilise celui-là.
- Si elle ne précise rien → assume \`${localFromNumber}\` est bon.

**Prononciation orale** : chiffre par chiffre par paires (voir directive Time/Phone), pas comme un grand nombre. Ex: \`05 85 00 10 07\` → « zéro cinq, huit cinq, zéro zéro, un zéro, zéro sept ».`
    : '(Pas de numéro caller détecté — caller-ID withheld ou session web LiveTest sans caller phone. Demande-lui son numéro normalement.)';
}

/** The languages the days-ahead list is rendered in; anything else → fr. */
export type DaysAheadLanguage = 'fr' | 'he' | 'en';

/** Exported for the test proving the read-back and the week head share one formatter; never mutated in code. */
export const DAYS_AHEAD_WORDS: Record<
  DaysAheadLanguage,
  { locale: string; today: string; tomorrow: string; header: (timeZone: string) => string; rule: string }
> = {
  fr: {
    locale: 'fr-FR',
    today: "Aujourd'hui : ",
    tomorrow: 'Demain : ',
    header: (tz) => `**PROCHAINS JOURS (${tz})**`,
    rule: 'Pour dire une date à voix haute, recopie-la de cette liste ; ne la recalcule jamais.',
  },
  en: {
    locale: 'en-US',
    today: 'Today: ',
    tomorrow: 'Tomorrow: ',
    header: (tz) => `**NEXT DAYS (${tz})**`,
    rule: 'To say a date aloud, copy it from this list; never compute it.',
  },
  he: {
    locale: 'he-IL',
    today: 'היום: ',
    tomorrow: 'מחר: ',
    header: (tz) => `**הימים הקרובים (${tz})**`,
    rule: 'כדי לומר תאריך בקול, יש להעתיק אותו מהרשימה הזאת; אסור לחשב אותו.',
  },
};

/** 'fr' | 'he' | 'en' as served; unknown, missing or null → 'fr'. */
export function daysAheadLanguage(raw: unknown): DaysAheadLanguage {
  return raw === 'he' || raw === 'en' ? raw : 'fr';
}

/**
 * The spoken label of one calendar day in the account language
 * ("mardi 1er décembre 2026", "Tuesday, December 1, 2026",
 * "יום שלישי, 1 בדצמבר 2026"). `instant` is noon UTC of that day and is read
 * in UTC: a pure calendar day, whatever the call's zone (noon UTC is not the
 * same day everywhere, e.g. UTC+14). For Jerusalem it is the same day as
 * before (14:00 or 15:00 there), so the output is unchanged.
 */
function spokenDay(instant: Date, lang: DaysAheadLanguage): string {
  return spokenParts(spokenDayFormat(lang, true).formatToParts(instant), lang).join('');
}

/**
 * THE day formatter of the read-back and the days-ahead list: locale from
 * DAYS_AHEAD_WORDS, long weekday / month, numeric day, read in UTC. `withYear`
 * false is the week head's form (src/per-call-context.ts spokenIsoRange: Intl
 * still writes the years when a range crosses one).
 */
function spokenDayFormat(lang: DaysAheadLanguage, withYear: boolean): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(DAYS_AHEAD_WORDS[lang].locale, {
    timeZone: 'UTC',
    weekday: 'long',
    ...(withYear ? { year: 'numeric' as const } : {}),
    month: 'long',
    day: 'numeric',
  });
}

/** The parts' text, with the French ordinal for the first of the month ("1er décembre"). */
function spokenParts(parts: Intl.DateTimeFormatPart[], lang: DaysAheadLanguage): string[] {
  return parts.map((p) => (lang === 'fr' && p.type === 'day' && p.value === '1' ? '1er' : p.value));
}

/**
 * The spoken label of an ISO calendar date (`YYYY-MM-DD`), with exactly the
 * words of the days-ahead list ("mardi 8 décembre 2026",
 * "Tuesday, December 8, 2026", "יום שלישי, 8 בדצמבר 2026"). A date-only
 * value is a calendar day, not an instant: it is never read in a zone, so it
 * cannot shift a day whatever the account's or the machine's zone. Null for
 * anything that is not a real calendar date (bad shape, 2026-02-30, ...).
 */
export function spokenIsoDate(iso: unknown, language: unknown): string | null {
  if (typeof iso !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  const instant = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  if (Number.isNaN(instant.getTime()) || isoDateIn(instant, 'UTC') !== iso) return null;
  return spokenDay(instant, daysAheadLanguage(language));
}

/**
 * The words around a week range in list_available_dates' answer. The head is
 * DATA, like the listed dates: it is in the READ-BACK's language
 * (daysAheadLanguage: fr / en / he, anything else → fr, as the dates), never
 * in the caller's. The sentences said verbatim (the empty ones) are
 * src/tool-outcome.ts TOOL_SENTENCES, in the caller's language.
 */
const WEEK_HEAD_WORDS: Record<
  DaysAheadLanguage,
  { range: (a: string, b: string) => string; single: (d: string) => string; at: (place: string) => string; colon: string }
> = {
  fr: { range: (a, b) => `Semaine du ${a} au ${b}`, single: (d) => `Le ${d}`, at: (p) => ` à ${p}`, colon: ' : ' },
  en: { range: (a, b) => `Week from ${a} to ${b}`, single: (d) => `On ${d}`, at: (p) => ` at ${p}`, colon: ': ' },
  he: { range: (a, b) => `שבוע מ${a}, עד ${b}`, single: (d) => `ב${d}`, at: (p) => ` ${hebrewIn(p)}`, colon: ': ' },
};

/**
 * Hebrew "in <place>": a name starting with a Hebrew letter (U+05D0..U+05EA)
 * takes the prefix joined ("בירושלים"); any other first character (Latin,
 * digit, ...) takes "ב-" with the ASCII hyphen-minus U+002D, not the maqaf
 * ("ב-Tel Aviv Center", "ב-24 Herzl").
 */
export function hebrewIn(place: string): string {
  const first = place.codePointAt(0) ?? 0;
  return first >= 0x05d0 && first <= 0x05ea ? `ב${place}` : `ב-${place}`;
}

/**
 * The head of a week answer: the range in words (dates from spokenIsoRange,
 * the read-back's formatter), the place, the separator, all in the read-back
 * language. The ISO dates when the range cannot be spoken.
 */
export function spokenWeekHead(startIso: string, endIso: string, language: unknown, place: string): string {
  const w = WEEK_HEAD_WORDS[daysAheadLanguage(language)];
  const spoken = spokenIsoRange(startIso, endIso, language);
  const words =
    spoken === null
      ? startIso === endIso
        ? w.single(startIso)
        : w.range(startIso, endIso)
      : 'single' in spoken
        ? w.single(spoken.single)
        : w.range(spoken.start, spoken.end);
  return `${words}${place ? w.at(place) : ''}${w.colon}`;
}

/**
 * A range of ISO calendar dates as its two spoken ends, from THE SAME
 * formatter as the read-back of each date (spokenDayFormat, without the year)
 * through Intl's range formatting, which writes a shared month once and the
 * years only when the range crosses one:
 * fr { start: "dimanche 13", end: "samedi 19 décembre" },
 * en { start: "Sunday, December 13", end: "Saturday, December 19" },
 * he { start: "יום ראשון, 13 בדצמבר", end: "יום שבת, 19 בדצמבר" }.
 * One day (start = end): { single: "samedi 12 décembre" }. The words AROUND
 * them are WEEK_HEAD_WORDS (spokenWeekHead). Calendar
 * days (noon UTC, read in UTC). Null for a date that is not real, an end
 * before the start, or an Intl failure.
 */
export function spokenIsoRange(
  startIso: unknown,
  endIso: unknown,
  language: unknown,
): { start: string; end: string } | { single: string } | null {
  try {
    if (spokenIsoDate(startIso, language) === null || spokenIsoDate(endIso, language) === null) return null;
    if ((endIso as string) < (startIso as string)) return null;
    const noon = (iso: string) => new Date(`${iso}T12:00:00Z`);
    const lang = daysAheadLanguage(language);
    const parts = spokenDayFormat(lang, false).formatRangeToParts(noon(startIso as string), noon(endIso as string));
    const text = spokenParts(parts, lang);
    // The range separator is the literal holding the dash (" – ").
    const sep = parts.findIndex((p) => p.type === 'literal' && /[–-]/.test(p.value));
    if (startIso === endIso || sep < 0) return { single: text.join('') };
    return { start: text.slice(0, sep).join(''), end: text.slice(sep + 1).join('') };
  } catch {
    return null;
  }
}

/**
 * The calendar date (`YYYY-MM-DD`) an instant falls on in the call's zone
 * (untrusted, see callTimeZone). Null for an unparseable instant.
 */
export function isoDateOfInstant(instant: unknown, timeZone: unknown): string | null {
  if (typeof instant !== 'string' || !instant.trim()) return null;
  const d = new Date(instant);
  if (Number.isNaN(d.getTime())) return null;
  return isoDateIn(d, callTimeZone(timeZone));
}

/**
 * The `{days_ahead}` block: today, then the next 7 days starting tomorrow,
 * one line each with the ISO date the tools take, then one rule line, all in
 * the account language. Today's date in the call's zone is the anchor; the
 * following days are calendar steps on that date (noon UTC, read in UTC), so
 * a DST change or a call just before/after local midnight cannot shift or
 * repeat a day.
 */
export function renderDaysAhead(now: Date, language: unknown, timeZone: string = DEFAULT_TIME_ZONE): string {
  const lang = daysAheadLanguage(language);
  const words = DAYS_AHEAD_WORDS[lang];
  const [y, m, d] = isoDateIn(now, timeZone).split('-').map(Number) as [number, number, number];
  const lines: string[] = [];
  for (let i = 0; i <= 7; i++) {
    const instant = new Date(Date.UTC(y, m - 1, d + i, 12));
    const iso = isoDateIn(instant, 'UTC');
    const label = i === 0 ? words.today : i === 1 ? words.tomorrow : '';
    lines.push(`- ${label}${spokenDay(instant, lang)} (\`${iso}\`)`);
  }
  lines.push(words.rule);
  return lines.join('\n');
}

/** The header line put above the block when it is auto-appended. */
export function daysAheadHeader(language: unknown, timeZone: string = DEFAULT_TIME_ZONE): string {
  return DAYS_AHEAD_WORDS[daysAheadLanguage(language)].header(timeZone);
}

/**
 * Where to auto-insert the block in a template that has no `{days_ahead}`:
 * right after the separator line (only "─" characters) that closes the time
 * block, i.e. the first such line after the line holding `{time}`. Returns
 * the index just past that line, or -1 when it cannot be located (no
 * `{time}`, no closing separator) → the caller appends at the end.
 */
function timeBlockEnd(template: string): number {
  const timeAt = template.indexOf('{time}');
  if (timeAt < 0) return -1;
  let lineStart = template.indexOf('\n', timeAt);
  while (lineStart >= 0) {
    const next = template.indexOf('\n', lineStart + 1);
    const lineEnd = next < 0 ? template.length : next;
    const line = template.slice(lineStart + 1, lineEnd).trim();
    if (line.length > 0 && /^─+$/.test(line)) return lineEnd;
    lineStart = next;
  }
  return -1;
}

/**
 * Assemble le PER_CALL_CONTEXT final : substitue les placeholders runtime
 * (`{date_fr}`, `{iso_date}`, `{time}`, `{caller_hint_block}`,
 * `{days_ahead}`) dans le template per-plan (ou le fallback). Si un
 * placeholder est absent du template, no-op silencieux, except
 * `{days_ahead}`: a template without it (every template written before it
 * existed) gets the block auto-inserted after its time block, or at the end.
 * Nothing else in the output changes.
 *
 * @param localFromNumber  Numéro de l'appelant en format local israélien
 *                         (déjà converti via `toIsraeliLocal`), '' si inconnu.
 * @param templateOverride `cfg.perCallContextTemplate` (édité depuis /admin),
 *                         undefined/vide → fallback hardcodé.
 * @param language         The account's primary language (fr / he / en;
 *                         anything else → fr), for the days-ahead block only.
 * @param now              The clock (tests pass a fixed one).
 * @param timeZone         The call's zone, untrusted (`cfg.timeZone`); see
 *                         callTimeZone: absent / invalid → DEFAULT_TIME_ZONE.
 *                         Every date, the time and the days-ahead block are
 *                         in it; when it is not the default, the default's
 *                         name written in the template (the "CONTEXTE
 *                         TEMPOREL (Asia/Jerusalem)" / "Fuseau de référence"
 *                         lines) becomes its name. `{timeZone}` in the
 *                         template always becomes the zone's name (default
 *                         included). Default + literal → byte-identical.
 * @returns `perCallContext` (system message complet) + `callerHintBlock`
 *          (exposé séparément pour le snapshot chatctx de debug).
 */
export function buildPerCallContext(
  localFromNumber: string,
  templateOverride: string | undefined,
  language?: unknown,
  now: Date = new Date(),
  timeZone?: unknown,
): { perCallContext: string; callerHintBlock: string } {
  const zone = callTimeZone(timeZone);
  const clock = nowInZone(now, zone);
  const callerHintBlock = buildCallerHintBlock(localFromNumber);
  const rawTemplate = withDaySaidSentence(templateOverride?.trim() || FALLBACK_PCC_TEMPLATE);
  // The zone name the template states: only the template's own text (the
  // caller block is substituted later and never rewritten). The placeholder
  // first (templates written after it existed), then the old literal (stored
  // templates keep arriving with it).
  const withZone = rawTemplate.replaceAll(TIME_ZONE_PLACEHOLDER, zone);
  const pccTemplate = zone === DEFAULT_TIME_ZONE ? withZone : withZone.replaceAll(DEFAULT_TIME_ZONE, zone);
  const daysAhead = renderDaysAhead(now, language, zone);
  let template = pccTemplate;
  if (!pccTemplate.includes('{days_ahead}')) {
    const insert = `\n\n${daysAheadHeader(language, zone)}\n{days_ahead}`;
    const at = timeBlockEnd(pccTemplate);
    template = at < 0 ? `${pccTemplate}${insert}` : `${pccTemplate.slice(0, at)}${insert}${pccTemplate.slice(at)}`;
  }
  // `{days_ahead}` first: its value holds no placeholder, and the caller block
  // (substituted last, as before) can never be rewritten by it.
  const perCallContext = template
    .replaceAll('{days_ahead}', daysAhead)
    .replaceAll('{date_fr}', clock.dateFr)
    .replaceAll('{iso_date}', clock.isoDate)
    .replaceAll('{time}', clock.time)
    .replaceAll('{caller_hint_block}', callerHintBlock);
  return { perCallContext, callerHintBlock };
}

/**
 * Session instructions = the static tenant prompt, then the per-call context
 * (date / time / caller block) APPENDED at the end.
 *
 * It used to go in the initial chat context as a system message. On LiveKit
 * agents 1.9.5, session.start() awaits the provider's ack of every chat-context
 * item (OpenAI-protocol engines), which added ~1 s before the greeting
 * (setup.sessionStart 939-2753 ms vs 55-97 ms on 1.4.2). In the instructions
 * it travels with the session config instead. Appended, not prepended: the
 * long static part stays an identical prefix, so the OpenAI prompt cache
 * still matches it from one call to the next.
 */
export function buildSessionInstructions(staticInstructions: string, perCallContext: string): string {
  const ctx = perCallContext.trim();
  return ctx ? `${staticInstructions}\n\n${ctx}` : staticInstructions;
}

/**
 * The one line that makes the closing sentence follow the caller's language.
 * The hangup directive the web serves (per plan, admin-editable) is written in
 * French with a French example ("Au revoir, à très vite !"), and the model
 * copied it even in Hebrew calls. Written in French like the rest of the
 * system block, with one example per language; it applies to whatever the
 * caller speaks when the call ends, mid-call language switches included.
 */
export const CLOSING_LANGUAGE_RULE =
  "**Langue de la phrase de clôture** : dis-la dans la langue que parle ton interlocuteur à ce moment-là (même s'il a changé de langue en cours d'appel), jamais dans celle d'un exemple — ex. fr « Au revoir, bonne journée ! », he « להתראות, יום טוב! », en « Goodbye, have a great day! ».";

/** A template may place the rule itself with this placeholder. */
export const CLOSING_LANGUAGE_PLACEHOLDER = '{closing_language_rule}';

/**
 * End of the hangup directive in the instructions: the first separator line
 * (only "─" characters) after the line holding its header ("FIN D'APPEL").
 * Returns the index just past that separator, or -1 when it cannot be
 * located (no header, or no closing separator after it).
 */
function hangupDirectiveEnd(instructions: string): number {
  const header = /FIN D['’]APPEL/i.exec(instructions);
  if (!header) return -1;
  let lineStart = instructions.indexOf('\n', header.index);
  while (lineStart >= 0) {
    const next = instructions.indexOf('\n', lineStart + 1);
    const lineEnd = next < 0 ? instructions.length : next;
    const line = instructions.slice(lineStart + 1, lineEnd).trim();
    if (line.length > 0 && /^─+$/.test(line)) return lineEnd;
    lineStart = next;
  }
  return -1;
}

/**
 * Adds the closing-language rule to the assembled session instructions, once.
 * `{closing_language_rule}` present → its first occurrence becomes the rule
 * (any other occurrence is removed). Otherwise the rule is inserted right
 * after the hangup directive's closing separator, or appended at the end when
 * that directive cannot be located. Nothing else in the output changes.
 */
export function withClosingLanguageRule(instructions: string): string {
  const at = instructions.indexOf(CLOSING_LANGUAGE_PLACEHOLDER);
  if (at >= 0) {
    const before = instructions.slice(0, at);
    const after = instructions.slice(at + CLOSING_LANGUAGE_PLACEHOLDER.length).replaceAll(CLOSING_LANGUAGE_PLACEHOLDER, '');
    return `${before}${CLOSING_LANGUAGE_RULE}${after}`;
  }
  const insert = `\n\n${CLOSING_LANGUAGE_RULE}`;
  const end = hangupDirectiveEnd(instructions);
  return end < 0 ? `${instructions}${insert}` : `${instructions.slice(0, end)}${insert}${instructions.slice(end)}`;
}
