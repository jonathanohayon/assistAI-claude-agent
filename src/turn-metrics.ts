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
 * - The reply PARTITION (see ReplyCategory): every turn lands in exactly one
 *   of measuredReplyTurns, unmeasuredReplyTurns, agentTimedOutTurns,
 *   agentFailedTurns, turnsWithoutAgent; they sum to totalTurns (all turns,
 *   not only the 50 listed). The LAST request sent during a turn decides the
 *   category. agent_ms = the caller's real wait for the agent: the FIRST
 *   request sent → the LAST request's outcome (agentTimedOut if ANY request
 *   timed out, agentRetried when > 1 request). A timeout is in
 *   agentTimedOutTurns for the reply, AND has agent_ms (the time waited) in
 *   the agent stats: measuredAgentTurns = turns with agent_ms is a separate
 *   view. latencyMetrics: measured + unmeasured = total.
 * - turnMetrics.mode = the mode the call was made in ("lead" | "voice"),
 *   recorded at call time from the served clientAgent.
 * - raw integer ms; t_ms is the speech_stopped relative to the call start
 *   (the room join).
 * - `turnMetrics` only on calls with a client agent (T5c clientAgent, lead or
 *   voice); `latencyMetrics` only on calls without one AND with
 *   LATENCY_METRICS on. Otherwise neither key: the payload is unchanged.
 * - Never blocks a call: every entry point swallows its own errors, and a
 *   turn whose figure could not be computed is simply unmeasured.
 * - Logs carry numbers only, never words.
 */
import type { RealtimeProvider } from './realtime-provider.js';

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
  /** A request of this turn timed out: agent_ms includes the time waited. */
  agentTimedOut?: true;
  /** More than one request was sent during this turn. */
  agentRetried?: true;
  reply_ms?: number;
  /** Only when heldWithFiller. */
  first_sound_ms?: number;
  /** A phrase was said while waiting on this turn. */
  heldWithFiller?: true;
  /** Internal: this turn's reply category (the partition) — summary only, never listed. */
  replyCategory?: ReplyCategory;
}

/**
 * The reply partition: EVERY turn lands in exactly one (turnMetrics):
 * measured + unmeasured + agentTimedOut + agentFailed + withoutAgent +
 * callerDiscarded = total. Decided by the LAST request sent during the turn:
 * - 'callerDiscarded': no request, and nothing the agent should have received:
 *   the caller's turn was EMPTY (an empty final transcript), or REPLACED
 *   (overtaken by the caller's next sentence before any request or any reply).
 *   In voice every turn without a request is this (voice always asks).
 * - 'withoutAgent': ONLY "the agent should have been asked and wasn't": in
 *   lead, no request and the model spoke on its own in that turn;
 * - 'agentTimedOut': it timed out (no answer to time; agent_ms = the time waited);
 * - 'agentFailed': no usable answer: network error, refused URL, thrown error,
 *   or a response that was not an answer (non-2xx, bad shape);
 * - 'measured' / 'unmeasured': the agent answered; its speech onset measured or not.
 * latencyMetrics: measured + unmeasured + callerDiscarded = total (no agent
 * view; callerDiscarded = an empty turn with no reply).
 */
export type ReplyCategory =
  | 'measured'
  | 'unmeasured'
  | 'agentTimedOut'
  | 'agentFailed'
  | 'withoutAgent'
  | 'callerDiscarded';

/** The mode the call was made in (the served clientAgent's mode, recorded at call time). */
export type ClientAgentCallMode = 'lead' | 'voice';

export interface TurnMetricsPayload {
  v: 1;
  mode: ClientAgentCallMode;
  turns: Array<Omit<MeasuredTurn, 'replyCategory'>>;
  totalTurns: number;
  measuredAgentTurns: number;
  measuredReplyTurns: number;
  unmeasuredReplyTurns: number;
  agentTimedOutTurns: number;
  agentFailedTurns: number;
  turnsWithoutAgent: number;
  callerTurnsDiscarded: number;
  measuredFirstSoundTurns: number;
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
  callerTurnsDiscarded: number;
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

/** The category of a turn; a turn without one (hand-built) falls back on its reply_ms. */
const categoryOf = (t: MeasuredTurn): ReplyCategory =>
  t.replyCategory ?? (t.reply_ms !== undefined ? 'measured' : 'unmeasured');
const countOf = (turns: MeasuredTurn[], c: ReplyCategory): number => turns.filter((t) => categoryOf(t) === c).length;

const audioKeys = (t: MeasuredTurn) => ({
  ...(t.reply_ms !== undefined ? { reply_ms: t.reply_ms } : {}),
  ...(t.heldWithFiller && t.first_sound_ms !== undefined ? { first_sound_ms: t.first_sound_ms } : {}),
  ...(t.heldWithFiller ? { heldWithFiller: true as const } : {}),
});

export function buildTurnMetrics(turns: MeasuredTurn[], mode: ClientAgentCallMode): TurnMetricsPayload {
  const agent = defined(turns.map((t) => t.agent_ms));
  // reply stats over the 'measured' category, so the partition and the stats agree
  const reply = defined(turns.filter((t) => categoryOf(t) === 'measured').map((t) => t.reply_ms));
  const first = firstSounds(turns);
  return {
    v: 1,
    mode,
    turns: turns.slice(0, MAX_LISTED_TURNS).map((t) => ({
      t_ms: t.t_ms,
      ...(t.agent_ms !== undefined ? { agent_ms: t.agent_ms } : {}),
      ...(t.agent_ms !== undefined && t.agentTimedOut ? { agentTimedOut: true as const } : {}),
      ...(t.agentRetried ? { agentRetried: true as const } : {}),
      ...audioKeys(t),
    })),
    totalTurns: turns.length,
    measuredAgentTurns: agent.length,
    measuredReplyTurns: countOf(turns, 'measured'),
    unmeasuredReplyTurns: countOf(turns, 'unmeasured'),
    agentTimedOutTurns: countOf(turns, 'agentTimedOut'),
    agentFailedTurns: countOf(turns, 'agentFailed'),
    turnsWithoutAgent: countOf(turns, 'withoutAgent'),
    callerTurnsDiscarded: countOf(turns, 'callerDiscarded'),
    measuredFirstSoundTurns: first.length,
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
    // no agent view here: every turn is measured, discarded, or unmeasured
    unmeasuredReplyTurns: turns.length - reply.length - countOf(turns, 'callerDiscarded'),
    callerTurnsDiscarded: countOf(turns, 'callerDiscarded'),
    measuredFirstSoundTurns: first.length,
    p50ReplyMs: p50(reply),
    maxReplyMs: maxOf(reply),
    p50FirstSoundMs: p50(first),
    maxFirstSoundMs: maxOf(first),
  };
}

/** Which engine served the call (after any failover) and how the client agent was used; absent = '-'. */
export interface LatencyLogContext {
  engine?: string | undefined;
  mode?: ClientAgentCallMode | undefined;
}

const ENGINES: ReadonlySet<string> = new Set<RealtimeProvider>(['openai', 'gemini', 'xai', 'openai_live']);
const MODES: ReadonlySet<string> = new Set<ClientAgentCallMode>(['lead', 'voice']);

/** The per-turn log line: numbers and enum values only ('-' when unmeasured or unknown, 0/1 flags). */
export function latencyLogLine(callId: string, turnIndex: number, t: MeasuredTurn, ctx: LatencyLogContext = {}): string {
  const oneOf = (allowed: ReadonlySet<string>, v: string | undefined) => (v !== undefined && allowed.has(v) ? v : '-');
  const n = (v: number | undefined) => (v === undefined ? '-' : String(v));
  const firstSound = t.heldWithFiller ? t.first_sound_ms : undefined;
  return (
    `[latency] call=${callId} turn=${turnIndex} t_ms=${t.t_ms} reply_ms=${n(t.reply_ms)} agent_ms=${n(t.agent_ms)}` +
    ` first_sound_ms=${n(firstSound)} filler=${t.heldWithFiller ? 1 : 0} timeout=${t.agent_ms !== undefined && t.agentTimedOut ? 1 : 0}` +
    ` engine=${oneOf(ENGINES, ctx.engine)} mode=${oneOf(MODES, ctx.mode)}`
  );
}

/**
 * The /api/calls/end metric keys for this call: `turnMetrics` with a client
 * agent, `latencyMetrics` without one when the switch is on, else nothing
 * (undefined: the payload stays exactly as before).
 */
export function callMetricsFields(
  turns: MeasuredTurn[],
  opts: { clientAgentMode: ClientAgentCallMode | undefined; latencyMetricsOn: boolean },
): { turnMetrics?: TurnMetricsPayload; latencyMetrics?: LatencyMetricsPayload } | undefined {
  try {
    if (opts.clientAgentMode) return { turnMetrics: buildTurnMetrics(turns, opts.clientAgentMode) };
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
  /** The agent gave a usable answer. */
  answered?: boolean;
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
  /** Requests sent during this turn. */
  requests: number;
  /** The FIRST request's send time: the caller's wait for the agent starts there. */
  firstSentAt?: number;
  /** The LAST request sent: when, when it ended, and how. */
  lastSentAt?: number;
  lastEndAt?: number;
  lastOutcome?: 'answered' | 'timedOut' | 'failed';
  /** At least one request returned a figure (a response or a timeout). */
  anyFigure?: true;
  /** At least one request of the turn timed out. */
  anyTimedOut?: true;
  /** The caller's final transcript for this turn was empty. */
  empty?: true;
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
  /** Turns still waiting for their final transcript, oldest first. */
  const awaitingFinal: OpenTurn[] = [];

  /** The turn whose window [stoppedAt, next stoppedAt) contains `at`. */
  const turnAt = (at: number): OpenTurn | undefined => {
    for (let i = list.length - 1; i >= 0; i--) if (list[i]!.stoppedAt <= at) return list[i];
    return undefined;
  };
  const latest = (): OpenTurn | undefined => list[list.length - 1];

  /**
   * Lead, a turn with no request: did the model speak on its own? A speech
   * that follows an EARLIER turn's answer landing in this window is that
   * answer, not the model alone.
   */
  const modelAlone = (turn: OpenTurn, inWindow: number[]): boolean => {
    const lateAnswers = list
      .filter((t) => t !== turn && t.stoppedAt < turn.stoppedAt && t.answerAt !== undefined && t.answerAt >= turn.stoppedAt)
      .map((t) => t.answerAt!);
    const cut = lateAnswers.length ? Math.min(...lateAnswers) : Number.POSITIVE_INFINITY;
    return inWindow.some((o) => o < cut);
  };

  const figuresOf = (turn: OpenTurn, end: number): MeasuredTurn => {
    const inWindow = onsets.filter((o) => o >= turn.stoppedAt && o < end).sort((a, b) => a - b);
    let replyAt: number | undefined;
    if (mode === 'own') replyAt = inWindow[0];
    else if (turn.answerAt !== undefined) replyAt = inWindow.find((o) => o >= turn.answerAt!);
    // A model speech before the tool output is a phrase said while waiting.
    const modelFiller = mode === 'tool' && turn.answerAt !== undefined && inWindow.some((o) => o < turn.answerAt!);
    const held = Boolean(turn.holdingLine) || modelFiller;
    const firstCandidates = defined([turn.firstSpeakingAt, inWindow[0]]);
    const firstAt = firstCandidates.length ? Math.min(...firstCandidates) : undefined;
    const reply = replyAt !== undefined ? asMs(replyAt - turn.stoppedAt) : undefined;
    const first = held && firstAt !== undefined ? asMs(firstAt - turn.stoppedAt) : undefined;
    let category: ReplyCategory;
    if (mode === 'own') {
      category = reply !== undefined ? 'measured' : turn.empty ? 'callerDiscarded' : 'unmeasured';
    } else {
      const outcome = turn.lastOutcome ?? (turn.answerAt !== undefined ? 'answered' : undefined);
      if (outcome === 'answered') category = reply !== undefined ? 'measured' : 'unmeasured';
      else if (outcome === 'timedOut') category = 'agentTimedOut';
      else if (outcome === 'failed') category = 'agentFailed';
      // No request. Lead: the model spoke on its own in this turn → the agent
      // should have been asked. Otherwise (empty, replaced, voice) the agent
      // never had anything to receive.
      else if (mode === 'tool' && !turn.empty && modelAlone(turn, inWindow)) category = 'withoutAgent';
      else category = 'callerDiscarded';
    }
    // The caller's real wait for the agent: the first request sent → the last
    // request's outcome. Only when some request returned a figure.
    const agentMs =
      turn.anyFigure && turn.firstSentAt !== undefined && turn.lastEndAt !== undefined
        ? asMs(turn.lastEndAt - turn.firstSentAt)
        : undefined;
    return {
      t_ms: turn.t_ms,
      ...(agentMs !== undefined ? { agent_ms: agentMs } : {}),
      ...(agentMs !== undefined && turn.anyTimedOut ? { agentTimedOut: true as const } : {}),
      ...(turn.requests > 1 ? { agentRetried: true as const } : {}),
      ...(category === 'measured' && reply !== undefined ? { reply_ms: reply } : {}),
      ...(first !== undefined ? { first_sound_ms: first } : {}),
      ...(held ? { heldWithFiller: true as const } : {}),
      replyCategory: category,
    };
  };

  return {
    /** The caller stopped speaking (UserStateChanged oldState 'speaking'). */
    speechStopped(): void {
      try {
        const at = now();
        const t_ms = asMs(at - opts.callStartMs);
        if (t_ms === undefined) return;
        const turn: OpenTurn = { t_ms, stoppedAt: at, requests: 0 };
        list.push(turn);
        awaitingFinal.push(turn);
      } catch {
        /* this turn is just not recorded */
      }
    },
    /**
     * A final caller transcript (UserInputTranscribed isFinal): it closes the
     * oldest turn still waiting for one; an empty text marks it empty.
     */
    callerFinalTranscript(text: string): void {
      try {
        const turn = awaitingFinal.shift();
        if (turn && !String(text ?? '').trim()) turn.empty = true;
      } catch {
        /* unmeasured */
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
     * attributed. The LAST request sent during a turn decides its reply
     * category; its agent_ms runs from the FIRST request sent to the last
     * request's outcome (the caller's real wait), agentTimedOut if ANY request
     * timed out, agentRetried when the turn sent more than one.
     */
    agentAnswered(timing: AgentTiming): void {
      try {
        const agentMs = asMs(timing.agentMs);
        // Junk (no figure, not a failure) is ignored.
        if (agentMs === undefined && !timing.failed) return;
        const waited = agentMs ?? asMs(timing.elapsedMs) ?? 0;
        const endAt = now();
        const sentAt = endAt - waited;
        const turn = turnAt(sentAt);
        if (!turn) return;
        turn.requests += 1;
        if (agentMs !== undefined) turn.anyFigure = true;
        if (agentMs !== undefined && timing.timedOut) turn.anyTimedOut = true;
        if (turn.firstSentAt === undefined || sentAt < turn.firstSentAt) turn.firstSentAt = sentAt;
        if (turn.lastSentAt !== undefined && sentAt < turn.lastSentAt) return;
        turn.lastSentAt = sentAt;
        turn.lastEndAt = endAt;
        turn.lastOutcome = timing.answered ? 'answered' : timing.timedOut ? 'timedOut' : 'failed';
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

/** Logs one line per turn (numbers and enum values). Never throws. */
export function logTurnLatencies(
  callId: string,
  turns: MeasuredTurn[],
  ctx: LatencyLogContext = {},
  log: (line: string) => void = console.log,
): void {
  try {
    turns.forEach((t, i) => log(latencyLogLine(callId, i + 1, t, ctx)));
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
