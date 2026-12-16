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
