/**
 * Per-turn response times, sent once at call end in /api/calls/end.
 *
 * A turn starts when the caller stops speaking: the SDK's UserStateChanged
 * speaking → listening/away, which on a Realtime session is emitted from the
 * server's input_speech_stopped (@livekit/agents src/voice/agent_activity.ts
 * onInputSpeechStopped, `_updateUserState('listening')`).
 *
 * Figures per turn, each with a FIXED method string (pinned by the web):
 * - reply_ms: from that speech_stopped to the first audio of the REAL answer:
 *   the agent state becoming "speaking" (AgentStateChanged newState
 *   'speaking', emitted by AgentSession._updateAgentState when a speech's
 *   first audio frame is played out, see agent_activity.ts onFirstFrame →
 *   tryStartAgentSpeech), the holding line's own "speaking" excluded.
 * - first_sound_ms: from that speech_stopped to the first audio of anything,
 *   the holding line included. Only on turns held with a holding line
 *   (heldWithFiller); omitted otherwise (there it would equal reply_ms).
 * - agent_ms: the customer's agent's own time, request sent → answer received,
 *   measured around postToAgent (src/client-agent.ts askClientAgent). A
 *   timeout counts as the time actually waited (agentTimedOut: true on that
 *   turn) and counts in p50 / max. A network error or a refused URL leaves
 *   the turn without agent_ms, counted in agentFailedTurns.
 * Both audio figures are playout start on our side: they can lead the audio
 * reaching the phone.
 *
 * The holding line: whoever is about to play it calls fillerStarted() (the
 * "lead" tool's startStall, the "voice" turn's stall timer, the legacy
 * webhook's stall timer). The next "speaking" of that turn is the filler
 * (first_sound_ms), the one after it is the real answer (reply_ms).
 *
 * Rules:
 * - p50 / max over MEASURED turns only; p50 is not interpolated: for an even
 *   count, the upper of the two middle values. No measured turn → null.
 *   First-sound stats cover the heldWithFiller turns only.
 * - raw integer ms; t_ms is the speech_stopped relative to the call start
 *   (the room join).
 * - `turnMetrics` only on calls with a client agent (T5c clientAgent, lead or
 *   voice); `latencyMetrics` only on calls without one AND with
 *   LATENCY_METRICS on. Otherwise neither key: the payload is unchanged.
 * - Never blocks a call: every entry point swallows its own errors, and a
 *   turn whose figure could not be computed is simply unmeasured.
 * - Logs carry numbers only, never words.
 */

export const AGENT_MS_METHOD =
  "request sent → answer received (a timeout counts as the time waited), measured by Vox Tamara's server";
export const REPLY_MS_METHOD =
  "end of caller speech → first audio of the real answer (a holding line excluded), measured by Vox Tamara's server";
export const FIRST_SOUND_MS_METHOD =
  "end of caller speech → first audio of anything, a holding line included, measured by Vox Tamara's server";

/** At most this many turns are listed in the payload (the first ones). */
export const MAX_LISTED_TURNS = 50;

export interface MeasuredTurn {
  t_ms: number;
  agent_ms?: number;
  /** The request timed out: agent_ms is the time waited. */
  agentTimedOut?: true;
  reply_ms?: number;
  /** Only when heldWithFiller. */
  first_sound_ms?: number;
  /** A holding line was spoken on this turn. */
  heldWithFiller?: true;
  /** Internal: a request failed (network / refused) — summary only, never listed. */
  agentFailed?: true;
}

export interface TurnMetricsPayload {
  v: 1;
  turns: Array<Omit<MeasuredTurn, 'agentFailed'>>;
  totalTurns: number;
  measuredAgentTurns: number;
  measuredReplyTurns: number;
  measuredFirstSoundTurns: number;
  agentFailedTurns: number;
  p50AgentMs: number | null;
  maxAgentMs: number | null;
  p50ReplyMs: number | null;
  maxReplyMs: number | null;
  p50FirstSoundMs: number | null;
  maxFirstSoundMs: number | null;
}

export interface LatencyMetricsPayload {
  v: 1;
  turns: Array<{ t_ms: number; reply_ms?: number; first_sound_ms?: number; heldWithFiller?: true }>;
  totalTurns: number;
  measuredReplyTurns: number;
  measuredFirstSoundTurns: number;
  p50ReplyMs: number | null;
  maxReplyMs: number | null;
  p50FirstSoundMs: number | null;
  maxFirstSoundMs: number | null;
}

/** The worker switch for `latencyMetrics`. Unset (or anything else) = off. */
export function latencyMetricsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env['LATENCY_METRICS'];
  return v === '1' || v === 'true';
}

/** Median without interpolation: the upper middle value for an even count. */
export function p50(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

export function maxOf(values: number[]): number | null {
  if (values.length === 0) return null;
  return Math.max(...values);
}

const asMs = (n: unknown): number | undefined =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined;

const defined = (xs: Array<number | undefined>): number[] => xs.filter((n): n is number => n !== undefined);

/** First-sound figures of the heldWithFiller turns only. */
const firstSounds = (turns: MeasuredTurn[]): number[] =>
  defined(turns.filter((t) => t.heldWithFiller).map((t) => t.first_sound_ms));

const audioKeys = (t: MeasuredTurn) => ({
  ...(t.reply_ms !== undefined ? { reply_ms: t.reply_ms } : {}),
  ...(t.heldWithFiller && t.first_sound_ms !== undefined ? { first_sound_ms: t.first_sound_ms } : {}),
  ...(t.heldWithFiller ? { heldWithFiller: true as const } : {}),
});

export function buildTurnMetrics(turns: MeasuredTurn[]): TurnMetricsPayload {
  const agent = defined(turns.map((t) => t.agent_ms));
  const reply = defined(turns.map((t) => t.reply_ms));
  const first = firstSounds(turns);
  return {
    v: 1,
    turns: turns.slice(0, MAX_LISTED_TURNS).map((t) => ({
      t_ms: t.t_ms,
      ...(t.agent_ms !== undefined ? { agent_ms: t.agent_ms } : {}),
      ...(t.agent_ms !== undefined && t.agentTimedOut ? { agentTimedOut: true as const } : {}),
      ...audioKeys(t),
    })),
    totalTurns: turns.length,
    measuredAgentTurns: agent.length,
    measuredReplyTurns: reply.length,
    measuredFirstSoundTurns: first.length,
    agentFailedTurns: turns.filter((t) => t.agentFailed && t.agent_ms === undefined).length,
    p50AgentMs: p50(agent),
    maxAgentMs: maxOf(agent),
    p50ReplyMs: p50(reply),
    maxReplyMs: maxOf(reply),
    p50FirstSoundMs: p50(first),
    maxFirstSoundMs: maxOf(first),
  };
}

export function buildLatencyMetrics(turns: MeasuredTurn[]): LatencyMetricsPayload {
  const reply = defined(turns.map((t) => t.reply_ms));
  const first = firstSounds(turns);
  return {
    v: 1,
    turns: turns.slice(0, MAX_LISTED_TURNS).map((t) => ({ t_ms: t.t_ms, ...audioKeys(t) })),
    totalTurns: turns.length,
    measuredReplyTurns: reply.length,
    measuredFirstSoundTurns: first.length,
    p50ReplyMs: p50(reply),
    maxReplyMs: maxOf(reply),
    p50FirstSoundMs: p50(first),
    maxFirstSoundMs: maxOf(first),
  };
}

/** The per-turn log line: numbers only ('-' for an unmeasured figure, 0/1 flags). */
export function latencyLogLine(callId: string, turnIndex: number, t: MeasuredTurn): string {
  const n = (v: number | undefined) => (v === undefined ? '-' : String(v));
  const firstSound = t.heldWithFiller ? t.first_sound_ms : undefined;
  return (
    `[latency] call=${callId} turn=${turnIndex} t_ms=${t.t_ms} reply_ms=${n(t.reply_ms)} agent_ms=${n(t.agent_ms)}` +
    ` first_sound_ms=${n(firstSound)} filler=${t.heldWithFiller ? 1 : 0} timeout=${t.agent_ms !== undefined && t.agentTimedOut ? 1 : 0}`
  );
}

/**
 * The /api/calls/end metric keys for this call: `turnMetrics` with a client
 * agent, `latencyMetrics` without one when the switch is on, else nothing
 * (undefined: the payload stays exactly as before).
 */
export function callMetricsFields(
  turns: MeasuredTurn[],
  opts: { hasClientAgent: boolean; latencyMetricsOn: boolean },
): { turnMetrics?: TurnMetricsPayload; latencyMetrics?: LatencyMetricsPayload } | undefined {
  try {
    if (opts.hasClientAgent) return { turnMetrics: buildTurnMetrics(turns) };
    if (opts.latencyMetricsOn) return { latencyMetrics: buildLatencyMetrics(turns) };
  } catch {
    /* metrics never block the call-end post */
  }
  return undefined;
}

/** How one request to the customer's agent ended (see agentTimingOf in src/client-agent.ts). */
export interface AgentTiming {
  /** Time waited, request sent → answer (or → the deadline on a timeout). */
  agentMs?: number;
  timedOut?: boolean;
  /** Network error, refused URL or a thrown error: no figure. */
  failed?: boolean;
  /** Whole elapsed time, used to place a failed request in its turn. */
  elapsedMs?: number;
}

interface OpenTurn extends MeasuredTurn {
  stoppedAt: number;
  /** The agent was already speaking when the caller stopped: no clean reply start. */
  overlapped: boolean;
}

/**
 * One per call. Feed it the SDK events; read `turns()` at call end.
 * Every method is fail-open: it never throws.
 */
export function createTurnMetricsTracker(opts: { callStartMs: number; now?: () => number }) {
  const now = opts.now ?? Date.now;
  const list: OpenTurn[] = [];
  /** The turn still waiting for its real answer's first audio. */
  let awaitingReply: OpenTurn | null = null;
  /** The next "speaking" of awaitingReply is the holding line, not the answer. */
  let fillerPending = false;
  let agentState = 'initializing';

  return {
    /** The caller stopped speaking (UserStateChanged oldState 'speaking'). */
    speechStopped(): void {
      try {
        fillerPending = false;
        const at = now();
        const t_ms = asMs(at - opts.callStartMs);
        if (t_ms === undefined) {
          awaitingReply = null;
          return;
        }
        const turn: OpenTurn = { t_ms, stoppedAt: at, overlapped: agentState === 'speaking' };
        list.push(turn);
        // A newer turn: the previous one, if still waiting, stays unmeasured.
        awaitingReply = turn.overlapped ? null : turn;
      } catch {
        awaitingReply = null;
      }
    },
    /** A holding line is about to play for the turn awaiting its answer. */
    fillerStarted(): void {
      try {
        const turn = awaitingReply;
        if (!turn || turn.reply_ms !== undefined) return;
        turn.heldWithFiller = true;
        if (turn.first_sound_ms === undefined) fillerPending = true;
      } catch {
        /* unmeasured */
      }
    },
    /** AgentStateChanged: 'speaking' is the filler's sound or the real answer. */
    agentStateChanged(newState: string | undefined): void {
      try {
        if (!newState) return;
        agentState = newState;
        if (newState !== 'speaking' || !awaitingReply) return;
        const turn = awaitingReply;
        const ms = asMs(now() - turn.stoppedAt);
        if (fillerPending) {
          fillerPending = false;
          if (ms !== undefined) turn.first_sound_ms = ms;
          return;
        }
        awaitingReply = null;
        if (ms !== undefined) turn.reply_ms = ms;
      } catch {
        awaitingReply = null;
        fillerPending = false;
      }
    },
    /**
     * One finished request to the customer's agent. Attributed to the turn
     * during which it was SENT (the last speech_stopped before now − the time
     * waited); a request before any turn (the opening line) is not
     * attributed. The first figure of a turn wins.
     */
    agentAnswered(timing: AgentTiming): void {
      try {
        const agentMs = asMs(timing.agentMs);
        const waited = agentMs ?? asMs(timing.elapsedMs) ?? 0;
        if (agentMs === undefined && !timing.failed) return;
        const sentAt = now() - waited;
        for (let i = list.length - 1; i >= 0; i--) {
          const turn = list[i]!;
          if (turn.stoppedAt > sentAt) continue;
          if (agentMs !== undefined) {
            if (turn.agent_ms === undefined) {
              turn.agent_ms = agentMs;
              if (timing.timedOut) turn.agentTimedOut = true;
            }
          } else {
            turn.agentFailed = true;
          }
          return;
        }
      } catch {
        /* unmeasured */
      }
    },
    /** The turns so far, as plain figures. */
    turns(): MeasuredTurn[] {
      try {
        return list.map((t) => ({
          t_ms: t.t_ms,
          ...(t.agent_ms !== undefined ? { agent_ms: t.agent_ms } : {}),
          ...(t.agentTimedOut ? { agentTimedOut: true as const } : {}),
          ...(t.reply_ms !== undefined ? { reply_ms: t.reply_ms } : {}),
          ...(t.first_sound_ms !== undefined ? { first_sound_ms: t.first_sound_ms } : {}),
          ...(t.heldWithFiller ? { heldWithFiller: true as const } : {}),
          ...(t.agentFailed ? { agentFailed: true as const } : {}),
        }));
      } catch {
        return [];
      }
    },
  };
}

export type TurnMetricsTracker = ReturnType<typeof createTurnMetricsTracker>;

/** Logs one numbers-only line per turn. Never throws. */
export function logTurnLatencies(callId: string, turns: MeasuredTurn[], log: (line: string) => void = console.log): void {
  try {
    turns.forEach((t, i) => log(latencyLogLine(callId, i + 1, t)));
  } catch {
    /* logging never blocks the call end */
  }
}

/** The SDK event names used (voice.AgentSessionEventTypes, @livekit/agents src/voice/events.ts). */
export const USER_STATE_CHANGED = 'user_state_changed';
export const AGENT_STATE_CHANGED = 'agent_state_changed';

/**
 * Wires the tracker to an AgentSession:
 * - UserStateChanged oldState 'speaking' → speechStopped() (the Realtime
 *   server's input_speech_stopped, agent_activity.ts onInputSpeechStopped);
 * - AgentStateChanged → agentStateChanged(newState) ('speaking' = a speech's
 *   first audio frame played out).
 */
export function wireTurnMetrics(
  session: { on(event: never, listener: (ev: unknown) => void): unknown },
  tracker: Pick<TurnMetricsTracker, 'speechStopped' | 'agentStateChanged'>,
): void {
  const on = session.on.bind(session) as (event: string, listener: (ev: unknown) => void) => unknown;
  on(USER_STATE_CHANGED, (ev) => {
    try {
      if ((ev as { oldState?: string } | null)?.oldState === 'speaking') tracker.speechStopped();
    } catch {
      /* fail-open */
    }
  });
  on(AGENT_STATE_CHANGED, (ev) => {
    try {
      tracker.agentStateChanged((ev as { newState?: string } | null)?.newState);
    } catch {
      /* fail-open */
    }
  });
}
