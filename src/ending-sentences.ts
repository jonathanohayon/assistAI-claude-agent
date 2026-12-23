/**
 * The sentences a caller hears when WE end the call. All of them live here,
 * so a wording change is one file:
 *   - midcall: the voice supplier is lost mid-call. No engine is left to speak,
 *     so it is a RECORDING (assets/refusal/midcall.{fr,en,he}.wav, made by
 *     scripts/generate-refusal-audio.ts --only midcall from these texts).
 *     Until the file exists the neutral recording plays (src/refusal-message.ts).
 *   - silence / max_duration: said by the live engine, in the call's voice
 *     (src/closing-sentence.ts).
 */
import { FAITHFUL_TRANSLATION, toolLanguage, type ToolLanguage } from './tool-outcome.js';

export type EndingSentence = 'midcall' | 'silence' | 'max_duration';

export const ENDING_SENTENCES: Record<EndingSentence, Record<ToolLanguage, string>> = {
  midcall: {
    fr: "Excusez-nous, un problème technique interrompt l'appel. Merci de rappeler dans quelques minutes.",
    en: 'Sorry, a technical problem is ending this call. Please call back in a few minutes.',
    he: 'סליחה, תקלה טכנית מפסיקה את השיחה. נא להתקשר שוב בעוד כמה דקות.',
  },
  silence: {
    fr: "Nous ne vous entendons plus. L'appel va se terminer, n'hésitez pas à rappeler. Au revoir.",
    en: "We can't hear you any more, so this call will end. Feel free to call back. Goodbye.",
    he: 'איננו שומעים אותך, ולכן השיחה תסתיים. אפשר להתקשר שוב בכל עת. להתראות.',
  },
  max_duration: {
    fr: "L'appel a atteint sa durée maximale et va se terminer. Vous pouvez rappeler tout de suite. Au revoir.",
    en: 'This call has reached its maximum length and will now end. You can call back right away. Goodbye.',
    he: 'השיחה הגיעה למשך המרבי ותסתיים כעת. אפשר להתקשר שוב מיד. להתראות.',
  },
};

const LANGUAGES: readonly ToolLanguage[] = ['fr', 'en', 'he'];

/** The sentence in a language (another language → English, as the tools' sentences do). */
export function endingText(which: EndingSentence, language: unknown): string {
  return ENDING_SENTENCES[which][toolLanguage(language) ?? 'en'];
}

/**
 * What the live engine is told. `language` is the worker's best knowledge (the
 * account's language, or Hebrew heard); the engine alone knows what was really
 * spoken, so it also gets the other versions and picks the call's own.
 */
export function endingInstructions(which: EndingSentence, language: unknown): string {
  const lang = toolLanguage(language);
  const others = LANGUAGES.filter((l) => l !== (lang ?? 'en'))
    .map((l) => `${l}: «${ENDING_SENTENCES[which][l]}»`)
    .join(' ');
  const parts = [
    `Say exactly: «${endingText(which, lang === null ? 'en' : lang)}»`,
    `If the conversation has been in another language, say that language's version instead. ${others}`,
    'Add nothing else and call no tool in this reply.',
  ];
  if (lang === null) parts.push(FAITHFUL_TRANSLATION);
  return parts.join(' ');
}
