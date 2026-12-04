/**
 * A refused realtime provider plays a short pre-recorded message, never silence.
 *
 * Why: on 04/12/2026 xAI refused the worker's key and every xAI call answered
 * in silence. #67 (src/provider-refusal.ts) names the refusal; this module
 * makes the caller HEAR something: one neutral sentence ("our voice assistant
 * is temporarily unavailable, please call back later"), then the line closes.
 *
 * Rules:
 *   - Only when the refusal arrives BEFORE the agent produced any audio on
 *     this call. Mid-conversation, nothing new happens (today's behaviour).
 *   - Pre-recorded WAVs (assets/refusal/neutral.{fr,en,he}.wav), no model and
 *     no TTS at call time: the provider that refused cannot be the one that
 *     apologises, and a TTS call could fail the same way.
 *   - At most once per call. Fail-open: a missing / invalid file or a playout
 *     error logs one line and leaves today's ending untouched. Never throws.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { RealtimeProvider } from './realtime-provider.js';
import { parseWorkerWav } from './wav.js';

export const REFUSAL_LANGUAGES = ['fr', 'en', 'he'] as const;
export type RefusalLanguage = (typeof REFUSAL_LANGUAGES)[number];
export const REFUSAL_VARIANT = 'neutral';

/** The committed recordings. Resolved from this file, not from the cwd. */
export const REFUSAL_AUDIO_DIR = fileURLToPath(new URL('../assets/refusal/', import.meta.url));

/** The account's primaryLanguage when supported, French otherwise. */
export function refusalLanguage(primaryLanguage: unknown): RefusalLanguage {
  const code = typeof primaryLanguage === 'string' ? primaryLanguage.trim().toLowerCase().slice(0, 2) : '';
  return (REFUSAL_LANGUAGES as readonly string[]).includes(code) ? (code as RefusalLanguage) : 'fr';
}

export function refusalAudioFile(language: RefusalLanguage): string {
  return `${REFUSAL_VARIANT}.${language}.wav`;
}

/** Reads and validates one recording (24 kHz, mono, 16-bit). Throws when missing or invalid. */
export function loadRefusalAudio(language: RefusalLanguage, dir = REFUSAL_AUDIO_DIR): { pcm: Buffer; durationSec: number } {
  const wav = parseWorkerWav(readFileSync(join(dir, refusalAudioFile(language))));
  return { pcm: wav.pcm, durationSec: wav.durationSec };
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

export type RefusalMessageOutcome = 'played' | 'skipped_agent_spoke' | 'skipped_already' | 'failed';

/** Margin on top of the recording's length before a hung playout is abandoned. */
export const PLAYOUT_MARGIN_MS = 5_000;

export interface RefusalMessageDeps {
  provider: RealtimeProvider;
  primaryLanguage: unknown;
  /** True once any agent audio played on this call (greeting included). */
  hasAgentAudio: () => boolean;
  /** Publishes the PCM into the room as the agent's audio; resolves at the end of playout. */
  play: (pcm: Buffer) => Promise<void>;
  /** Closes the line the way end_call does (session close + deleteRoom). */
  hangup: () => Promise<void>;
  remoteLog: RemoteLog;
  load?: (language: RefusalLanguage) => { pcm: Buffer; durationSec: number };
  log?: (line: string) => void;
}

export interface RefusalMessage {
  /** Call when a provider refusal is detected. Never throws, never rejects. */
  onRefusal: () => Promise<RefusalMessageOutcome>;
  /**
   * The playout in flight (resolved when none). A hangup started by another
   * path (fatal-error gate) awaits it before deleting the room, so the
   * message is not cut. Never rejects.
   */
  playout: () => Promise<void>;
}

export function createRefusalMessage(deps: RefusalMessageDeps): RefusalMessage {
  const log = deps.log ?? ((line: string) => console.warn(line));
  const load = deps.load ?? ((language: RefusalLanguage) => loadRefusalAudio(language));
  let started = false;
  let inFlight: Promise<void> = Promise.resolve();

  const run = async (): Promise<RefusalMessageOutcome> => {
    try {
      if (deps.hasAgentAudio()) return 'skipped_agent_spoke';
      const language = refusalLanguage(deps.primaryLanguage);
      let done: () => void = () => {};
      inFlight = new Promise<void>((resolve) => {
        done = resolve;
      });
      try {
        const audio = load(language);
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
        log(`[refusal] message played provider=${deps.provider} language=${language} variant=${REFUSAL_VARIANT}`);
        void Promise.resolve(
          deps.remoteLog(
            'agent',
            'provider_refusal_message_played',
            `Provider ${deps.provider} refused: the caller heard the ${language} "temporarily unavailable" message, then the line closed`,
            'info',
            { provider: deps.provider, language, variant: REFUSAL_VARIANT },
          ),
        ).catch(() => {});
      } finally {
        done();
      }
      try {
        await deps.hangup();
      } catch (e) {
        log(`[refusal] hangup after the message threw (${(e as Error)?.message ?? 'error'})`);
      }
      return 'played';
    } catch (e) {
      // Today's ending: nothing more than this line.
      log(`[refusal] message not played (${(e as Error)?.message ?? 'error'}), call ends as before`);
      return 'failed';
    }
  };

  return {
    onRefusal: async () => {
      if (started) return 'skipped_already';
      started = true;
      return run();
    },
    playout: () => inFlight,
  };
}
