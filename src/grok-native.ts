/**
 * Grok Voice (xAI): the WIRING of the native session fields. What goes in
 * them is tamara-voice's `grokNative(profile, ctx)` (v0.6.0, the one source:
 * the replace key rule and limits, the key terms, the language hint); this
 * file only carries the result to the session. Unit-tested in
 * tests/grok-native.test.ts.
 *
 * - keyterms + language_hint: the plugin's `inputAudioTranscription` option,
 *   which the OpenAI-compatible base puts at `audio.input.transcription` of
 *   every session.update it builds, including the one it replays after its
 *   20-minute reconnect (@livekit/agents dist/llm/openai_realtime/
 *   realtime_model.js:404 and :939). Our object replaces the inherited
 *   OpenAI default `{ model: 'gpt-4o-mini-transcribe' }`, an OpenAI model
 *   name xAI does not document. Nothing to send → the option is left out and
 *   the default stays.
 * - replace: the plugin has no option for it, so the session hook sends one
 *   `session.update { replace }` at start and again after each
 *   `session_reconnected` (emitted at realtime_model.js:1002, after the
 *   plugin rebuilt the session WITHOUT our hook's fields). REQUIRED since
 *   v0.6.0: on xai, profileInstructions drops the pronunciations `replace`
 *   carries, so without this send they would be lost.
 */
import type { GrokNative } from './voice-profile.js';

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

/**
 * The extra xai.realtime.RealtimeModel option: `inputAudioTranscription` when
 * there is something to send, else nothing (the plugin's default stays).
 * Cast: the plugin types the option as OpenAI's transcription object.
 */
export function grokTranscriptionOption(g: Pick<GrokNative, 'transcription'>): { inputAudioTranscription?: never } {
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
 * A fallback session's instructions are rebuilt for the fallback engine only
 * when a GROK call falls back to another engine: Grok's prompt lacks the
 * pronunciations its `replace` carried, which the other engine does not get.
 * Every other case keeps the call's own instructions (today's behaviour).
 */
export function rebuildInstructionsForFallback(original: string, fallback: string): boolean {
  return original === 'xai' && fallback !== 'xai';
}
