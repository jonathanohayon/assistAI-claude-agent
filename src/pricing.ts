/**
 * Coût USD d'un appel Realtime à partir des tokens consommés.
 *
 * Le prix dominant d'un appel vocal = les tokens AUDIO (input/output), bien
 * plus chers que le texte. Les instructions (texte) sont surtout en cache
 * après le 1er tour → facturées au tarif cached. On calcule donc à partir du
 * breakdown audio/texte/cached, pas d'un total agrégé.
 *
 * Rates in USD per 1M tokens. Source: OpenAI published price pages, verified 2026-12-08.
 * - gpt-realtime-2 : EXACT (doc officielle).
 * - gpt-realtime-2.1 : EXACT (pricing page, same as -2). 2.1-mini : model page only.
 * - gpt-realtime-1.5 : same as -2 except text output 16 (published price page).
 * - gpt-realtime-mini : published rates; audio cached 0.30 / text cached 0.06,
 *   one cached rate kept here, the audio one (as gpt-realtime-2.1-mini).
 * À ajuster ici si OpenAI publie/modifie les tarifs (un seul endroit).
 */

import { LEGACY_DEFAULT_OPENAI_MODEL } from 'tamara-voice/catalogue';

export interface RealtimeRates {
  audioIn: number;
  audioOut: number;
  textIn: number;
  textOut: number;
  cachedIn: number; // tarif unique cached (audio comme texte) chez OpenAI
}

// Exported read-only so tests can pin every row.
export const RATES: Readonly<Record<string, Readonly<RealtimeRates>>> = {
  'gpt-realtime-2': { audioIn: 32, audioOut: 64, textIn: 4, textOut: 24, cachedIn: 0.4 },
  // Admin-only engine option. https://developers.openai.com/api/docs/pricing
  // (2026-11-01): same rates as gpt-realtime-2.
  'gpt-realtime-2.1': { audioIn: 32, audioOut: 64, textIn: 4, textOut: 24, cachedIn: 0.4 },
  // UNVERIFIED on the pricing page (not listed there on 2026-11-03); from
  // https://developers.openai.com/api/docs/models/gpt-realtime-2.1-mini.
  // Audio cached 0.30 / text cached 0.06: we keep one cached rate, the audio one.
  'gpt-realtime-2.1-mini': { audioIn: 10, audioOut: 20, textIn: 0.6, textOut: 2.4, cachedIn: 0.3 },
  'gpt-realtime-1.5': { audioIn: 32, audioOut: 64, textIn: 4, textOut: 16, cachedIn: 0.4 },
  'gpt-realtime-mini': { audioIn: 10, audioOut: 20, textIn: 0.6, textOut: 2.4, cachedIn: 0.3 },
};

// The rate for an id without a row: the legacy default marker's row (same
// rates as the offered latest). Read through tamara-voice's constant, never a
// typed id (tests/retiring-models-guard.test.ts).
const DEFAULT_RATES = RATES[LEGACY_DEFAULT_OPENAI_MODEL]!;

export interface TokenBuckets {
  inAudio: number; // total tokens audio en input (cached inclus)
  inText: number; // total tokens texte en input (cached inclus)
  inCachedAudio: number; // sous-ensemble audio en cache
  inCachedText: number; // sous-ensemble texte en cache
  outAudio: number;
  outText: number;
}

/**
 * Coût total USD de l'appel. Les tokens cached sont facturés au tarif cached
 * ($0.40/1M) et soustraits du volume plein tarif. Si le split cached
 * audio/texte est inconnu, l'appelant met tout dans `inCachedText` (le cache
 * Realtime porte essentiellement sur le prompt = texte).
 */
export function computeRealtimeCostUsd(b: TokenBuckets, model: string): number {
  const r = RATES[model] ?? DEFAULT_RATES;
  const cachedTotal = b.inCachedAudio + b.inCachedText;
  const nonCachedAudioIn = Math.max(0, b.inAudio - b.inCachedAudio);
  const nonCachedTextIn = Math.max(0, b.inText - b.inCachedText);
  const usd =
    (nonCachedAudioIn * r.audioIn +
      nonCachedTextIn * r.textIn +
      cachedTotal * r.cachedIn +
      b.outAudio * r.audioOut +
      b.outText * r.textOut) /
    1_000_000;
  return usd;
}

/**
 * Gemini Live, USD per 1M tokens. Gemini API pricing page
 * (https://ai.google.dev/gemini-api/docs/pricing) and Vertex AI pricing agree
 * for gemini-3.8-live: text in 0.75, audio in 3.00, text out 4.50, audio out
 * 12.00. No cached-input rate for Live: cached tokens are billed as input.
 * gemini-4-live (the default since voice v2): the same rates, per Google's
 * Gemini 4 Live page: « Token pricing stays the same ».
 */
// Exported read-only so tests can pin every row.
export const GEMINI_RATES: Readonly<Record<string, { audioIn: number; textIn: number; audioOut: number; textOut: number }>> = {
  'gemini-3.8-live': { audioIn: 3, textIn: 0.75, audioOut: 12, textOut: 4.5 },
  'gemini-4-live': { audioIn: 3, textIn: 0.75, audioOut: 12, textOut: 4.5 },
};
const DEFAULT_GEMINI_RATES = GEMINI_RATES['gemini-3.8-live']!;

/**
 * Grok Voice is billed per minute of session, not per token:
 * https://docs.x.ai/developers/pricing ("Speech to Speech (grok-voice-3.0)
 * $0.08 / min"). grok-voice-latest is an alias of 3.0.
 */
export const XAI_USD_PER_MINUTE = 0.08;
/** OpenAI GPT-Live (gpt-live-1.1), $ / active minute: OpenAI's pricing page (read 2026-12-14). Backend tokens apart. */
export const GPT_LIVE_USD_PER_MINUTE = 0.05;

/**
 * per_minute_floor: GPT-Live (#671): its published per-minute price only; the
 * backend model's tokens are billed separately by OpenAI and NOT counted here
 * (no published rate read for it yet), so the figure is a LOWER bound.
 */
export type CallPricing = 'tokens' | 'per_minute' | 'per_minute_floor';

/**
 * Cost of one call for any engine. OpenAI: unchanged (token rates above).
 * Gemini: token rates above. xAI: connected session time x per-minute rate
 * (the plugin reports no tokens for Grok).
 */
export function computeCallCostUsd(args: {
  provider: 'openai' | 'gemini' | 'xai' | 'openai_live';
  model: string;
  tokens: TokenBuckets;
  sessionSeconds: number;
}): { costUsd: number; pricing: CallPricing } {
  const { provider, model, tokens, sessionSeconds } = args;
  if (provider === 'openai_live') {
    const minutes = Math.max(0, sessionSeconds) / 60;
    return { costUsd: round6(minutes * GPT_LIVE_USD_PER_MINUTE), pricing: 'per_minute_floor' };
  }
  if (provider === 'xai') {
    const minutes = Math.max(0, sessionSeconds) / 60;
    return { costUsd: round6(minutes * XAI_USD_PER_MINUTE), pricing: 'per_minute' };
  }
  if (provider === 'gemini') {
    const r = GEMINI_RATES[model] ?? DEFAULT_GEMINI_RATES;
    const cost =
      (tokens.inAudio * r.audioIn +
        tokens.inText * r.textIn +
        tokens.outAudio * r.audioOut +
        tokens.outText * r.textOut) /
      1_000_000;
    return { costUsd: round6(cost), pricing: 'tokens' };
  }
  return { costUsd: computeRealtimeCostUsd(tokens, model), pricing: 'tokens' };
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
