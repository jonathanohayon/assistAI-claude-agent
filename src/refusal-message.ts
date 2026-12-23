/**
 * A refused realtime provider plays a short pre-recorded message, never silence.
 *
 * Why: on 04/12/2026 xAI refused the worker's key and every xAI call answered
 * in silence. #67 (src/provider-refusal.ts) names the refusal; this module
 * makes the caller HEAR something: one neutral sentence ("our voice assistant
 * is temporarily unavailable, please call back later"), then the line closes.
 *
 * Rules:
 *   - Before the caller heard anything: the message above. After (the supplier
 *     is lost mid-call): the `midcall` sentence (src/ending-sentences.ts),
 *     the neutral recording until assets/refusal/midcall.<lang>.wav exists.
 *   - Pre-recorded WAVs (assets/refusal/neutral.{fr,en,he}.wav), no model and
 *     no TTS at call time: the provider that refused cannot be the one that
 *     apologises, and a TTS call could fail the same way.
 *   - At most once per call. The line ALWAYS closes afterwards: the SDK closes
 *     its session but never the room, so a missing / invalid file or a playout
 *     error (one log line) must not leave the caller on an open silent line.
 *     The only exception: the caller was transferred. Never throws.
 *
 * A2b, the OWNER variant: when the web says the caller is the account's owner
 * or a platform admin (`callerIsAccountStaff`, only a literal true counts),
 * the recording says WHY: "the voice provider {provider} refuses the
 * connection, check the credits and the key" (owner_generic), or, when a
 * refusal on this call was classified as credits by #67 (reason credits /
 * team_blocked), "no credit left at {provider}, top up the account"
 * (owner_credits). {provider} is OUR provider field, one file per provider
 * (assets/refusal/owner.{generic|credits}.{openai|xai|gemini}.{fr|en|he}.wav),
 * never the provider's own text. A missing / invalid owner file falls back
 * to the neutral one (logged), never to silence.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describeProviderRefusal, type RefusalReason } from './provider-refusal.js';
import type { RealtimeProvider } from './realtime-provider.js';
import { parseWorkerWav } from './wav.js';

export const REFUSAL_LANGUAGES = ['fr', 'en', 'he'] as const;
export type RefusalLanguage = (typeof REFUSAL_LANGUAGES)[number];
export const REFUSAL_VARIANT = 'neutral';
/** What the caller heard: the neutral message, or one of the two owner ones. */
export type RefusalVariant = 'neutral' | 'owner_generic' | 'owner_credits' | 'midcall';
export const OWNER_KINDS = ['generic', 'credits'] as const;
export type OwnerKind = (typeof OWNER_KINDS)[number];
/** The providers that have their own owner recordings (every RealtimeProvider). */
export const REFUSAL_PROVIDERS = ['openai', 'xai', 'gemini'] as const satisfies readonly RealtimeProvider[];
/** How the recordings name each provider (our field, never the provider's text). */
export const PROVIDER_LABEL: Record<RealtimeProvider, string> = { openai: 'OpenAI', xai: 'xAI', gemini: 'Gemini', openai_live: 'OpenAI' };
/** #67's reasons that mean "no credit left" (xAI blocks the team when it runs out). */
export const CREDIT_REASONS: ReadonlySet<RefusalReason> = new Set(['credits', 'team_blocked']);

/** The committed recordings. Resolved from this file, not from the cwd. */
export const REFUSAL_AUDIO_DIR = fileURLToPath(new URL('../assets/refusal/', import.meta.url));

/** The account's primaryLanguage when supported, French otherwise. */
export function refusalLanguage(primaryLanguage: unknown): RefusalLanguage {
  const code = typeof primaryLanguage === 'string' ? primaryLanguage.trim().toLowerCase().slice(0, 2) : '';
  return (REFUSAL_LANGUAGES as readonly string[]).includes(code) ? (code as RefusalLanguage) : 'fr';
}

/** The neutral recording of a language. */
export function refusalAudioFile(language: RefusalLanguage): string {
  return `${REFUSAL_VARIANT}.${language}.wav`;
}

/** The recording of a call lost midway (text: src/ending-sentences.ts). May not exist yet. */
export function midcallAudioFile(language: RefusalLanguage): string {
  return `midcall.${language}.wav`;
}

/** An owner recording: owner.{generic|credits}.{provider}.{language}.wav */
export function ownerRefusalAudioFile(kind: OwnerKind, provider: RealtimeProvider, language: RefusalLanguage): string {
  // #671: GPT-Live bills the same OpenAI account: its refusals say what OpenAI's say (OpenAI's files).
  return `owner.${kind}.${provider === 'openai_live' ? 'openai' : provider}.${language}.wav`;
}

/** Every committed recording: the 3 neutral + the 18 owner ones. */
export function allRefusalAudioFiles(): string[] {
  const owner = OWNER_KINDS.flatMap((k) =>
    REFUSAL_PROVIDERS.flatMap((p) => REFUSAL_LANGUAGES.map((l) => ownerRefusalAudioFile(k, p, l))),
  );
  return [...REFUSAL_LANGUAGES.map(refusalAudioFile), ...owner];
}

/** Reads and validates one recording file (24 kHz, mono, 16-bit). Throws when missing or invalid. */
export function loadRefusalAudioFile(file: string, dir = REFUSAL_AUDIO_DIR): { pcm: Buffer; durationSec: number } {
  const wav = parseWorkerWav(readFileSync(join(dir, file)));
  return { pcm: wav.pcm, durationSec: wav.durationSec };
}

/** Reads and validates one neutral recording. Throws when missing or invalid. */
export function loadRefusalAudio(language: RefusalLanguage, dir = REFUSAL_AUDIO_DIR): { pcm: Buffer; durationSec: number } {
  return loadRefusalAudioFile(refusalAudioFile(language), dir);
}

/** `callerIsAccountStaff` as served: only a literal true counts (absent / anything else → false). */
export function callerIsStaff(v: unknown): boolean {
  return v === true;
}

/**
 * #67's reason of a realtime model error event (the AgentSession `error`
 * event), or null when it is not one. Never throws.
 */
export function refusalReasonOf(provider: RealtimeProvider, ev: unknown): RefusalReason | null {
  try {
    if (!ev || typeof ev !== 'object') return null;
    const inner = (ev as { error?: unknown }).error;
    if (!inner || typeof inner !== 'object') return null;
    const e = inner as { type?: unknown; error?: unknown };
    if (e.type !== 'realtime_model_error') return null;
    return describeProviderRefusal(provider, e.error).reason;
  } catch {
    return null;
  }
}

/** Which recording the caller hears (the owner file may still fall back to the neutral one). */
export function refusalVariantFor(staff: boolean, creditsKnown: boolean): RefusalVariant {
  if (!staff) return 'neutral';
  return creditsKnown ? 'owner_credits' : 'owner_generic';
}

function variantFile(variant: RefusalVariant, provider: RealtimeProvider, language: RefusalLanguage): string {
  if (variant === 'neutral') return refusalAudioFile(language);
  if (variant === 'midcall') return midcallAudioFile(language);
  return ownerRefusalAudioFile(variant === 'owner_credits' ? 'credits' : 'generic', provider, language);
}

/**
 * True only for an UNRECOVERABLE realtime model error: the AgentSession error
 * event that makes the SDK close the session ("AgentSession is closing due to
 * an unrecoverable error"). A recoverable one (e.g. a 429 the plugin retries)
 * is false: the call may still recover, so no message and no hangup.
 * Independent of #67's reporter, which logs once and may already have fired
 * on an earlier recoverable refusal.
 */
export function isSessionClosingProviderError(ev: unknown): boolean {
  if (!ev || typeof ev !== 'object') return false;
  const inner = (ev as { error?: unknown }).error;
  if (!inner || typeof inner !== 'object') return false;
  const e = inner as { type?: unknown; recoverable?: unknown };
  return e.type === 'realtime_model_error' && e.recoverable === false;
}

type RemoteLog = (
  source: string,
  event: string,
  message: string,
  level: 'info' | 'warn' | 'error',
  metadata: Record<string, unknown>,
) => unknown;

/** Every outcome but the two `skipped_already` / `skipped_transferred` also closed the line. */
export type RefusalMessageOutcome = 'played' | 'skipped_nothing_to_say' | 'skipped_transferred' | 'skipped_already' | 'failed';

/** Margin on top of the recording's length before a hung playout is abandoned. */
export const PLAYOUT_MARGIN_MS = 5_000;

export interface RefusalMessageDeps {
  provider: RealtimeProvider;
  primaryLanguage: unknown;
  /** The web's `callerIsAccountStaff` (A2b): only a literal true plays the owner variant. */
  callerIsAccountStaff?: unknown;
  /** True once the caller heard any agent audio (pre-rendered greeting included): the midcall sentence. */
  hasAgentAudio: () => boolean;
  /** The language spoken by then, for the midcall sentence (default: primaryLanguage). */
  callLanguage?: () => unknown;
  /** True when no sentence is due: the goodbye was already said, or the caller left. The line still closes. */
  nothingToSay?: () => boolean;
  /** A transfer under way (null: none): resolves true when the caller was transferred, and nothing is played or closed. */
  transferInFlight?: () => Promise<boolean> | null;
  /** Publishes the PCM into the room as the agent's audio; resolves at the end of playout. */
  play: (pcm: Buffer) => Promise<void>;
  /** Closes the line the way end_call does (session close + deleteRoom). */
  hangup: () => Promise<void>;
  remoteLog: RemoteLog;
  /** Loads one recording by file name (default: assets/refusal/). */
  load?: (file: string) => { pcm: Buffer; durationSec: number };
  log?: (line: string) => void;
}

export interface RefusalMessage {
  /** Call when a provider refusal is detected. Never throws, never rejects. */
  onRefusal: () => Promise<RefusalMessageOutcome>;
  /**
   * Call on EVERY AgentSession error event, before onRefusal: remembers when
   * #67 classifies a refusal on this call as credits (owner_credits). Never throws.
   */
  observe: (ev: unknown) => void;
  /**
   * The playout in flight (resolved when none). A hangup started by another
   * path (fatal-error gate) awaits it before deleting the room, so the
   * message is not cut. Never rejects.
   */
  playout: () => Promise<void>;
}

export function createRefusalMessage(deps: RefusalMessageDeps): RefusalMessage {
  const log = deps.log ?? ((line: string) => console.warn(line));
  const load = deps.load ?? ((file: string) => loadRefusalAudioFile(file));
  let started = false;
  let creditsKnown = false;
  let inFlight: Promise<void> = Promise.resolve();

  /** Loads and plays the call's recording, bounded. Throws when nothing could be played. */
  const playRecording = async (): Promise<void> => {
    const midcall = deps.hasAgentAudio();
    const language = refusalLanguage(midcall ? (deps.callLanguage?.() ?? deps.primaryLanguage) : deps.primaryLanguage);
    let variant: RefusalVariant = midcall ? 'midcall' : refusalVariantFor(callerIsStaff(deps.callerIsAccountStaff), creditsKnown);
    let audio: { pcm: Buffer; durationSec: number };
    try {
      audio = load(variantFile(variant, deps.provider, language));
    } catch (e) {
      if (variant === 'neutral') throw e;
      // A missing / invalid owner or midcall file: the neutral message, never silence.
      log(
        `[refusal] ${variant === 'midcall' ? 'midcall' : 'owner'} recording ${variantFile(variant, deps.provider, language)} unavailable (${(e as Error)?.message ?? 'error'}), playing the neutral message`,
      );
      if (variant !== 'midcall') variant = 'neutral';
      audio = load(refusalAudioFile(language));
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        deps.play(audio.pcm),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('playout timeout')),
            Math.ceil(audio.durationSec * 1000) + PLAYOUT_MARGIN_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    log(`[refusal] message played provider=${deps.provider} language=${language} variant=${variant}`);
    const heard =
      variant === 'owner_credits'
        ? `the account's owner / an admin heard the ${language} "no credit left at ${PROVIDER_LABEL[deps.provider]}" message`
        : variant === 'owner_generic'
          ? `the account's owner / an admin heard the ${language} "${PROVIDER_LABEL[deps.provider]} refuses the connection, check the credits and the key" message`
          : variant === 'midcall'
            ? `the caller heard the ${language} recorded message`
            : `the caller heard the ${language} "temporarily unavailable" message`;
    void Promise.resolve(
      deps.remoteLog(
        'agent',
        'provider_refusal_message_played',
        `Provider ${deps.provider} ${midcall ? 'lost mid-call' : 'refused'}: ${heard}, then the line closed`,
        'info',
        { provider: deps.provider, language, variant },
      ),
    ).catch(() => {});
  };

  const run = async (): Promise<RefusalMessageOutcome> => {
    let outcome: RefusalMessageOutcome = 'failed';
    let done: () => void = () => {};
    inFlight = new Promise<void>((resolve) => {
      done = resolve;
    });
    try {
      const transfer = deps.transferInFlight?.();
      if (transfer && (await transfer)) return 'skipped_transferred';
      if (deps.nothingToSay?.()) {
        outcome = 'skipped_nothing_to_say';
      } else {
        await playRecording();
        outcome = 'played';
      }
    } catch (e) {
      log(`[refusal] message not played (${(e as Error)?.message ?? 'error'}), the line closes without it`);
    } finally {
      done();
    }
    try {
      await deps.hangup();
    } catch (e) {
      log(`[refusal] hangup after the message threw (${(e as Error)?.message ?? 'error'})`);
    }
    return outcome;
  };

  return {
    onRefusal: async () => {
      if (started) return 'skipped_already';
      started = true;
      return run();
    },
    playout: () => inFlight,
    observe: (ev: unknown) => {
      const reason = refusalReasonOf(deps.provider, ev);
      if (reason && CREDIT_REASONS.has(reason)) creditsKnown = true;
    },
  };
}
