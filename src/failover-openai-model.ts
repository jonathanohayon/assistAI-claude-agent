/**
 * The OpenAI model a provider FAILOVER runs (src/provider-fallback.ts:
 * xai → openai, gemini → openai), and the model the call's records name
 * after that failover.
 *
 * Why: a call served by Grok or Gemini still carries the account's stored
 * OpenAI model in its config, often the legacy column default. Before this
 * module a failover to OpenAI ran (and billed) that stored value as is. It
 * now follows tamara-voice's rule (resolveOpenaiModel): a default marker
 * (null, "", whitespace, the legacy default id) → the offered latest model;
 * any other id → honoured exactly as given.
 *
 * Scope: the failover only. A call that STARTS on OpenAI keeps the model of
 * its config untouched (the web already sends the resolved model).
 *
 * Fail-open: if the resolver throws (it does when no OpenAI model is
 * offered), the failover runs today's value (the stored model, else the
 * worker's default) and ONE `failover_openai_model_fallback` line is logged.
 * Never throws.
 */
import { resolveOpenaiModel } from 'tamara-voice/catalogue';

import { REALTIME_CONFIG } from '../config.js';
import type { RealtimeProvider } from './realtime-provider.js';

type RemoteLog = (
  source: string,
  event: string,
  message: string,
  level: 'info' | 'warn' | 'error',
  metadata: Record<string, unknown>,
) => unknown;

export interface FailoverOpenaiModelDeps {
  /** The call's stored OpenAI model (cfg.model). */
  storedModel: string | null | undefined;
  /** The model a provider normally runs on this call (agent.ts engineModelFor). */
  engineModelFor: (provider: RealtimeProvider) => string;
  remoteLog: RemoteLog;
  /** Injected in tests only (a throwing resolver); production uses tamara-voice's. */
  resolve?: (id: string | null | undefined) => string;
  log?: (line: string) => void;
}

export interface FailoverOpenaiModel {
  /** The OpenAI model of a failover session. Computed once per call; never throws. */
  openaiModel: () => string;
  /** The model the call's records (engine.model) name after a failover to `provider`. */
  engineModel: (provider: RealtimeProvider) => string;
}

export function createFailoverOpenaiModel(deps: FailoverOpenaiModelDeps): FailoverOpenaiModel {
  const resolve = deps.resolve ?? resolveOpenaiModel;
  const log = deps.log ?? ((line: string) => console.warn(line));
  let chosen: string | undefined;

  const openaiModel = (): string => {
    if (chosen !== undefined) return chosen;
    try {
      chosen = resolve(deps.storedModel);
    } catch (e) {
      // Today's value: what the failover ran before this module.
      chosen = deps.storedModel ?? REALTIME_CONFIG.model;
      try {
        log(`[realtime] failover OpenAI model: resolver failed, kept ${chosen}`);
        void Promise.resolve(
          deps.remoteLog(
            'agent',
            'failover_openai_model_fallback',
            `Failover OpenAI model: resolver failed, kept ${chosen}`,
            'warn',
            { model: chosen, error: e instanceof Error ? e.message : String(e) },
          ),
        ).catch(() => {});
      } catch {
        // a throwing logger never fails the call
      }
    }
    return chosen;
  };

  return {
    openaiModel,
    engineModel: (provider) => (provider === 'openai' ? openaiModel() : deps.engineModelFor(provider)),
  };
}
