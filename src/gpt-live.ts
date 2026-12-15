/**
 * OpenAI GPT-Live (#671): the worker's own rules for the admin-only engine.
 * Pure, unit-tested in tests/gpt-live.test.ts.
 *
 * - The web serves `realtimeProvider: "openai_live"` only for an account's
 *   own reception in fr / en. The worker adds its own Hebrew net
 *   (gptLiveHebrewFallback), as it does for a missing key.
 * - The model: tamara-voice's gptLiveOptions (model + key) with the voice the
 *   session resolved (resolveSessionVoice: an `openai_live` override, else the
 *   account's OpenAI voice mapped), delegation 'responses' (OUR tools go to the
 *   backend Responses model), and the account's instructions as the backend's
 *   business rules.
 * - The recap: GPT-Live has no truncation on barge-in (the duplex adapter's
 *   truncate() is a no-op), so what Tamara "said" may not have been heard. On a
 *   GPT-Live call the end payload carries `recapCallerOnly: true`; the web's
 *   recap then states only what the CALLER said + the outcome. Every other
 *   engine's payload is unchanged (no key).
 */
import type { GPTLiveModelOptions } from '@livekit/agents/llm/openai_realtime/gpt_live_model';

import { gptLiveOptions, type RealtimeProvider } from './realtime-provider.js';

type Env = Record<string, string | undefined>;

/** A GPT-Live call asked in Hebrew → true: the call runs on OpenAI instead. */
export function gptLiveHebrewFallback(provider: RealtimeProvider, primaryLanguage: string | null | undefined): boolean {
  return provider === 'openai_live' && (primaryLanguage ?? '').trim().toLowerCase().slice(0, 2) === 'he';
}

/** The GPTLiveModel options of a call. `voice` = the session's resolved GPT-Live voice. */
export function gptLiveModelOptions(
  cfg: { voice?: string | null; instructions?: string | null },
  voice: string,
  env: Env,
): GPTLiveModelOptions {
  const base = gptLiveOptions(cfg.voice != null ? { voice: cfg.voice } : {}, env);
  return {
    model: base.model,
    voice,
    ...(base.apiKey ? { apiKey: base.apiKey } : {}),
    delegation: 'responses',
    ...(cfg.instructions ? { responsesOptions: { instructions: cfg.instructions } } : {}),
  };
}

/** The end payload's extra for the web's recap: only on a call that GPT-Live served. */
export function gptLiveRecapExtra(servedProvider: RealtimeProvider): { recapCallerOnly?: true } {
  return servedProvider === 'openai_live' ? { recapCallerOnly: true } : {};
}

/** The call-end extras plus the GPT-Live recap flag (undefined stays undefined on every other engine). */
export function withGptLiveRecap<T extends object>(extras: T | undefined, servedProvider: RealtimeProvider): (T & { recapCallerOnly?: true }) | undefined {
  const flag = gptLiveRecapExtra(servedProvider);
  if (!flag.recapCallerOnly) return extras;
  return { ...(extras ?? ({} as T)), ...flag };
}
