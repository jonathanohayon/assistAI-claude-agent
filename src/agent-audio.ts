/**
 * What the caller has heard, by source. The pre-rendered greeting is OUR
 * audio: it plays even when the realtime engine never connected, so it proves
 * nothing about the engine. Counting it as the engine's audio used to disable
 * the failover behind it. Unit-tested in tests/agent-audio.test.ts.
 *   - heard(): the caller heard anything → a lost call says "ending this call",
 *     not "unavailable";
 *   - engineSpoke(): the engine itself spoke → no failover any more.
 */
export interface AgentAudio {
  openerStarted: () => void;
  openerEnded: () => void;
  /** AgentStateChanged → 'speaking'. */
  speaking: () => void;
  heard: () => boolean;
  engineSpoke: () => boolean;
  openerPlaying: () => boolean;
  /** Milliseconds since the pre-rendered greeting ended; null when none was heard to its end. */
  sinceOpenerMs: () => number | null;
}

export function createAgentAudio(now: () => number = Date.now): AgentAudio {
  let playing = false;
  let openerHeard = false;
  let openerEndedAt: number | null = null;
  let engine = false;
  return {
    openerStarted: () => {
      playing = true;
    },
    openerEnded: () => {
      if (playing && openerHeard) openerEndedAt = now();
      playing = false;
    },
    speaking: () => {
      if (playing) openerHeard = true;
      else engine = true;
    },
    heard: () => engine || openerHeard,
    engineSpoke: () => engine,
    openerPlaying: () => playing,
    sinceOpenerMs: () => (openerEndedAt === null ? null : now() - openerEndedAt),
  };
}

/** Past this, the caller may have answered the greeting to a dead engine. */
export const OPENER_FRESH_MS = 1_500;

/**
 * The fallback agent's opening when the caller already heard the greeting:
 *   - 'greet': nothing was heard, the normal greeting;
 *   - 'listen': the greeting has just ended, the caller's turn;
 *   - 'resume': it ended a while ago, their words may be lost: ask again.
 */
export function openingAfterFailover(sinceOpenerMs: number | null): 'greet' | 'listen' | 'resume' {
  if (sinceOpenerMs === null) return 'greet';
  return sinceOpenerMs <= OPENER_FRESH_MS ? 'listen' : 'resume';
}

/** Appended to the fallback agent's instructions: it did not say the greeting itself. */
export function alreadyGreetedBlock(openerText: string): string {
  return `The caller has already heard your greeting: «${openerText}». Do not greet again.`;
}

export const RESUME_INSTRUCTIONS =
  'The caller has already heard the greeting, but the line had a short cut and you may have missed their words. ' +
  "In one short sentence, in the call's language, apologise and ask them to say again what they need. Do not greet again and call no tool in this reply.";
