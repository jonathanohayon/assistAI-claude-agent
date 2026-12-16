/**
 * Voice profile -> per-engine options (phase 1 of Fable's plan).
 *
 * The mapping now lives in the tamara-voice module ('tamara-voice/engine'),
 * moved verbatim from this file; this file re-exports it so the rest of the
 * worker keeps its imports. Pure: with the default profile it returns exactly
 * the options the worker used before, for every engine (snapshot tests in
 * tests/voice-profile.test.ts, golden fixture in tests/engine-options.test.ts).
 *
 * The Gemini enums in GeminiMapped are tamara-voice's plain-string copies of
 * @google/genai's (same values); agent.ts casts them where the SDK's typed
 * options need the SDK enum type.
 */
export {
  DEFAULT_VOICE_PROFILE,
  grokNative,
  mapGemini,
  mapGrok,
  mapOpenAI,
  mapSession,
  profileInstructions,
  promptLanguage,
  resolveVoiceProfile,
} from 'tamara-voice/engine';
export type {
  GeminiMapped,
  GrokMapped,
  GrokNative,
  MapContext,
  OpenAIMapped,
  SessionMapped,
  VoiceProfile,
} from 'tamara-voice/engine';

/**
 * The language our prompts are written in: the voice-profile language block
 * (the lock line) is rendered in it (VP Q10, « in the prompt's language »),
 * whatever the call's or the account's language. Same value as the web's
 * PROMPT_LANGUAGE (lib/agent/call-language-rule.ts), which writes the
 * prompt's own language block in French for the same reason.
 */
export const PROMPT_LANGUAGE = 'fr' as const;
