/**
 * The worker's default OpenAI Realtime model: the model a session runs when
 * REALTIME_MODEL is unset (production sets none) and the call carries no
 * model of its own, e.g. the neutral fallback config (src/config-fetcher.ts
 * defaultConfig) and a failover whose resolver failed.
 *
 * ONE source: tamara-voice's resolver (resolveOpenaiModel(undefined) = the
 * offered latest OpenAI model). No model id is typed in this repo, so a model
 * OpenAI retires leaves with a tamara-voice release, never with a forgotten
 * literal here (tests/retiring-models-guard.test.ts).
 *
 * Fail-open: the resolver throws when no OpenAI model is offered (an empty
 * catalogue list). The worker then runs tamara-voice's own exported legacy
 * default id (LEGACY_DEFAULT_OPENAI_MODEL, still served by OpenAI until its
 * shutdown date) instead of failing every call, marks the value `degraded`,
 * and reportDefaultModelFallback() logs ONE remote warn per process
 * (`realtime_default_model_fallback`). Never throws.
 */
import { LEGACY_DEFAULT_OPENAI_MODEL, resolveOpenaiModel } from 'tamara-voice/catalogue';

export interface DefaultRealtimeModel {
  /** The model id a default session sends. */
  model: string;
  /** Where the value came from. */
  source: 'env' | 'catalogue' | 'legacy_fallback';
  /** True when the catalogue resolver failed and the legacy id is used. */
  degraded: boolean;
  /** The resolver's error message (degraded only). */
  error?: string;
}

export function resolveDefaultRealtimeModel(
  env: NodeJS.ProcessEnv = process.env,
  resolve: (id: string | null | undefined) => string = resolveOpenaiModel,
): DefaultRealtimeModel {
  const fromEnv = env['REALTIME_MODEL']?.trim();
  if (fromEnv) return { model: fromEnv, source: 'env', degraded: false };
  try {
    return { model: resolve(undefined), source: 'catalogue', degraded: false };
  } catch (e) {
    return {
      model: LEGACY_DEFAULT_OPENAI_MODEL,
      source: 'legacy_fallback',
      degraded: true,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

type RemoteLog = (
  source: string,
  event: string,
  message: string,
  level: 'info' | 'warn' | 'error',
  metadata: Record<string, unknown>,
) => unknown;

let reported = false;

/**
 * Logs ONE `realtime_default_model_fallback` warn per process when `state`
 * is degraded; a no-op otherwise. Never throws (a throwing logger never
 * fails a call).
 */
export function reportDefaultModelFallback(state: DefaultRealtimeModel, remoteLog: RemoteLog): void {
  if (!state.degraded || reported) return;
  reported = true;
  try {
    console.warn(`[realtime] default model: catalogue resolver failed, using ${state.model}`);
    void Promise.resolve(
      remoteLog(
        'agent',
        'realtime_default_model_fallback',
        `Default OpenAI model: catalogue resolver failed, using ${state.model}`,
        'warn',
        { model: state.model, error: state.error ?? '' },
      ),
    ).catch(() => {});
  } catch {
    // never fails the call
  }
}

/** Tests only: lets a test observe the once-per-process report again. */
export function resetDefaultModelFallbackReportForTests(): void {
  reported = false;
}
