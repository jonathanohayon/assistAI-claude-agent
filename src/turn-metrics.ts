/**
 * Per-turn response times, sent once at call end in /api/calls/end.
 *
 * ONE DEFINITION, everywhere: "the answer" means the words that come from the
 * CUSTOMER'S AGENT, never a phrase said while waiting.
 * - "lead" (tool mode): the answer is the FIRST speech the model starts after
 *   the ask_client_agent tool returned the agent's answer (the function
 *   output). Any model speech before that (its own "let me check") is a phrase
 *   said while waiting, like our holding line.
 * - "voice" (verbatim mode): the answer is the verbatim speech of the agent's
 *   reply (the apology said when the agent gave nothing is not an answer).
 * - When the worker cannot tell which speech carries the answer for a turn,
 *   reply_ms is never guessed: the turn counts in unmeasuredReplyTurns.
 * - Calls with no client agent (latencyMetrics only, our own analysis): the
 *   answer is the first speech after the caller's turn ("own" brain), or the
 *   same rules as above for the tamaravox tool and the legacy webhook.
 *
 * A turn starts when the caller stops speaking: the SDK's UserStateChanged
 * speaking → listening/away, which on a Realtime session is emitted from the
 * server's input_speech_stopped (@livekit/agents src/voice/agent_activity.ts
 * onInputSpeechStopped, `_updateUserState('listening')`).
 *
 * Audio onsets are taken PER SPEECH, from the speech's own first played frame:
 * every assistant ChatMessage carries `metrics.startedSpeakingAt`, set by that
 * speech's onFirstFrame (say(): agent_activity.ts ttsTask → onFirstFrame
 * :3645-3646 → metrics :3746-3747; Realtime reply: onFirstFrame :4646-4649 →
 * metrics :4883-4884), and reaches us in ConversationItemAdded. So two speeches
 * chained with no gap still have two onsets. Our "lead" holding line is said
 * with addToChatCtx:false (no message): only its AgentStateChanged 'speaking'
 * is seen, which feeds first_sound_ms only.
 *
 * Figures per turn, each with a FIXED method string (pinned by the web):
 * - reply_ms: speech_stopped → the first audio of the answer (definition above).
 * - first_sound_ms: speech_stopped → the first audio of anything, a phrase
 *   said while waiting included. Only on heldWithFiller turns (a holding line
 *   or a model speech before the tool result); omitted otherwise.
 * - agent_ms: the customer's agent's own time, request sent → answer received,
 *   measured around postToAgent (src/client-agent.ts askClientAgent). A
 *   timeout counts as the time actually waited (agentTimedOut: true) and counts
 *   in p50 / max. A network error or a refused URL leaves the turn without
 *   agent_ms, counted in agentFailedTurns.
 * Audio figures are playout start on our side: they can lead the audio
 * reaching the phone.
 *
 * Rules:
 * - p50 / max over MEASURED turns only; p50 is not interpolated: for an even
 *   count, the upper of the two middle values. No measured turn → null.
 *   First-sound stats cover the heldWithFiller turns only.
 * - unmeasuredReplyTurns: turns that had an answer (lead: the tool returned
 *   the agent's answer; voice: the answer was spoken; own brain: every turn)
 *   but no measurable onset for it. A turn with no answer from the customer's
 *   agent (the model answered alone, the agent failed) has no reply_ms and is
 *   not counted there.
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
  "end of caller speech → first audio of the customer agent's answer (any phrase said while waiting excluded), measured by Vox Tamara's server";
export const FIRST_SOUND_MS_METHOD =
  "end of caller speech → first audio of anything, a phrase said while waiting included, measured by Vox Tamara's server";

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
  /** A phrase was said while waiting on this turn. */
  heldWithFiller?: true;
  /** Internal: a request failed (network / refused) — summary only, never listed. */
  agentFailed?: true;
  /** Internal: an answer existed but its onset could not be told — summary only. */
  replyUnmeasured?: true;
}

export interface TurnMetricsPayload {
  v: 1;
  turns: Array<Omit<MeasuredTurn, 'agentFailed' | 'replyUnmeasured'>>;
  totalTurns: number;
  measuredAgentTurns: number;
  measuredReplyTurns: number;
  unmeasuredReplyTurns: number;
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
  unmeasuredReplyTurns: number;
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

const unmeasuredReplies = (turns: MeasuredTurn[]): number =>
  turns.filter((t) => t.replyUnmeasured && t.reply_ms === undefined).length;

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
    unmeasuredReplyTurns: unmeasuredReplies(turns),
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
    unmeasuredReplyTurns: unmeasuredReplies(turns),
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

/**
 * Which speech is the answer (see the definition at the top):
 * - 'tool': the first speech started after answerReady() (the tool output);
 * - 'verbatim': the first speech started after answerReady() (the answer
 *   about to be spoken);
 * - 'own': the first speech after the caller's turn.
 */
export type AnswerMode = 'tool' | 'verbatim' | 'own';

interface OpenTurn {
  t_ms: number;
  stoppedAt: number;
  agent_ms?: number;
  agentTimedOut?: true;
  agentFailed?: true;
  /** Our holding line was started on this turn. */
  holdingLine?: true;
  /** The customer's agent's answer was returned (tool) / is about to be spoken (verbatim). */
  answerAt?: number;
  /** The first AgentStateChanged 'speaking' at or after stoppedAt (any speech). */
  firstSpeakingAt?: number;
}

/**
 * One per call. Feed it the SDK events and the worker's own marks; read
 * `turns()` at call end. Every method is fail-open: it never throws.
 */
export function createTurnMetricsTracker(opts: { callStartMs: number; mode?: AnswerMode; now?: () => number }) {
  const now = opts.now ?? Date.now;
  const mode: AnswerMode = opts.mode ?? 'own';
  const list: OpenTurn[] = [];
  /** Per-speech onsets (ms, the speech's own first played frame). */
  const onsets: number[] = [];
  let agentState = 'initializing';

  /** The turn whose window [stoppedAt, next stoppedAt) contains `at`. */
  const turnAt = (at: number): OpenTurn | undefined => {
    for (let i = list.length - 1; i >= 0; i--) if (list[i]!.stoppedAt <= at) return list[i];
    return undefined;
  };
  const latest = (): OpenTurn | undefined => list[list.length - 1];

  const figuresOf = (turn: OpenTurn, end: number): MeasuredTurn => {
    const inWindow = onsets.filter((o) => o >= turn.stoppedAt && o < end).sort((a, b) => a - b);
    let replyAt: number | undefined;
    let expected = false;
    if (mode === 'own') {
      expected = true;
      replyAt = inWindow[0];
    } else if (turn.answerAt !== undefined) {
      expected = true;
      replyAt = inWindow.find((o) => o >= turn.answerAt!);
    }
    // A model speech before the tool output is a phrase said while waiting.
    const modelFiller = mode === 'tool' && turn.answerAt !== undefined && inWindow.some((o) => o < turn.answerAt!);
    const held = Boolean(turn.holdingLine) || modelFiller;
    const firstCandidates = defined([turn.firstSpeakingAt, inWindow[0]]);
    const firstAt = firstCandidates.length ? Math.min(...firstCandidates) : undefined;
    const reply = replyAt !== undefined ? asMs(replyAt - turn.stoppedAt) : undefined;
    const first = held && firstAt !== undefined ? asMs(firstAt - turn.stoppedAt) : undefined;
    return {
      t_ms: turn.t_ms,
      ...(turn.agent_ms !== undefined ? { agent_ms: turn.agent_ms } : {}),
      ...(turn.agentTimedOut ? { agentTimedOut: true as const } : {}),
      ...(reply !== undefined ? { reply_ms: reply } : {}),
      ...(first !== undefined ? { first_sound_ms: first } : {}),
      ...(held ? { heldWithFiller: true as const } : {}),
      ...(turn.agentFailed ? { agentFailed: true as const } : {}),
      ...(expected && reply === undefined ? { replyUnmeasured: true as const } : {}),
    };
  };

  return {
    /** The caller stopped speaking (UserStateChanged oldState 'speaking'). */
    speechStopped(): void {
      try {
        const at = now();
        const t_ms = asMs(at - opts.callStartMs);
        if (t_ms === undefined) return;
        list.push({ t_ms, stoppedAt: at });
      } catch {
        /* this turn is just not recorded */
      }
    },
    /** Our holding line is about to play for the current turn. */
    fillerStarted(): void {
      try {
        const turn = latest();
        if (turn) turn.holdingLine = true;
      } catch {
        /* unmeasured */
      }
    },
    /**
     * The customer's agent's answer: returned as the tool output ("lead"), or
     * about to be spoken ("voice"). `requestStartedAt` places it in the turn
     * that asked (default: now). The first mark of a turn wins.
     */
    answerReady(requestStartedAt?: number): void {
      try {
        const at = now();
        const turn = turnAt(typeof requestStartedAt === 'number' && Number.isFinite(requestStartedAt) ? requestStartedAt : at);
        if (turn && turn.answerAt === undefined) turn.answerAt = at;
      } catch {
        /* unmeasured */
      }
    },
    /** One assistant speech started playing at `startedAtMs` (its own first frame). */
    assistantSpeech(startedAtMs: number): void {
      try {
        if (typeof startedAtMs === 'number' && Number.isFinite(startedAtMs) && startedAtMs > 0) onsets.push(startedAtMs);
      } catch {
        /* unmeasured */
      }
    },
    /** AgentStateChanged: the first 'speaking' of the current turn (first sound only). */
    agentStateChanged(newState: string | undefined): void {
      try {
        if (!newState) return;
        const was = agentState;
        agentState = newState;
        if (newState !== 'speaking' || was === 'speaking') return;
        const turn = latest();
        if (turn && turn.firstSpeakingAt === undefined) turn.firstSpeakingAt = now();
      } catch {
        /* unmeasured */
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
        const turn = turnAt(now() - waited);
        if (!turn) return;
        if (agentMs !== undefined) {
          if (turn.agent_ms === undefined) {
            turn.agent_ms = agentMs;
            if (timing.timedOut) turn.agentTimedOut = true;
          }
        } else {
          turn.agentFailed = true;
        }
      } catch {
        /* unmeasured */
      }
    },
    /** The turns so far, as plain figures. */
    turns(): MeasuredTurn[] {
      try {
        return list.map((t, i) => figuresOf(t, list[i + 1]?.stoppedAt ?? Number.POSITIVE_INFINITY));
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
export const CONVERSATION_ITEM_ADDED = 'conversation_item_added';

/**
 * Wires the tracker to an AgentSession:
 * - UserStateChanged oldState 'speaking' → speechStopped() (the Realtime
 *   server's input_speech_stopped, agent_activity.ts onInputSpeechStopped);
 * - AgentStateChanged → agentStateChanged(newState) (first sound only);
 * - ConversationItemAdded, assistant message → assistantSpeech(its own
 *   metrics.startedSpeakingAt, seconds → ms).
 */
export function wireTurnMetrics(
  session: { on(event: never, listener: (ev: unknown) => void): unknown },
  tracker: Pick<TurnMetricsTracker, 'speechStopped' | 'agentStateChanged' | 'assistantSpeech'>,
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
  on(CONVERSATION_ITEM_ADDED, (ev) => {
    try {
      const item = (ev as { item?: { type?: string; role?: string; metrics?: { startedSpeakingAt?: number } } } | null)?.item;
      if (item?.type !== 'message' || item.role !== 'assistant') return;
      const startedAt = item.metrics?.startedSpeakingAt;
      if (typeof startedAt === 'number') tracker.assistantSpeech(startedAt * 1000);
    } catch {
      /* fail-open */
    }
  });
}
