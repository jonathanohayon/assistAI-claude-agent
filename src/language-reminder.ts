/**
 * The per-turn language reminder (agent.ts, TenantAgent.onUserTurnCompleted),
 * as a pure decision. Unit-tested in tests/language-reminder.test.ts.
 *
 * The reminder is a system message added to the chat context on a SCRIPT
 * TRANSITION of the caller's turns (Hebrew ↔ Latin, src/lang-sniff.ts):
 * « 🇮🇱 RÉPONDS EN HÉBREU. » on a Hebrew turn, « 🇫🇷 RÉPONDS DANS LA LANGUE
 * DE LA PERSONNE QUI APPELLE. » on a Latin turn.
 *
 * Voice v2 (VP decision Q5): the HEBREW reminder is sent only when ALL hold:
 *  (a) the language is not locked (profile.languageLock false): a locked call
 *      never switches, so it is never told to;
 *  (b) the engine serving the call NOW speaks Hebrew (tamara-voice's
 *      DEFAULT_ENGINE_LANGUAGES: OpenAI Realtime only; not Grok, Gemini or
 *      GPT-Live), so no engine is told to speak a language it does not;
 *  (c) the turn is a full sentence: at least HEBREW_REMINDER_MIN_WORDS
 *      Hebrew-script words (a name, « כן », « שלום » alone do not switch).
 * A gated Hebrew turn is NOT a transition: the conversation's language stays
 * what it was, so the Latin reminder does not fire after it either.
 *
 * Under the language lock NO reminder is sent at all, the Latin one included
 * (« answer in the caller's language » contradicts the lock): the lock's own
 * rule in the prompt governs. Unlocked, the Latin reminder and its trigger are
 * unchanged (byte-identical on every call that never had a Hebrew reminder).
 */
import { ANY_MODEL, DEFAULT_ENGINE_LANGUAGES } from 'tamara-voice/catalogue';

import type { RealtimeProvider } from './realtime-provider.js';

export const HEBREW_REMINDER = '🇮🇱 RÉPONDS EN HÉBREU.';
export const LATIN_REMINDER = '🇫🇷 RÉPONDS DANS LA LANGUE DE LA PERSONNE QUI APPELLE.';
/** VP 2026-12-16: a full sentence = at least 3 Hebrew-script words. */
export const HEBREW_REMINDER_MIN_WORDS = 3;

/** Words containing at least one Hebrew letter (U+05D0..U+05EA; niqqud alone is not a word). */
export function hebrewWordCount(text: string): number {
  return text.split(/[^\p{L}\p{M}'"׳״-]+/u).filter((w) => /[א-ת]/.test(w)).length;
}

/** Does the engine (and model, when it has its own row) speak `lang`, per tamara-voice's table. */
export function engineSpeaks(provider: RealtimeProvider, model: string | undefined, lang: string): boolean {
  const entry = DEFAULT_ENGINE_LANGUAGES[provider];
  if (!entry) return false;
  const langs = (model != null ? entry[model] : undefined) ?? entry[ANY_MODEL] ?? [];
  return langs.includes(lang);
}

export type HebrewGate = 'sent' | 'lock' | 'engine' | 'short';

/** Why a Hebrew reminder is (not) sent; the first failing condition wins. */
export function hebrewReminderGate(input: {
  languageLock: boolean;
  provider: RealtimeProvider;
  model?: string;
  text: string;
}): HebrewGate {
  if (input.languageLock) return 'lock';
  if (!engineSpeaks(input.provider, input.model, 'he')) return 'engine';
  if (hebrewWordCount(input.text) < HEBREW_REMINDER_MIN_WORDS) return 'short';
  return 'sent';
}

export interface ReminderDecision {
  /** The system message to add, or null. */
  directive: string | null;
  /** The conversation's language after this turn (the next turn compares to it). */
  nextLang: 'he' | 'lat' | null;
  /** The console line, or null when nothing is logged. Never the caller's words. */
  logLine: string | null;
}

/**
 * The reminder decision for one completed caller turn. `lastLang` is the
 * conversation's language so far (null before the first turn).
 */
export function languageReminder(input: {
  userLang: 'he' | 'lat';
  lastLang: 'he' | 'lat' | null;
  languageLock: boolean;
  provider: RealtimeProvider;
  model?: string;
  text: string;
}): ReminderDecision {
  const { userLang, lastLang } = input;
  if (userLang === lastLang) return { directive: null, nextLang: lastLang, logLine: null };
  if (input.languageLock) {
    return { directive: null, nextLang: userLang, logLine: `[lang_enforce] skipped → ${userLang} reason=lock provider=${input.provider}` };
  }
  if (userLang === 'lat') {
    return { directive: LATIN_REMINDER, nextLang: 'lat', logLine: '[lang_enforce] transition → lat' };
  }
  const gate = hebrewReminderGate(input);
  if (gate === 'sent') {
    return { directive: HEBREW_REMINDER, nextLang: 'he', logLine: '[lang_enforce] transition → he' };
  }
  return { directive: null, nextLang: lastLang, logLine: `[lang_enforce] skipped → he reason=${gate} provider=${input.provider}` };
}
