/**
 * A mic test's engine, told to the page: ONE data message, when the agent first
 * speaks, with the engine the web asked for and the engine that is speaking
 * (they differ after a fallback). The page then says so on the test card.
 *
 *   { "type": "test_engine", "requested": "<engine>", "engine": "<engine>" }
 *
 * Fixed codes only (RealtimeProvider): no supplier error, no account data.
 * Sent on the channel that already carries the transcript turns; a page that
 * does not know the type ignores it.
 *
 * Only for an owner's mic test of an agent (testEngineAudience). Never for a
 * real call, the reception's scoped test, the public voice try (a visitor is
 * not told our engines) or an agent whose answers are read verbatim (OpenAI
 * there is by design, not a fallback).
 *
 * Optional and fail-open: it runs once the agent is already speaking, is never
 * awaited, and a send that throws, rejects or never settles changes nothing.
 */
import { resolveRealtimeProvider, type RealtimeProvider } from './realtime-provider.js';
import type { VoiceTestSession } from './voice-test.js';

export const TEST_ENGINE_MESSAGE = 'test_engine';

/**
 * Whether this session is an owner's mic test of an agent. The voice try is
 * the only test minted with its own `maxSeconds` (the web's mintVoiceTryToken).
 */
export function testEngineAudience(voiceTest: VoiceTestSession | null, webhookMode: boolean): boolean {
  return Boolean(voiceTest?.connectorId) && voiceTest?.maxSeconds === undefined && voiceTest?.scope === undefined && !webhookMode;
}

/** Returns what to call each time the agent starts speaking: it sends once. Never throws. */
export function createTestEngineMessage(deps: {
  voiceTest: VoiceTestSession | null;
  webhookMode: boolean;
  /** cfg.realtimeProvider: what the web served (before any fallback or env override here). */
  configProvider: string | null | undefined;
  /** The engine in charge now. */
  engine: () => RealtimeProvider;
  publish: (payload: Uint8Array) => unknown;
  log?: (line: string) => void;
}): () => void {
  const log = deps.log ?? ((line: string) => console.warn(line));
  let done = !testEngineAudience(deps.voiceTest, deps.webhookMode);
  return () => {
    if (done) return;
    done = true;
    try {
      const message = {
        type: TEST_ENGINE_MESSAGE,
        requested: resolveRealtimeProvider(deps.configProvider ?? undefined, {}),
        engine: deps.engine(),
      };
      void Promise.resolve(deps.publish(new TextEncoder().encode(JSON.stringify(message)))).catch(() => {
        log('[test_engine] not sent');
      });
    } catch {
      log('[test_engine] not sent');
    }
  };
}
