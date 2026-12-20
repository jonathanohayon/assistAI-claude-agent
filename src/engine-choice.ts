/**
 * The engine a call's FIRST realtime session runs, and the fail-open when the
 * GPT-Live model can't be built. Pure decisions moved out of agent.ts's entry
 * (same order, same events, same values) so they can be unit-tested:
 * tests/engine-choice.test.ts.
 *
 * Chain: payload `realtimeProvider` (src/config-fetcher.ts) → REALTIME_PROVIDER
 * env override (staging) → BYO external-brain mode forces OpenAI → a provider
 * without its key → OpenAI (`provider_key_missing`) → GPT-Live asked in Hebrew
 * → OpenAI (`provider_language_fallback`).
 *
 * GPT-Live's key is OPENAI_API_KEY (tamara-voice KEY_ENV, src/provider-fallback.ts
 * PROVIDER_KEY_ENV). With no OPENAI_API_KEY at all the worker has no engine:
 * prewarm and entry both throw in resolveOpenAiKey (src/openai-key.ts) before
 * any config is read, so this module is never reached.
 */
import { gptLiveHebrewFallback } from './gpt-live.js';
import { resolveRealtimeProvider, withKeyFallback, type RealtimeProvider } from './realtime-provider.js';

type Env = Record<string, string | undefined>;

type RemoteLog = (
  source: string,
  event: string,
  message: string,
  level: 'info' | 'warn' | 'error',
  metadata: Record<string, unknown>,
) => unknown;

export interface EngineChoice {
  /** The engine asked for (payload, env override, or OpenAI in webhook mode). */
  requested: RealtimeProvider;
  /** The engine the first session runs. */
  provider: RealtimeProvider;
  /** The key variable that was missing (its name, never its value), or null. */
  missingKey: string | null;
  /** True when GPT-Live was asked for a Hebrew call (the call runs on OpenAI). */
  liveHebrew: boolean;
}

export function chooseRealtimeEngine(input: {
  configProvider: string | null | undefined;
  env: Env;
  webhookMode: boolean;
  primaryLanguage: string | null | undefined;
}): EngineChoice {
  // BYO external-brain mode stays on OpenAI (it relies on create_response).
  const requested: RealtimeProvider = input.webhookMode
    ? 'openai'
    : resolveRealtimeProvider(input.configProvider ?? undefined, input.env);
  const keyed = withKeyFallback(requested, input.env);
  // #671: GPT-Live never takes a Hebrew call (OpenAI does not state Hebrew).
  const liveHebrew = gptLiveHebrewFallback(keyed.provider, input.primaryLanguage);
  return { requested, provider: liveHebrew ? 'openai' : keyed.provider, missingKey: keyed.missingKey, liveHebrew };
}

/** The two loud lines of a choice that changed the engine (as agent.ts logged them). */
export function reportEngineChoice(
  choice: EngineChoice,
  remoteLog: RemoteLog,
  log: (line: string) => void = (line) => console.error(line),
): void {
  if (choice.liveHebrew) {
    void remoteLog('agent', 'provider_language_fallback', 'GPT-Live asked for a Hebrew call: the call runs on OpenAI', 'warn', {
      requested: 'openai_live',
      language: 'he',
    });
  }
  if (choice.missingKey) {
    log(`[provider_key_missing] ${choice.requested} requested but ${choice.missingKey} is not set: falling back to OpenAI`);
    void remoteLog(
      'agent',
      'provider_key_missing',
      `${choice.requested} requested but ${choice.missingKey} is not set — call runs on OpenAI`,
      'error',
      { requested: choice.requested, missingKey: choice.missingKey },
    );
  }
}

export interface FirstModel<M> {
  model: M;
  /** The engine that really serves the first session. */
  provider: RealtimeProvider;
  /** The voice that session speaks. */
  voice: string;
  /** Set when GPT-Live could not be built and the call runs on OpenAI. */
  failedOver: { openaiModel: string } | null;
}

/**
 * #671 fail open: a GPT-Live model that can't be built (no key, bad options)
 * → OpenAI Realtime on the failover's model, the account's OpenAI voice, ONE
 * `gpt_live_build_failed` event. Every other engine: built as is (a throw
 * propagates, as before).
 */
export function buildFirstRealtimeModel<M>(deps: {
  provider: RealtimeProvider;
  voice: string;
  /** Builds the first session's model on `provider` with `voice` (agent.ts buildRealtimeModel). */
  build: () => M;
  /** The failover's OpenAI model (failover-openai-model.ts); asked only on a failure. */
  failoverOpenaiModel: () => string;
  /** The account's own OpenAI voice (the GPT-Live one may not exist on OpenAI). */
  openaiVoice: string;
  buildOpenai: (voice: string, model: string) => M;
  remoteLog: RemoteLog;
}): FirstModel<M> {
  if (deps.provider !== 'openai_live') {
    return { model: deps.build(), provider: deps.provider, voice: deps.voice, failedOver: null };
  }
  try {
    return { model: deps.build(), provider: 'openai_live', voice: deps.voice, failedOver: null };
  } catch (e) {
    const openaiModel = deps.failoverOpenaiModel();
    void deps.remoteLog(
      'agent',
      'gpt_live_build_failed',
      `GPT-Live could not start (${(e as Error)?.name ?? 'Error'}): the call runs on OpenAI ${openaiModel}`,
      'error',
      { model: openaiModel },
    );
    return {
      model: deps.buildOpenai(deps.openaiVoice, openaiModel),
      provider: 'openai',
      voice: deps.openaiVoice,
      failedOver: { openaiModel },
    };
  }
}
