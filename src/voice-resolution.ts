/**
 * Which voice a call really speaks, and where that choice came from.
 *
 * The voice itself is always taken from the same expressions the session is
 * built with (geminiLiveOptions / grokOptions / the tenant column, then the
 * admin voice-profile override), so the log line cannot drift from what is
 * spoken. Only the `source` label is derived here, mirroring the branch order
 * of geminiLiveOptions and grokOptions (tamara-voice/engine, re-exported by
 * src/realtime-provider.ts).
 *
 * Sources:
 * - override        admin voice-profile override for this engine (voiceOverrides.<provider>)
 * - native          the tenant voice is already a voice of this engine (kept as is)
 * - env             GEMINI_VOICE / GROK_VOICE env var (worker-wide)
 * - mapped          OPENAI_TO_GEMINI_VOICE / OPENAI_TO_GROK_VOICE table (marin, cedar, coral)
 * - gender_fallback any other OpenAI voice: Kore / Charon (Gemini), eve / rex (Grok)
 * - column          OpenAI engine: the tenant's voice column, unchanged
 * - language        GPT-Live on a French call: brise (female) / sillage (male), OpenAI's
 *                   two French GPT-Live voices, by the account voice's gender
 *
 * Pure, unit-tested in tests/voice-resolution.test.ts.
 */
import {
  GEMINI_VOICES,
  GPT_LIVE_VOICES,
  GROK_VOICES,
  OPENAI_TO_GEMINI_VOICE,
  OPENAI_TO_GPT_LIVE_VOICE,
  OPENAI_TO_GROK_VOICE,
  geminiLiveOptions,
  gptLiveOptions,
  grokOptions,
} from './realtime-provider.js';
import type { RealtimeProvider } from './realtime-provider.js';
import type { VoiceProfile } from './voice-profile.js';
import { OPENAI_MALE_VOICES } from 'tamara-voice/catalogue';
import { baseLanguage, callLanguage } from './grok-native.js';

type Env = Record<string, string | undefined>;

export type VoiceSource = 'override' | 'native' | 'env' | 'mapped' | 'gender_fallback' | 'column' | 'language';

export interface SessionVoice {
  voice: string;
  source: VoiceSource;
}

type VoiceCfg = { voice: string; primaryLanguage?: string | null };
type VoiceOverrides = Pick<VoiceProfile, 'voiceOverrides'> & Partial<Pick<VoiceProfile, 'languageHint'>>;

/**
 * GPT-Live's French voices (OpenAI, GPT-Live sessions, voice table: « Brise |
 * `brise` | French », « Sillage | `sillage` | French »). Only French calls get
 * them; English keeps today's chain (marin / cedar ...), byte-identical.
 */
export const GPT_LIVE_FRENCH_VOICES = { f: 'brise', m: 'sillage' } as const;
const GPT_LIVE_FRENCH_SET = new Set<string>(Object.values(GPT_LIVE_FRENCH_VOICES));

/** cedar ∪ the OpenAI male voices = male; anything else = female. */
export function isMaleVoice(voice: string): boolean {
  return voice === 'cedar' || OPENAI_MALE_VOICES.has(voice);
}

/**
 * A French GPT-Live call's voice, or null when the call is not French (the
 * caller then runs today's chain). Precedence after the admin override:
 * the account voice already brise / sillage → kept; GPT_LIVE_VOICE env;
 * else brise / sillage by the account voice's gender.
 */
function gptLiveFrenchVoice(cfg: VoiceCfg, profile: VoiceOverrides, env: Env): SessionVoice | null {
  if (baseLanguage(callLanguage(profile.languageHint, cfg.primaryLanguage)) !== 'fr') return null;
  const tenantVoice = cfg.voice?.trim().toLowerCase() ?? '';
  if (GPT_LIVE_FRENCH_SET.has(tenantVoice)) return { voice: tenantVoice, source: 'native' };
  const override = env['GPT_LIVE_VOICE']?.trim();
  if (override) return { voice: override, source: 'env' };
  return { voice: isMaleVoice(tenantVoice) ? GPT_LIVE_FRENCH_VOICES.m : GPT_LIVE_FRENCH_VOICES.f, source: 'language' };
}

/**
 * The voice as agent.ts chose it before this module existed, verbatim.
 * Kept as the fail-open fallback and as the oracle of the equivalence test.
 */
export function legacySessionVoice(
  provider: RealtimeProvider,
  cfg: VoiceCfg,
  profile: VoiceOverrides,
  env: Env = process.env,
): string {
  if (provider === 'gemini') {
    return {
      ...geminiLiveOptions(cfg, env),
      ...(profile.voiceOverrides.gemini ? { voice: profile.voiceOverrides.gemini } : {}),
    }.voice;
  }
  if (provider === 'xai') {
    return {
      ...grokOptions(cfg, env),
      ...(profile.voiceOverrides.xai ? { voice: profile.voiceOverrides.xai } : {}),
    }.voice;
  }
  // #671 GPT-Live: its own override, else the account's OpenAI voice mapped (marin / cedar kept, others by gender).
  if (provider === 'openai_live') {
    return profile.voiceOverrides.openai_live ?? gptLiveOptions(cfg, env).voice;
  }
  return profile.voiceOverrides.openai ?? cfg.voice;
}

/** Source of a Gemini / Grok voice without an override (same branch order as the options builders). */
function engineSource(
  tenantVoice: string,
  engineVoices: Set<string>,
  envOverride: string | undefined,
  mapping: Record<string, string>,
): VoiceSource {
  if (engineVoices.has(tenantVoice)) return 'native';
  if (envOverride) return 'env';
  if (mapping[tenantVoice] != null) return 'mapped';
  return 'gender_fallback';
}

export function resolveSessionVoice(
  provider: RealtimeProvider,
  cfg: VoiceCfg,
  profile: VoiceOverrides,
  env: Env = process.env,
): SessionVoice {
  const overrides = profile.voiceOverrides;
  if (provider === 'gemini') {
    if (overrides.gemini) return { voice: overrides.gemini, source: 'override' };
    const voice = geminiLiveOptions(cfg, env).voice;
    const tenantVoice = cfg.voice?.trim() ?? '';
    return {
      voice,
      source: engineSource(tenantVoice, GEMINI_VOICES, env['GEMINI_VOICE']?.trim(), OPENAI_TO_GEMINI_VOICE),
    };
  }
  if (provider === 'xai') {
    if (overrides.xai) return { voice: overrides.xai, source: 'override' };
    const voice = grokOptions(cfg, env).voice;
    const tenantVoice = cfg.voice?.trim().toLowerCase() ?? '';
    return {
      voice,
      source: engineSource(tenantVoice, GROK_VOICES, env['GROK_VOICE']?.trim(), OPENAI_TO_GROK_VOICE),
    };
  }
  if (provider === 'openai_live') {
    if (overrides.openai_live) return { voice: overrides.openai_live, source: 'override' };
    const french = gptLiveFrenchVoice(cfg, profile, env);
    if (french) return french;
    const voice = gptLiveOptions(cfg, env).voice;
    const tenantVoice = cfg.voice?.trim().toLowerCase() ?? '';
    return {
      voice,
      source: engineSource(tenantVoice, GPT_LIVE_VOICES, env['GPT_LIVE_VOICE']?.trim(), OPENAI_TO_GPT_LIVE_VOICE),
    };
  }
  const override = overrides.openai;
  return override != null ? { voice: override, source: 'override' } : { voice: cfg.voice, source: 'column' };
}

/** Public engine voice names are [A-Za-z0-9._-]; anything else is masked so the line stays one line. */
function logSafe(name: unknown): string {
  return String(name).replace(/[^A-Za-z0-9._-]/g, '?').slice(0, 40) || '?';
}

/** `[voice] provider=<openai|gemini|xai> voice=<name> source=<source>`: no call id, number or tenant. */
export function voiceLogLine(provider: RealtimeProvider, sv: SessionVoice): string {
  return `[voice] provider=${provider} voice=${logSafe(sv.voice)} source=${sv.source}`;
}

/**
 * Fail-open: if the resolution throws, the call keeps today's voice
 * (legacySessionVoice) and the log line says the resolution failed.
 */
export function chooseSessionVoice(
  provider: RealtimeProvider,
  cfg: VoiceCfg,
  profile: VoiceOverrides,
  env: Env = process.env,
  resolve: typeof resolveSessionVoice = resolveSessionVoice,
): { voice: string; logLine: string } {
  try {
    const sv = resolve(provider, cfg, profile, env);
    return { voice: sv.voice, logLine: voiceLogLine(provider, sv) };
  } catch {
    return {
      voice: legacySessionVoice(provider, cfg, profile, env),
      logLine: `[voice] provider=${provider} source=unresolved`,
    };
  }
}

/** Logging must never fail a call. */
export function logSessionVoice(line: string, log: (line: string) => void = console.log): void {
  try {
    log(line);
  } catch {
    // ignore: a log failure must not end the call
  }
}
