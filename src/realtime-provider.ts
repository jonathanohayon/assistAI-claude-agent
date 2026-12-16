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
import { geminiLiveOptions as tvGeminiLiveOptions } from 'tamara-voice/engine';

export {
  DEFAULT_GEMINI_MALE_VOICE,
  DEFAULT_GEMINI_VOICE,
  DEFAULT_GPT_LIVE_MODEL,
  DEFAULT_GROK_VOICE_MODEL,
  GEMINI_VOICES,
  GPT_LIVE_VOICES,
  GROK_VOICES,
  OPENAI_TO_GEMINI_VOICE,
  OPENAI_TO_GPT_LIVE_VOICE,
  OPENAI_TO_GROK_VOICE,
} from 'tamara-voice/catalogue';
export {
  gptLiveOptions,
  grokOptions,
  openaiReasoning,
  providerLanguageWarning,
  resolveRealtimeProvider,
  withKeyFallback,
} from 'tamara-voice/engine';
export type { GeminiLiveOptions, RealtimeProvider } from 'tamara-voice/engine';

/**
 * Gemini Live's default model: Gemini 4 Live. Google: « Gemini 4 Live replaces
 * both Gemini 3.8 Live and Gemini 3.8 Live Extended Thinking » and « From
 * `gemini-3.8-live`, change the model string to `gemini-4-live`. Omit
 * `thinking_level` or set `MINIMAL` to keep the same behavior » (we send no
 * thinking level). @livekit/agents-plugin-google 1.12 knows the id
 * (realtime/api_proto.d.ts LiveAPIModels; realtime_api.js
 * KNOWN_GEMINI_API_MODELS). Set here, above tamara-voice v0.5.0's
 * `gemini-3.8-live`, until the module carries it.
 */
export const DEFAULT_GEMINI_LIVE_MODEL = 'gemini-4-live';

/**
 * tamara-voice's Gemini Live options with the worker's default model. The
 * GEMINI_LIVE_MODEL env still wins when set (non-blank), as before; every
 * other field is tamara-voice's, unchanged (tests/engine-options.test.ts).
 */
export function geminiLiveOptions(...args: Parameters<typeof tvGeminiLiveOptions>): ReturnType<typeof tvGeminiLiveOptions> {
  const [, env] = args;
  const opts = tvGeminiLiveOptions(...args);
  return { ...opts, model: env['GEMINI_LIVE_MODEL']?.trim() || DEFAULT_GEMINI_LIVE_MODEL };
}
