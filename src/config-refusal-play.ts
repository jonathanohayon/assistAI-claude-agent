/**
 * What the caller hears when the web refuses the config (src/config-refusal.ts).
 *
 * Before: every refusal deleted the room without a word, so a caller whose
 * account's trial was over heard the line drop. Now a `trial_exhausted`
 * refusal on a call WE did not place plays the existing neutral recording
 * ("our voice assistant is temporarily unavailable, please call back later",
 * assets/refusal/neutral.{fr,en,he}.wav), then the line closes as before.
 *
 * Rules:
 *   - trial_exhausted only. unknown_number and config_unavailable hang up
 *     without a word (today's behaviour), and so does an outbound call.
 *   - Only the NEUTRAL recording, never an owner.* one (those name a supplier).
 *     No model, no TTS.
 *   - Language: the one the web sent with the refusal (validated in
 *     src/config-refusal.ts, fallback REFUSAL_FALLBACK_LANGUAGE).
 *   - Bounded: the whole play is capped (the recording's length + a margin,
 *     never more than REFUSAL_PLAY_CAP_MS); a stuck playout never holds the room.
 *   - Fail-open: a missing / invalid file or a playout error logs ONE line and
 *     the call ends as before. Never throws.
 *   - A refused call posts nothing else: no transcript, no recap, no minutes
 *     (no postCallEnd / postCampaignResult / postVoiceTestEnd). Only the
 *     `call_refused` event, with `message_played`.
 */
import type { ConfigRefusal } from './config-refusal.js';
import { loadRefusalAudioFile, refusalAudioFile, type RefusalLanguage } from './refusal-message.js';

/** Margin on top of the recording's length before the playout is abandoned. */
export const REFUSAL_PLAY_MARGIN_MS = 2_000;
/** Hard cap on the whole play (publish + playout), whatever the recording. */
export const REFUSAL_PLAY_CAP_MS = 10_000;

type RemoteLog = (
  source: string,
  event: string,
  message: string,
  level: 'info' | 'warn' | 'error',
  metadata: Record<string, unknown>,
) => unknown;

export interface ConfigRefusalDeps {
  reason: ConfigRefusal;
  /** The message's language (ConfigRefusedError.language). */
  language: RefusalLanguage;
  /** True for a call we placed (campaign / outbound test): never played. */
  outbound: boolean;
  /** `call_refused` event text (the origin label, as before). */
  message: string;
  /** `call_refused` metadata as before (reason, origin); message_played is added. */
  metadata: Record<string, unknown>;
  /** Publishes the PCM into the room; resolves at the end of playout. */
  play: (pcm: Buffer) => Promise<void>;
  /** Drops the line (deleteRoom). */
  hangup: () => Promise<void>;
  remoteLog: RemoteLog;
  /** Loads one recording by file name (default: assets/refusal/). */
  load?: (file: string) => { pcm: Buffer; durationSec: number };
  log?: (line: string) => void;
}

/** Whether this refusal plays the neutral message before the hang-up. */
export function playsRefusalMessage(reason: ConfigRefusal, outbound: boolean): boolean {
  return reason === 'trial_exhausted' && !outbound;
}

/** The playout timeout for a recording of `durationSec`. */
export function refusalPlayTimeoutMs(durationSec: number): number {
  const ms = Number.isFinite(durationSec) && durationSec > 0 ? Math.ceil(durationSec * 1000) : 0;
  return Math.min(ms + REFUSAL_PLAY_MARGIN_MS, REFUSAL_PLAY_CAP_MS);
}

/**
 * Plays the neutral message when the refusal calls for it, logs
 * `call_refused` (with message_played), then hangs up. Never throws.
 */
export async function handleConfigRefusal(deps: ConfigRefusalDeps): Promise<{ messagePlayed: boolean }> {
  const log = deps.log ?? ((line: string) => console.warn(line));
  const load = deps.load ?? ((file: string) => loadRefusalAudioFile(file));
  let messagePlayed = false;

  if (playsRefusalMessage(deps.reason, deps.outbound)) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Always the neutral recording (never an owner.* one).
      const audio = load(refusalAudioFile(deps.language));
      const playing = deps.play(audio.pcm);
      // A playout abandoned on timeout may still reject later (room deleted).
      playing.catch(() => {});
      await Promise.race([
        playing,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('playout timeout')), refusalPlayTimeoutMs(audio.durationSec));
        }),
      ]);
      messagePlayed = true;
    } catch (e) {
      log(`[call_refused] message not played (${(e as Error)?.message ?? 'error'}), the line drops as before`);
    } finally {
      clearTimeout(timer);
    }
  }

  // Sent before the hang-up, awaited after it: the caller never waits on a
  // slow log (5 s when the web app is down), and the event is still delivered.
  const logged = (async () => {
    await deps.remoteLog('agent', 'call_refused', deps.message, 'error', {
      ...deps.metadata,
      message_played: messagePlayed,
    });
  })().catch(() => {});
  try {
    await deps.hangup();
  } catch (e) {
    log(`[call_refused] hangup threw (${(e as Error)?.message ?? 'error'})`);
  }
  await logged;
  return { messagePlayed };
}
