/**
 * Grok Voice (xAI): the voice profile's pronunciations, key terms and call
 * language sent through xAI's NATIVE session fields instead of prompt lines.
 * Pure (except installGrokReplace, which only talks to the session it is
 * given), unit-tested in tests/grok-native.test.ts.
 *
 * xAI speech-to-speech session fields (docs.grok.com, Voice Agent API):
 * - `replace`: "Map of phrases to spoken substitutions applied to the model's
 *   output before TTS"; case-insensitive, whole-word; "The transcript keeps
 *   the original text". Up to 200 entries, keys <= 100 chars, values <= 128,
 *   keys made of "letters, digits, apostrophes and spaces" (the TTS key rule;
 *   that realtime applies the same rule is an inference). An entry outside
 *   these rules is NOT sent natively: it stays a prompt line, as before.
 * - `audio.input.transcription.keyterms`: "Max 100 terms, each up to 50
 *   characters". The prompt line for key terms is kept (it also helps the
 *   spelling of tool arguments).
 * - `audio.input.transcription.language_hint`: a BCP-47 code; "Unrecognized
 *   codes are silently ignored". Sent for fr / en only, never he (xAI lists
 *   no Hebrew).
 *
 * How they travel:
 * - keyterms + language_hint: the plugin's `inputAudioTranscription` option,
 *   which the OpenAI-compatible base puts at `audio.input.transcription` of
 *   every session.update it builds, including the one it replays after its
 *   20-minute reconnect (@livekit/agents dist/llm/openai_realtime/
 *   realtime_model.js:404 and :939). Our object replaces the inherited
 *   OpenAI default `{ model: 'gpt-4o-mini-transcribe' }`, an OpenAI model
 *   name xAI does not document. Nothing to send → the option is left out and
 *   the default stays (byte-identical).
 * - replace: the plugin has no option for it, so the session hook sends one
 *   `session.update { replace }` at start and again after each
 *   `session_reconnected` (emitted at realtime_model.js:1002, after the
 *   plugin rebuilt the session WITHOUT our hook's fields).
 */
import type { VoiceProfile } from './voice-profile.js';

export const XAI_REPLACE_MAX_ENTRIES = 200;
export const XAI_REPLACE_KEY_MAX = 100;
export const XAI_REPLACE_VALUE_MAX = 128;
export const XAI_KEYTERMS_MAX = 100;
export const XAI_KEYTERM_MAX_LENGTH = 50;
/** xAI's key rule: letters, digits, apostrophes and spaces only. */
const REPLACE_KEY_RE = /^[\p{L}\p{N}' ]+$/u;
/** The call languages xAI lists that we serve (no Hebrew). */
const XAI_HINT_LANGUAGES = new Set(['fr', 'en']);

type Pronunciation = VoiceProfile['pronunciations'][number];

export interface GrokNative {
  /** term → spoken form; absent when no entry qualifies. */
  replace?: Record<string, string>;
  /** `audio.input.transcription`; empty object when nothing applies. */
  transcription: { language_hint?: string; keyterms?: string[] };
  /** The entries that stay prompt lines (not accepted by `replace`). */
  promptPronunciations: Pronunciation[];
}

/**
 * The call language, as tamara-voice's mapping computes it (its private
 * `language(p, ctx)`): the admin's languageHint unless 'auto', else the
 * account's primary language, else 'fr'. Pinned against mapOpenAI's
 * transcriptionLanguage in tests/grok-native.test.ts.
 */
export function callLanguage(languageHint: string | undefined, primaryLanguage: string | null | undefined): string {
  return languageHint && languageHint !== 'auto' ? languageHint : primaryLanguage || 'fr';
}

/** The 2-letter base of a language code, lowercased ("fr-FR" → "fr"). */
export function baseLanguage(code: string | null | undefined): string {
  return (code ?? '').trim().toLowerCase().slice(0, 2);
}

export function grokNative(p: Pick<VoiceProfile, 'pronunciations' | 'keyTerms'>, language: string): GrokNative {
  const replace: Record<string, string> = {};
  const seen = new Set<string>();
  const promptPronunciations: Pronunciation[] = [];
  for (const x of p.pronunciations) {
    const key = x.term.trim();
    const ok =
      key.length > 0 &&
      key.length <= XAI_REPLACE_KEY_MAX &&
      REPLACE_KEY_RE.test(key) &&
      x.sayAs.trim().length > 0 &&
      x.sayAs.length <= XAI_REPLACE_VALUE_MAX &&
      // xAI matches case-insensitively: a second spelling of the same key stays a prompt line.
      !seen.has(key.toLowerCase()) &&
      seen.size < XAI_REPLACE_MAX_ENTRIES;
    if (ok) {
      replace[key] = x.sayAs;
      seen.add(key.toLowerCase());
    } else {
      promptPronunciations.push(x);
    }
  }
  const keyterms = p.keyTerms
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && t.length <= XAI_KEYTERM_MAX_LENGTH)
    .slice(0, XAI_KEYTERMS_MAX);
  const lang = baseLanguage(language);
  const transcription: GrokNative['transcription'] = {
    ...(XAI_HINT_LANGUAGES.has(lang) ? { language_hint: lang } : {}),
    ...(keyterms.length ? { keyterms } : {}),
  };
  return {
    ...(seen.size ? { replace } : {}),
    transcription,
    promptPronunciations,
  };
}

/**
 * The extra xai.realtime.RealtimeModel option: `inputAudioTranscription` when
 * there is something to send, else nothing (the plugin's default stays).
 * Cast: the plugin types the option as OpenAI's transcription object.
 */
export function grokTranscriptionOption(g: GrokNative): { inputAudioTranscription?: never } {
  return Object.keys(g.transcription).length ? { inputAudioTranscription: g.transcription as never } : {};
}

type GrokSessionLike = {
  sendEvent(ev: never): void;
  on(event: 'session_reconnected', listener: () => void): unknown;
};

/**
 * Sends `session.update { replace }` now and after every reconnect. No map →
 * nothing sent, no listener. A send that throws is swallowed: a pronunciation
 * must never end a call.
 */
export function installGrokReplace(sess: GrokSessionLike, replace: Record<string, string> | undefined): void {
  if (!replace) return;
  const send = () => {
    try {
      sess.sendEvent({ type: 'session.update', session: { replace } } as never);
    } catch {
      // the next reconnect sends it again
    }
  };
  send();
  sess.on('session_reconnected', send);
}

/**
 * The profile the prompt's `### Voice profile` block is built from: on Grok,
 * only the pronunciations `replace` did not take; on every other engine the
 * profile itself (same object: byte-identical).
 */
export function promptProfileFor<P extends Pick<VoiceProfile, 'pronunciations'>>(
  profile: P,
  provider: string,
  g: Pick<GrokNative, 'promptPronunciations'>,
): P {
  return provider === 'xai' ? { ...profile, pronunciations: g.promptPronunciations } : profile;
}
