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
  GPT_LIVE_VOICE_BY_LANGUAGE,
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
 * A GPT-Live call in a language with its own GPT-Live voices (tamara-voice
 * GPT_LIVE_VOICE_BY_LANGUAGE: fr → brise / sillage, OpenAI's two French
 * GPT-Live voices), or null for any other call (the caller then runs today's
 * chain, byte-identical). The VOICE comes from tamara-voice's gptLiveOptions
 * (one source: the account voice already the language's voice → kept;
 * GPT_LIVE_VOICE; else by openaiVoiceGender), given the call language as
 * tamara-voice's mapping computes it (languageHint, else the primary
 * language, else 'fr'); only the source label is derived here.
 */
function gptLiveLanguageVoice(cfg: VoiceCfg, profile: VoiceOverrides, env: Env): SessionVoice | null {
  const lang = baseLanguage(callLanguage(profile.languageHint, cfg.primaryLanguage));
  const own = Object.prototype.hasOwnProperty.call(GPT_LIVE_VOICE_BY_LANGUAGE, lang) ? GPT_LIVE_VOICE_BY_LANGUAGE[lang] : undefined;
  if (!own) return null;
  const voice = gptLiveOptions({ voice: cfg.voice, primaryLanguage: lang }, env).voice;
  const tenantVoice = cfg.voice?.trim().toLowerCase() ?? '';
  const source: VoiceSource =
    tenantVoice === own.f || tenantVoice === own.m ? 'native' : env['GPT_LIVE_VOICE']?.trim() ? 'env' : 'language';
  return { voice, source };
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
    const byLanguage = gptLiveLanguageVoice(cfg, profile, env);
    if (byLanguage) return byLanguage;
    // Not a language with its own voices: the chain, WITHOUT the primary language
    // (a fr account whose call language is en must not get the French voices).
    const voice = gptLiveOptions({ voice: cfg.voice }, env).voice;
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
/** A voice name safe for a log line (an account voice is tenant data). */
export function logSafe(name: unknown): string {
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
