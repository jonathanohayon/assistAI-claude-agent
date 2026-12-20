/**
 * Which speech-to-speech model answers the phone.
 *
 * Per tenant: `realtimeProvider` from /api/agent/config (admin-only setting,
 * 'openai' when unset). REALTIME_PROVIDER in the env overrides it, for
 * worker-staging only. If the chosen provider's API key is missing, the call
 * falls back to OpenAI and logs it loudly (agent.ts).
 *
 * The pure helpers and the voice / model constants now live in the
 * tamara-voice module ('tamara-voice/engine', 'tamara-voice/catalogue'),
 * moved verbatim from this file; this file re-exports them so the rest of
 * the worker keeps its imports. One difference in the signatures: the
 * module never reads process.env, so `env` is a required parameter and the
 * worker passes `process.env` at each call site (the old default).
 * Unit-tested in tests/realtime-provider.test.ts.
 */
export {
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_GEMINI_MALE_VOICE,
  DEFAULT_GEMINI_VOICE,
  DEFAULT_GPT_LIVE_MODEL,
  DEFAULT_GROK_VOICE_MODEL,
  GEMINI_VOICES,
  GPT_LIVE_VOICES,
  GROK_VOICES,
  OPENAI_MALE_VOICES,
  OPENAI_TO_GEMINI_VOICE,
  OPENAI_TO_GPT_LIVE_VOICE,
  OPENAI_TO_GROK_VOICE,
} from 'tamara-voice/catalogue';
export {
  GEMINI_CONTEXT_COMPRESSION,
  GPT_LIVE_VOICE_BY_LANGUAGE,
  geminiLiveOptions,
  gptLiveOptions,
  openaiVoiceGender,
  grokOptions,
  openaiReasoning,
  providerLanguageWarning,
  resolveRealtimeProvider,
  withKeyFallback,
} from 'tamara-voice/engine';
export type { GeminiLiveOptions, RealtimeProvider } from 'tamara-voice/engine';

/**
 * tamara-voice's Gemini context window compression (v0.6.0, the one source)
 * in @google/genai's type, which carries the int64 token counts as strings
 * (ContextWindowCompressionConfig.triggerTokens / SlidingWindow.targetTokens);
 * the values are unchanged.
 */
export function geminiPluginCompression(c: {
  triggerTokens: number;
  slidingWindow: { targetTokens: number };
}): import('@google/genai').ContextWindowCompressionConfig {
  return { triggerTokens: String(c.triggerTokens), slidingWindow: { targetTokens: String(c.slidingWindow.targetTokens) } };
}
