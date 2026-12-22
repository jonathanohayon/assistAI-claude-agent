/**
 * T5c: what the caller just said, and in which language, for the customer's
 * agent ("lead" tool and "voice" turns alike).
 *
 * Why a tracker: on a Realtime session the caller's final transcript
 * (input_audio_transcription.completed → UserInputTranscribed) is computed in
 * parallel with the model's response. The model can call ask_client_agent
 * BEFORE the transcript of the very turn that led to the call has landed, so
 * reading "the last user line of the transcript" at that moment returns the
 * previous turn, or "" on the first one. The tracker knows a turn is still
 * being transcribed (the caller stopped speaking after the last final
 * transcript) and lets the tool wait for it, for a bounded time.
 *
 * Barge-in over the greeting: the caller's speech reaches the server as
 * several short segments (the part said over the greeting is muted or
 * silenced, the rest is cut by the server VAD), each with its own
 * speech_stopped and its own final transcript, delivered in any order. So the
 * tracker counts the turns still being transcribed: a final transcript of an
 * EARLIER segment (often empty: a clipped fragment) no longer ends the wait
 * for the segment that actually led to the tool call. And when no final text
 * is in by the end of the wait, the newest interim transcript (the deltas the
 * voice path's UserInputTranscribed stream also carries) is used, so a caller
 * who spoke is never sent as "".
 *
 * Stable interim: on Realtime the final usually lands after the tool call, so
 * waiting for it cost ~1 s on most lead turns. An interim with no new delta
 * for STABLE_MS is taken right away ("interim-stable"); the final, when it
 * lands, still records the corrected words for the next turn.
 *
 * Final BEFORE the stop (GPT-Live, `finalBeforeStop`): that plugin emits a
 * turn's final transcript and only then its speech_stopped
 * (gpt_live_model.js endSpeech). The stop must not open a wait for a text that
 * is already here: it cost the full CALLER_SAID_WAIT_MS on every question
 * (measured 22/12, 5 of 5). Only on that engine: elsewhere a final seen with
 * no stop pending can be an earlier turn's, and skipping the wait would send
 * the PREVIOUS question.
 */

import { sniffLang } from './lang-sniff.js';

/**
 * Longest wait for the transcript of the turn that led to the tool call.
 * Unchanged (1 s): the lead budget is 2.5 s in all, and the interim fallback
 * covers a transcript later than that.
 */
export const CALLER_SAID_WAIT_MS = 1000;

/**
 * An interim transcript with no new delta for this long is taken as the
 * caller's words without waiting for the final (source "interim-stable").
 * On Realtime the final usually lands after the tool call, so waiting for it
 * added ~1 s to most lead turns. Still capped by CALLER_SAID_WAIT_MS.
 */
export const STABLE_MS = 250;

/** Where `callerSaid` came from (logged, never the words themselves). */
export type CallerSaidSource = 'final' | 'interim' | 'interim-stable' | 'none';

/** Time from a turn's speech_stopped to its final transcript, or 'pending'. */
export type FinalAfterMs = number | 'pending';

/** The lead tool's log line: numbers and the source only, never the words. */
export function callerSaidLogLine(said: { source: CallerSaidSource; waitedMs: number; finalAfterMs: FinalAfterMs }): string {
  return `[client_agent] caller_said source=${said.source} waited_ms=${said.waitedMs} final_after_ms=${said.finalAfterMs}`;
}

/** The late final of a turn whose caller_said line said "pending". */
export function finalAfterLogLine(finalAfterMs: number, turn: number): string {
  return `[client_agent] final_after_ms=${finalAfterMs} turn=${turn}`;
}

export type CallerTurnTrackerOptions = {
  waitMs?: number;
  stableMs?: number;
  /**
   * Called when the final of a turn lands AFTER callerSaidWithSource reported
   * it 'pending' (one call per such turn): its speech_stopped → final time.
   */
  onLateFinal?: (finalAfterMs: number, turn: number) => void;
  /** The engine serving the call NOW gives a turn's final before its stop (read at each event: a failover changes it). */
  finalBeforeStop?: () => boolean;
};

/**
 * The caller's language for the customer's agent: Hebrew when the caller's
 * last words are Hebrew, else the account's primary language, else 'fr'
 * (the web's default for agent_configs.primary_language). The one source for
 * "lead" and "voice".
 */
export function callerLanguageOf(lastCallerText: string | undefined, primaryLanguage: string | undefined): string {
  return lastCallerText && sniffLang(lastCallerText) === 'he' ? 'he' : primaryLanguage || 'fr';
}

export function createCallerTurnTracker(options: CallerTurnTrackerOptions | number = {}) {
  const opts = typeof options === 'number' ? { waitMs: options } : options;
  const waitMs = opts.waitMs ?? CALLER_SAID_WAIT_MS;
  const stableMs = opts.stableMs ?? STABLE_MS;
  let lastSaid = '';
  /** When the newest interim text last changed (Date.now()). */
  let lastInterimAt = 0;
  /** Re-arms a waiting call's stable timer on each new interim delta. */
  let interimListeners: Array<() => void> = [];
  /**
   * Turns by speech_stopped, oldest first, for final_after_ms. A final ends
   * the oldest one (finals of barge-in segments may come in any order: the
   * timing is then approximate). Not cleared by a timed-out wait, so a late
   * final is still measured; bounded in case finals are lost.
   */
  let turnCount = 0;
  const stopped: Array<{ turn: number; at: number }> = [];
  /** speech_stopped → final per turn (the newest few only). */
  const finalAfter = new Map<number, number>();
  /** Turns reported 'pending' to a tool call, awaiting their late final. */
  const reportedPending = new Set<number>();
  /** Turns the caller ended (speech_stopped) whose final transcript is not in. */
  let outstanding = 0;
  /** One clock for interim and final transcripts: the newest one wins. */
  let seq = 0;
  let lastSaidSeq = -1;
  /** Newest interim text per item still awaiting its final (key '' without an id). */
  const interims = new Map<string, { text: string; seq: number }>();
  let waiters: Array<() => void> = [];
  const finalFirst = (): boolean => opts.finalBeforeStop?.() === true;
  /** finalBeforeStop: a final is in and its own stop is not. */
  let finalAwaitsStop = false;

  const release = () => {
    const w = waiters;
    waiters = [];
    for (const fn of w) fn();
  };

  const read = (): { text: string; source: CallerSaidSource } => {
    let interim: { text: string; seq: number } | undefined;
    for (const v of interims.values()) if (!interim || v.seq > interim.seq) interim = v;
    if (interim && interim.seq > lastSaidSeq) return { text: interim.text, source: 'interim' };
    if (lastSaid) return { text: lastSaid, source: 'final' };
    return { text: '', source: 'none' };
  };

  /** The newest interim of a turn whose final is not in, newer than the last final. */
  const pendingInterim = (): boolean => {
    for (const v of interims.values()) if (v.seq > lastSaidSeq) return true;
    return false;
  };

  /** final_after_ms of the newest turn: its number, or 'pending' (reported). */
  const finalAfterOfNewestTurn = (): FinalAfterMs => {
    if (turnCount === 0) return 'pending';
    const ms = finalAfter.get(turnCount);
    if (ms !== undefined) return ms;
    reportedPending.add(turnCount);
    for (const k of reportedPending) if (k <= turnCount - 8) reportedPending.delete(k);
    return 'pending';
  };

  const callerSaidWithSource = async (): Promise<{
    text: string;
    source: CallerSaidSource;
    waitedMs: number;
    finalAfterMs: FinalAfterMs;
  }> => {
    // finalBeforeStop: words newer than the last final are a turn still being
    // spoken or closed, whatever the stops say: waited for like any other.
    if (outstanding === 0 && !(finalFirst() && pendingInterim())) return { ...read(), waitedMs: 0, finalAfterMs: finalAfterOfNewestTurn() };
    const started = Date.now();
    const how = await new Promise<'final' | 'timeout' | 'stable'>((resolve) => {
      let stableTimer: ReturnType<typeof setTimeout> | undefined;
      const done = (r: 'final' | 'timeout' | 'stable') => {
        clearTimeout(timer);
        clearTimeout(stableTimer);
        waiters = waiters.filter((w) => w !== onRelease);
        interimListeners = interimListeners.filter((l) => l !== armStable);
        resolve(r);
      };
      const onRelease = () => done('final');
      // A non-empty interim with no new delta for stableMs wins early.
      const armStable = () => {
        clearTimeout(stableTimer);
        if (!pendingInterim()) return;
        const left = Math.max(0, stableMs - (Date.now() - lastInterimAt));
        stableTimer = setTimeout(() => done('stable'), left);
      };
      const timer = setTimeout(() => done('timeout'), waitMs);
      waiters.push(onRelease);
      interimListeners.push(armStable);
      armStable();
    });
    // Turns given up on are not awaited again by the next tool call; a late
    // final transcript still updates the caller's last words. A stable
    // interim keeps them pending: their final is on its way.
    if (how === 'timeout') outstanding = 0;
    const r = read();
    const source: CallerSaidSource = how === 'stable' && r.source === 'interim' ? 'interim-stable' : r.source;
    return { text: r.text, source, waitedMs: Date.now() - started, finalAfterMs: finalAfterOfNewestTurn() };
  };

  return {
    /** The caller stopped speaking: a final transcript is on its way. */
    speechEnded(): void {
      turnCount += 1;
      if (finalAwaitsStop && finalFirst()) {
        // This turn's final came just before: nothing to wait for.
        finalAwaitsStop = false;
        finalAfter.set(turnCount, 0);
        for (const k of finalAfter.keys()) if (k <= turnCount - 8) finalAfter.delete(k);
        return;
      }
      outstanding += 1;
      stopped.push({ turn: turnCount, at: Date.now() });
      if (stopped.length > 8) stopped.shift();
    },
    /** A partial transcript (the accumulated deltas) of item `itemId`. */
    interimTranscript(text: string, itemId?: string | null): void {
      const t = text.trim();
      if (!t) return;
      const key = itemId ?? '';
      // The same text again is not a new delta: it does not reset stability.
      if (interims.get(key)?.text === t) return;
      interims.set(key, { text: t, seq: seq++ });
      // New words: the next stop is theirs, not the last final's.
      finalAwaitsStop = false;
      lastInterimAt = Date.now();
      for (const l of [...interimListeners]) l();
    },
    /**
     * A final transcript (empty text too: it ends one pending turn). An empty
     * final keeps that item's interim text, if any, as the caller's words.
     */
    finalTranscript(text: string, itemId?: string | null): void {
      const key = itemId ?? '';
      const t = text.trim();
      const interim = interims.get(key);
      interims.delete(key);
      if (t) {
        lastSaid = t;
        lastSaidSeq = seq++;
      } else if (interim && interim.seq > lastSaidSeq) {
        // Its words, at the time they were heard: never over a newer final.
        lastSaid = interim.text;
        lastSaidSeq = interim.seq;
      }
      const turn = stopped.shift();
      finalAwaitsStop = !turn && finalFirst();
      if (turn) {
        const ms = Date.now() - turn.at;
        finalAfter.set(turn.turn, ms);
        for (const k of finalAfter.keys()) if (k <= turn.turn - 8) finalAfter.delete(k);
        if (reportedPending.delete(turn.turn)) opts.onLateFinal?.(ms, turn.turn);
      }
      if (outstanding > 0) outstanding -= 1;
      if (outstanding === 0) release();
    },
    /**
     * The caller's last words. When a turn is still being transcribed, waits
     * for it (at most `waitMs`), then returns the newest of: the last final
     * transcript, or the interim text of a turn whose final is still missing.
     * Never rejects, never invents: "" only when nothing was transcribed.
     */
    callerSaidWithSource,
    async callerSaid(): Promise<string> {
      return (await callerSaidWithSource()).text;
    },
    get pending(): boolean {
      return outstanding > 0;
    },
  };
}

export type CallerTurnTracker = ReturnType<typeof createCallerTurnTracker>;
