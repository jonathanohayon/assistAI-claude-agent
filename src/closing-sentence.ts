/**
 * One short sentence before WE hang up (long silence, maximum duration), said
 * by the live engine, then the line closes. Unit-tested in
 * tests/closing-sentence.test.ts.
 *
 * Rules:
 *   - The line always closes, whatever the engine does: `startMs` to start
 *     speaking, `totalMs` in all, and a reply that fails closes at once.
 *   - Only the SILENCE sentence can be cancelled: a caller who speaks up to the
 *     last moment (trailing window included) keeps the call. A maximum
 *     duration is a maximum.
 *   - One at a time, one close. Never throws.
 */
import type { SessionOrigin } from './types.js';
import { isVoiceTestScope, type VoiceTestSession } from './voice-test.js';

export type ClosingKind = 'silence' | 'max_duration';

/**
 * startMs: a healthy engine starts within 1 to 2 s of a request; 4 s is twice
 * that. The maximum duration can fall while the caller is talking, and the SDK
 * holds a reply until they pause: 8 s leaves them the end of a sentence.
 * totalMs: startMs + about 6 s, the longest sentence (13 words) at normal pace.
 */
export const CLOSING_LIMITS: Readonly<Record<ClosingKind, { startMs: number; totalMs: number }>> = Object.freeze({
  silence: { startMs: 4_000, totalMs: 10_000 },
  max_duration: { startMs: 8_000, totalMs: 14_000 },
});

/**
 * Which calls get the sentence. Calls WE place (campaign, outbound test) keep
 * today's wordless end: "feel free to call back" is wrong there, and it would
 * land on voicemails. A test microphone session too (the browser shows the
 * end), except one scoped to the reception, which runs like a real call.
 */
export function speaksClosingSentence(originKind: SessionOrigin['kind'], voiceTest: VoiceTestSession | null): boolean {
  if (originKind === 'campaign' || originKind === 'outbound_test') return false;
  return !voiceTest || isVoiceTestScope(voiceTest.scope);
}

export interface ClosingSentenceDeps {
  /** Asks the engine for the sentence; resolves when its playout ended (or failed). */
  say: (kind: ClosingKind) => Promise<unknown>;
  /** Closes the line (closeSession: idempotent). */
  close: (reason: string) => Promise<void> | void;
  /** After the last word: time for the SIP buffer to drain. */
  trailingMs: number;
  limits?: typeof CLOSING_LIMITS;
  log?: (line: string) => void;
}

export interface ClosingSentence {
  /** Says the sentence, then closes with `reason`. No-op while one is running. */
  start: (kind: ClosingKind, reason: string) => void;
  /** True from the request to the close (or the cancellation). */
  active: () => boolean;
  /** The agent's audio started. */
  agentSpeaking: () => void;
  /** The caller spoke: cancels a silence hang-up. True when it did. */
  callerSpoke: () => boolean;
}

export function createClosingSentence(deps: ClosingSentenceDeps): ClosingSentence {
  const log = deps.log ?? ((line: string) => console.log(line));
  const limits = deps.limits ?? CLOSING_LIMITS;
  type Run = { kind: ClosingKind; spoke: boolean; ended: boolean; timers: Array<ReturnType<typeof setTimeout>> };
  let run: Run | null = null;

  const clear = (r: Run) => {
    for (const t of r.timers) clearTimeout(t);
    r.timers = [];
  };

  const start = (kind: ClosingKind, reason: string): void => {
    if (run) return;
    const r: Run = { kind, spoke: false, ended: false, timers: [] };
    run = r;
    const end = (how: 'said' | 'not_said' | 'capped') => {
      if (r.ended || run !== r) return;
      r.ended = true;
      clear(r);
      const close = () => {
        if (run !== r) return; // cancelled in the trailing window
        clear(r);
        log(`[closing] kind=${kind} sentence=${how}`);
        void Promise.resolve(deps.close(reason)).catch(() => {});
      };
      if (r.spoke) r.timers.push(setTimeout(close, deps.trailingMs));
      else close();
    };
    r.timers.push(
      setTimeout(() => {
        if (!r.spoke) end('not_said');
      }, limits[kind].startMs),
      setTimeout(() => end('capped'), limits[kind].totalMs),
    );
    const settled = () => end(r.spoke ? 'said' : 'not_said');
    try {
      deps.say(kind).then(settled, settled);
    } catch {
      settled();
    }
  };

  return {
    start,
    active: () => run !== null,
    agentSpeaking: () => {
      if (run) run.spoke = true;
    },
    callerSpoke: () => {
      if (run?.kind !== 'silence') return false;
      clear(run);
      run = null;
      log('[closing] kind=silence cancelled: the caller spoke');
      return true;
    },
  };
}
