/**
 * Per-turn response times, sent once at call end in /api/calls/end.
 *
 * A turn starts when the caller stops speaking: the SDK's UserStateChanged
 * speaking → listening/away, which on a Realtime session is emitted from the
 * server's input_speech_stopped (@livekit/agents src/voice/agent_activity.ts
 * onInputSpeechStopped, `_updateUserState('listening')`).
 *
 * Two numbers per turn, each with a FIXED method string (pinned by the web):
 * - reply_ms: from that speech_stopped to the agent state becoming
 *   "speaking" (AgentStateChanged newState 'speaking', emitted by
 *   AgentSession._updateAgentState when the reply's first audio frame is
 *   played out, see agent_activity.ts onFirstFrame → tryStartAgentSpeech).
 *   It is playout start on our side: it can lead the audio reaching the phone.
 * - agent_ms: the customer's agent's own time, request sent → answer received,
 *   measured around postToAgent (src/client-agent.ts askClientAgent). Only
 *   when an HTTP response came back (a timeout or a network error is no
 *   answer, so that turn has no agent_ms).
 *
 * Rules:
 * - p50 / max over MEASURED turns only; p50 is not interpolated: for an even
 *   count, the upper of the two middle values. No measured turn → null.
 * - raw integer ms; t_ms is the speech_stopped relative to the call start
 *   (the room join).
 * - `turnMetrics` only on calls with a client agent (T5c clientAgent, lead or
 *   voice); `latencyMetrics` only on calls without one AND with
 *   LATENCY_METRICS on. Otherwise neither key: the payload is unchanged.
 * - Never blocks a call: every entry point swallows its own errors, and a
 *   turn whose figure could not be computed is simply unmeasured.
 * - Logs carry numbers only, never words.
 */

export const AGENT_MS_METHOD = "request sent → answer received, measured by Vox Tamara's server";
export const REPLY_MS_METHOD = "end of caller speech → first reply audio, measured by Vox Tamara's server";

/** At most this many turns are listed in the payload (the first ones). */
export const MAX_LISTED_TURNS = 50;

export interface MeasuredTurn {
  t_ms: number;
  agent_ms?: number;
  reply_ms?: number;
}

export interface TurnMetricsPayload {
  v: 1;
  turns: MeasuredTurn[];
  totalTurns: number;
  measuredAgentTurns: number;
  measuredReplyTurns: number;
  p50AgentMs: number | null;
  maxAgentMs: number | null;
  p50ReplyMs: number | null;
  maxReplyMs: number | null;
}

export interface LatencyMetricsPayload {
  v: 1;
  turns: Array<{ t_ms: number; reply_ms?: number }>;
  totalTurns: number;
  measuredReplyTurns: number;
  p50ReplyMs: number | null;
  maxReplyMs: number | null;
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

export function buildTurnMetrics(turns: MeasuredTurn[]): TurnMetricsPayload {
  const agent = turns.map((t) => t.agent_ms).filter((n): n is number => n !== undefined);
  const reply = turns.map((t) => t.reply_ms).filter((n): n is number => n !== undefined);
  return {
    v: 1,
    turns: turns.slice(0, MAX_LISTED_TURNS).map((t) => ({
      t_ms: t.t_ms,
      ...(t.agent_ms !== undefined ? { agent_ms: t.agent_ms } : {}),
      ...(t.reply_ms !== undefined ? { reply_ms: t.reply_ms } : {}),
    })),
    totalTurns: turns.length,
    measuredAgentTurns: agent.length,
    measuredReplyTurns: reply.length,
    p50AgentMs: p50(agent),
    maxAgentMs: maxOf(agent),
    p50ReplyMs: p50(reply),
    maxReplyMs: maxOf(reply),
  };
}

export function buildLatencyMetrics(turns: MeasuredTurn[]): LatencyMetricsPayload {
  const reply = turns.map((t) => t.reply_ms).filter((n): n is number => n !== undefined);
  return {
    v: 1,
    turns: turns.slice(0, MAX_LISTED_TURNS).map((t) => ({
      t_ms: t.t_ms,
      ...(t.reply_ms !== undefined ? { reply_ms: t.reply_ms } : {}),
    })),
    totalTurns: turns.length,
    measuredReplyTurns: reply.length,
    p50ReplyMs: p50(reply),
    maxReplyMs: maxOf(reply),
  };
}

/** The per-turn log line: numbers only (and '-' for an unmeasured figure). */
export function latencyLogLine(callId: string, turnIndex: number, t: MeasuredTurn): string {
  const n = (v: number | undefined) => (v === undefined ? '-' : String(v));
  return `[latency] call=${callId} turn=${turnIndex} t_ms=${t.t_ms} reply_ms=${n(t.reply_ms)} agent_ms=${n(t.agent_ms)}`;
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
  /** The turn still waiting for its reply's first audio. */
  let awaitingReply: OpenTurn | null = null;
  let agentState = 'initializing';

  return {
    /** The caller stopped speaking (UserStateChanged oldState 'speaking'). */
    speechStopped(): void {
      try {
        const at = now();
        const t_ms = asMs(at - opts.callStartMs);
        if (t_ms === undefined) return;
        const turn: OpenTurn = { t_ms, stoppedAt: at, overlapped: agentState === 'speaking' };
        list.push(turn);
        // A newer turn: the previous one, if still waiting, stays unmeasured.
        awaitingReply = turn.overlapped ? null : turn;
      } catch {
        /* this turn is just not recorded */
      }
    },
    /** AgentStateChanged: 'speaking' closes the waiting turn's reply_ms. */
    agentStateChanged(newState: string | undefined): void {
      try {
        if (!newState) return;
        agentState = newState;
        if (newState !== 'speaking' || !awaitingReply) return;
        const turn = awaitingReply;
        awaitingReply = null;
        const ms = asMs(now() - turn.stoppedAt);
        if (ms !== undefined) turn.reply_ms = ms;
      } catch {
        awaitingReply = null;
      }
    },
    /**
     * One answered request to the customer's agent took `ms` (around
     * postToAgent). Attributed to the turn during which the request was SENT
     * (the last speech_stopped before now - ms); a request before any turn
     * (the opening line) is not attributed. The first request of a turn wins.
     */
    agentAnswered(ms: number): void {
      try {
        const agentMs = asMs(ms);
        if (agentMs === undefined) return;
        const sentAt = now() - agentMs;
        for (let i = list.length - 1; i >= 0; i--) {
          const turn = list[i]!;
          if (turn.stoppedAt <= sentAt) {
            if (turn.agent_ms === undefined) turn.agent_ms = agentMs;
            return;
          }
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
          ...(t.reply_ms !== undefined ? { reply_ms: t.reply_ms } : {}),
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
 * - AgentStateChanged → agentStateChanged(newState) ('speaking' = the reply's
 *   first audio frame played out).
 */
export function wireTurnMetrics(
  session: { on(event: never, listener: (ev: unknown) => void): unknown },
  tracker: TurnMetricsTracker,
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
