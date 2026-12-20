/**
 * The gender of the voice a session ACTUALLY speaks (the Hebrew holding
 * phrase is gendered: « אני בודקת » / « אני בודק »). Pure, unit-tested in
 * tests/voice-gender.test.ts.
 *
 * Only tamara-voice's own data is used (one source):
 * - OpenAI names: openaiVoiceGender (cedar + OPENAI_MALE_VOICES = male),
 *   for the names the package knows (its maps' keys, the male set, marin / cedar);
 * - GPT-Live: GPT_LIVE_VOICE_BY_LANGUAGE (brise f / sillage m), marin / cedar;
 * - Gemini / Grok: the voices the package maps an OpenAI voice to
 *   (OPENAI_TO_GEMINI_VOICE, OPENAI_TO_GROK_VOICE: the gender of the OpenAI
 *   key) and the Gemini defaults (Kore f / Charon m).
 * Any other served voice (most Grok / Gemini names, beacon, stone, an admin
 * custom name) has NO gender data in the package: the gender of the account's
 * own voice (cfg.voice) is used instead, and `source` says so.
 */
import {
  DEFAULT_GEMINI_MALE_VOICE,
  DEFAULT_GEMINI_VOICE,
  GPT_LIVE_VOICE_BY_LANGUAGE,
  OPENAI_MALE_VOICES,
  OPENAI_TO_GEMINI_VOICE,
  OPENAI_TO_GPT_LIVE_VOICE,
  OPENAI_TO_GROK_VOICE,
  openaiVoiceGender,
} from './realtime-provider.js';
import type { RealtimeProvider } from './realtime-provider.js';

export type VoiceGender = 'f' | 'm';

/** engine voice → gender, from an OpenAI → engine map; a value two genders share is left out. */
function reverse(map: Record<string, string>, norm: (v: string) => string): Map<string, VoiceGender> {
  const out = new Map<string, VoiceGender>();
  const clash = new Set<string>();
  for (const [openaiVoice, engineVoice] of Object.entries(map)) {
    const k = norm(engineVoice);
    const g = openaiVoiceGender(openaiVoice);
    if (out.has(k) && out.get(k) !== g) clash.add(k);
    out.set(k, g);
  }
  for (const k of clash) out.delete(k);
  return out;
}

const lower = (v: string) => v.trim().toLowerCase();
const exact = (v: string) => v.trim();

const OPENAI_KNOWN = new Set<string>([
  ...OPENAI_MALE_VOICES,
  ...Object.keys(OPENAI_TO_GEMINI_VOICE),
  ...Object.keys(OPENAI_TO_GROK_VOICE),
  ...Object.keys(OPENAI_TO_GPT_LIVE_VOICE),
]);

const GPT_LIVE_GENDER = (() => {
  const m = reverse(OPENAI_TO_GPT_LIVE_VOICE, lower);
  for (const byGender of Object.values(GPT_LIVE_VOICE_BY_LANGUAGE)) {
    m.set(lower(byGender.f), 'f');
    m.set(lower(byGender.m), 'm');
  }
  return m;
})();
const GEMINI_GENDER = (() => {
  const m = reverse(OPENAI_TO_GEMINI_VOICE, exact);
  m.set(DEFAULT_GEMINI_VOICE, 'f');
  m.set(DEFAULT_GEMINI_MALE_VOICE, 'm');
  return m;
})();
const GROK_GENDER = reverse(OPENAI_TO_GROK_VOICE, lower);

/** The served voice's gender from the package's data, or null when it has none. */
export function knownVoiceGender(provider: RealtimeProvider, served: string | null | undefined): VoiceGender | null {
  const v = served ?? '';
  if (provider === 'openai') return OPENAI_KNOWN.has(lower(v)) ? openaiVoiceGender(v) : null;
  if (provider === 'openai_live') return GPT_LIVE_GENDER.get(lower(v)) ?? null;
  if (provider === 'gemini') return GEMINI_GENDER.get(exact(v)) ?? null;
  if (provider === 'xai') return GROK_GENDER.get(lower(v)) ?? null;
  return null;
}

/** The served voice's gender; the account voice's when the package has no data for it. */
export function servedVoiceGender(
  provider: RealtimeProvider,
  served: string | null | undefined,
  accountVoice: string | null | undefined,
): { gender: VoiceGender; source: 'served' | 'account' } {
  const g = knownVoiceGender(provider, served);
  return g ? { gender: g, source: 'served' } : { gender: openaiVoiceGender(accountVoice), source: 'account' };
}
