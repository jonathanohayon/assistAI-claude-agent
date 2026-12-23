/**
 * Gemini Live: context window compression, so a call can pass 15 minutes.
 * Unit-tested in tests/gemini-context-compression.test.ts.
 *
 * Google (Live API, session management): "Without compression, general
 * audio-only sessions (such as gemini-4-live) are limited to 15 minutes", and
 * "To enable longer sessions, and avoid abrupt connection termination, you can
 * enable context window compression". Our maximum call is 30 min by default.
 *
 * Voice v2: the value is tamara-voice's GEMINI_CONTEXT_COMPRESSION (the one
 * source, v0.6.0), in @google/genai's type (geminiPluginCompression: the
 * int64 token counts as strings). The
 * plugin (@livekit/agents-plugin-google 1.12) takes it as the
 * `contextWindowCompression` option (realtime_api.d.ts:176) and copies it into
 * the Live connect config on every connect (realtime_api.js:199 and
 * buildConnectConfig :1271-1273, used by connect at :758).
 */
import type { ActivityHandling, AutomaticActivityDetection, ContextWindowCompressionConfig } from '@google/genai';

import { GEMINI_CONTEXT_COMPRESSION, geminiPluginCompression } from './realtime-provider.js';

export const GEMINI_CONTEXT_WINDOW_COMPRESSION: ContextWindowCompressionConfig = geminiPluginCompression(GEMINI_CONTEXT_COMPRESSION);

/**
 * What Gemini is told about the caller's transcription: every language the
 * call may use. Google (Live API reference, AudioTranscriptionConfig):
 * `languageCodes` = "BCP-47 language codes providing hints about the languages
 * present in the audio. If omitted or empty, defaults to automatic language
 * detection." Unknown languages → no option: the plugin's `{}`, as before.
 */
export function geminiTranscriptionOption(callLanguages: readonly string[] | undefined): { inputAudioTranscription?: { languageCodes: string[] } } {
  return callLanguages?.length ? { inputAudioTranscription: { languageCodes: [...callLanguages] } } : {};
}

type GeminiBase = ReturnType<typeof import('./realtime-provider.js').geminiLiveOptions>;
type GeminiMappedLike = {
  language: string;
  automaticActivityDetection: unknown;
  activityHandling?: unknown;
};

/**
 * The google.realtime.RealtimeModel options of a Gemini call: tamara-voice's
 * options, the profile's language + activity detection, the session voice,
 * the context window compression and the call's languages for the caller's
 * transcription (when the web sent them).
 */
export function geminiModelOptions(base: GeminiBase, mapped: GeminiMappedLike, voice: string, callLanguages?: readonly string[]) {
  return {
    ...base,
    language: mapped.language,
    realtimeInputConfig: {
      // tamara-voice gives the Gemini enums as plain strings with the
      // exact values of @google/genai's string enums: typed casts only,
      // no value changes (tests/engine-options.test.ts).
      automaticActivityDetection: mapped.automaticActivityDetection as AutomaticActivityDetection,
      ...(mapped.activityHandling ? { activityHandling: mapped.activityHandling as ActivityHandling } : {}),
    },
    voice,
    // Without it a Gemini Live session ends at 15 min (above).
    contextWindowCompression: GEMINI_CONTEXT_WINDOW_COMPRESSION,
    ...geminiTranscriptionOption(callLanguages),
  };
}
