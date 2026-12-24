/**
 * The caller's audio since the recorded greeting, while the engine that will
 * answer is not known: an engine that takes the call back is given it first,
 * in order, as if it had been listening. In memory only, never logged, at most
 * `limitMs` (the oldest goes first), dropped as soon as it is of no more use.
 * Unit-tested in tests/recorded-greeting-return.test.ts.
 *
 * Taken at `pushAudio`, not at the events sent: what a session leaving the call
 * still receives is kept too, and nothing is cut between two 100 ms events.
 */
interface Frame {
  samplesPerChannel: number;
  sampleRate: number;
}
export interface AudioSession {
  pushAudio(frame: Frame): void;
}

export const CALLER_AUDIO_MS = 30_000;

export function createCallerAudio(limitMs = CALLER_AUDIO_MS) {
  let frames: Frame[] | null = null;
  let ms = 0;
  let truncated = false;
  const drop = () => {
    frames = null;
    ms = 0;
    truncated = false;
  };
  const length = (f: Frame) => (f.samplesPerChannel / f.sampleRate) * 1000;
  const add = (f: Frame) => {
    if (!frames) return;
    frames.push(f);
    ms += length(f);
    while (ms > limitMs) {
      ms -= length(frames.shift()!);
      truncated = true;
    }
  };
  return {
    /** Keeps what this session receives from now on, after what is already kept. */
    keepFrom(session: AudioSession): void {
      if (typeof session.pushAudio !== 'function') return;
      frames ??= [];
      const push = session.pushAudio;
      session.pushAudio = (frame) => {
        try {
          add(frame);
        } catch {
          drop(); // the session still gets its audio
        }
        push.call(session, frame);
      };
    },
    /** Gives what is kept to this session, once. True: it now has every word. */
    giveTo(session: AudioSession, evenTruncated: boolean): boolean {
      const kept = frames;
      const whole = !truncated;
      drop();
      if (!kept?.length || (!whole && !evenTruncated)) return false;
      for (const f of kept) session.pushAudio(f);
      return whole;
    },
    drop,
    keeping: () => frames !== null,
  };
}
