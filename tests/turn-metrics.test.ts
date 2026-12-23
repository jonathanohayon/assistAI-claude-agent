// Per-turn response times (src/turn-metrics.ts) and their /api/calls/end keys
// (src/post-call.ts). Mock ids and data only; the SDK session is a plain
// EventEmitter emitting the SDK's event names in the real order.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import type https from 'node:https';

import { voice } from '@livekit/agents';

import { runClientAgentVoiceTurn } from '../src/brain-mode.js';
import { createClientAgentReachTracker } from '../src/client-agent-reach.js';
import { agentTimingOf, askClientAgent, buildClientAgentRequest, type ClientAgentResult } from '../src/client-agent.js';
import { buildCallEndPayload } from '../src/post-call.js';
import { makeClientAgentTools } from '../tools/client-agent.js';
import {
  AGENT_MS_METHOD,
  AGENT_STATE_CHANGED,
  CONVERSATION_ITEM_ADDED,
  FIRST_SOUND_MS_METHOD,
  REPLY_MS_METHOD,
  USER_STATE_CHANGED,
  buildLatencyMetrics,
  buildTurnMetrics,
  callMetricsFields,
  createTurnMetricsTracker,
  latencyLogLine,
  latencyMetricsEnabled,
  logTurnLatencies,
  maxOf,
  p50,
  wireTurnMetrics,
  type MeasuredTurn,
} from '../src/turn-metrics.js';

const CALL_ID = 'f39f8112641da664';

/** The listed figures of tracked turns (the internal category stripped). */
const pub = (turns: MeasuredTurn[]) => turns.map(({ replyCategory: _c, ...rest }) => rest);
const cats = (turns: MeasuredTurn[]) => turns.map((t) => t.replyCategory);

// ── method strings, verbatim (the web pins them)
assert.equal(AGENT_MS_METHOD, "request sent → answer received (a timeout counts as the time waited), measured by Vox Tamara's server");
assert.equal(REPLY_MS_METHOD, "end of caller speech → first audio of the customer agent's answer (any phrase said while waiting excluded), measured by Vox Tamara's server");
assert.equal(FIRST_SOUND_MS_METHOD, "end of caller speech → first audio of anything, a phrase said while waiting included, measured by Vox Tamara's server");

// ── the SDK event names used are the SDK's own
assert.equal(USER_STATE_CHANGED, voice.AgentSessionEventTypes.UserStateChanged);
assert.equal(AGENT_STATE_CHANGED, voice.AgentSessionEventTypes.AgentStateChanged);
assert.equal(CONVERSATION_ITEM_ADDED, voice.AgentSessionEventTypes.ConversationItemAdded);

// ── p50 / max rules
assert.equal(p50([30, 10, 20]), 20, 'odd count: the middle value');
assert.equal(p50([40, 10, 30, 20]), 30, 'even count: the UPPER of the two middle values');
assert.equal(p50([100, 200]), 200, 'two values: the upper one');
assert.equal(p50([7]), 7);
assert.equal(p50([]), null, 'no value: null');
assert.equal(maxOf([]), null);
assert.equal(maxOf([5, 90, 12]), 90);
assert.ok(Number.isInteger(p50([1, 2, 3, 4])!), 'never interpolated');

{
  // p50 / max over measured turns only; an unmeasured turn is excluded
  const turns: MeasuredTurn[] = [
    { t_ms: 1000, agent_ms: 400, reply_ms: 900 },
    { t_ms: 5000, reply_ms: 700 },
    { t_ms: 9000, agent_ms: 800 },
    { t_ms: 12000 },
  ];
  const m = buildTurnMetrics(turns, 'lead');
  assert.deepEqual(m, {
    v: 1,
    mode: 'lead',
    turns: [
      { t_ms: 1000, agent_ms: 400, reply_ms: 900 },
      { t_ms: 5000, reply_ms: 700 },
      { t_ms: 9000, agent_ms: 800 },
      { t_ms: 12000 },
    ],
    totalTurns: 4,
    measuredAgentTurns: 2,
    measuredReplyTurns: 2,
    unmeasuredReplyTurns: 2,
    agentTimedOutTurns: 0,
    agentFailedTurns: 0,
    turnsWithoutAgent: 0,
    callerTurnsDiscarded: 0,
    measuredFirstSoundTurns: 0,
    p50AgentMs: 800,
    maxAgentMs: 800,
    p50ReplyMs: 900,
    maxReplyMs: 900,
    p50FirstSoundMs: null,
    maxFirstSoundMs: null,
  });
}

{
  // all unmeasured → that metric's p50 / max are null
  const m = buildTurnMetrics([{ t_ms: 1200 }, { t_ms: 3400, reply_ms: 650 }], 'lead');
  assert.equal(m.measuredAgentTurns, 0);
  assert.equal(m.p50AgentMs, null);
  assert.equal(m.maxAgentMs, null);
  assert.equal(m.p50ReplyMs, 650);
  const none = buildTurnMetrics([], 'voice');
  assert.deepEqual(none, {
    v: 1, mode: 'voice', turns: [], totalTurns: 0, measuredAgentTurns: 0, measuredReplyTurns: 0, unmeasuredReplyTurns: 0,
    agentTimedOutTurns: 0, agentFailedTurns: 0, turnsWithoutAgent: 0, callerTurnsDiscarded: 0, measuredFirstSoundTurns: 0, p50AgentMs: null, maxAgentMs: null, p50ReplyMs: null, maxReplyMs: null,
    p50FirstSoundMs: null, maxFirstSoundMs: null,
  });
}

{
  // the 50-turn cap: the first 50 listed, totals and stats over every turn
  const turns: MeasuredTurn[] = Array.from({ length: 60 }, (_, i) => ({ t_ms: i * 1000, reply_ms: i + 1, agent_ms: 10 * (i + 1) }));
  const m = buildTurnMetrics(turns, 'lead');
  assert.equal(m.turns.length, 50);
  assert.equal(m.turns[0]!.t_ms, 0);
  assert.equal(m.turns[49]!.t_ms, 49000, 'the FIRST 50');
  assert.equal(m.totalTurns, 60);
  assert.equal(m.measuredReplyTurns, 60);
  assert.equal(m.maxReplyMs, 60);
  const l = buildLatencyMetrics(turns);
  assert.equal(l.turns.length, 50);
  assert.equal(l.totalTurns, 60);
  assert.ok(l.turns.every((t) => !('agent_ms' in t)), 'latencyMetrics carries no agent_ms');
}

// ── t_ms relative to the call start; integer ms; per-speech onsets wired
// from the SDK events in the real order ("own" brain: the answer is the
// first speech after the caller's turn)
{
  let clock = 50_000;
  const tracker = createTurnMetricsTracker({ callStartMs: 50_000, mode: 'own', now: () => clock });
  const session = new EventEmitter();
  wireTurnMetrics(session, tracker);
  const user = (oldState: string, newState: string) => session.emit(USER_STATE_CHANGED, { type: 'user_state_changed', oldState, newState });
  const agent = (oldState: string, newState: string) => session.emit(AGENT_STATE_CHANGED, { type: 'agent_state_changed', oldState, newState });
  // ConversationItemAdded comes at the END of a speech, with its own onset (seconds)
  const said = (startedAtMs: number) =>
    session.emit(CONVERSATION_ITEM_ADDED, {
      type: 'conversation_item_added',
      item: { type: 'message', role: 'assistant', content: ['mock'], metrics: { startedSpeakingAt: startedAtMs / 1000 } },
    });

  agent('initializing', 'listening');
  clock = 50_400;
  agent('listening', 'speaking'); // the greeting: before any caller turn, ignored
  clock = 53_000;
  agent('speaking', 'listening');
  said(50_400);
  clock = 54_000;
  user('listening', 'speaking');
  clock = 56_250.4;
  user('speaking', 'listening'); // speech_stopped, turn 1
  agent('listening', 'thinking');
  clock = 57_100;
  agent('thinking', 'speaking'); // first audio: 849.6 → 850
  clock = 59_000;
  agent('speaking', 'listening');
  said(57_100);
  session.emit(CONVERSATION_ITEM_ADDED, { item: { type: 'message', role: 'user', metrics: { startedSpeakingAt: 58 } } }); // a user item: ignored
  clock = 60_000;
  user('listening', 'speaking');
  clock = 61_000;
  user('speaking', 'listening'); // turn 2: the caller speaks again before any reply
  clock = 61_500;
  user('listening', 'speaking');
  clock = 62_000;
  user('speaking', 'listening'); // turn 3
  clock = 62_700;
  agent('listening', 'speaking');
  clock = 63_500;
  user('listening', 'speaking'); // turn 4 ends while the agent still speaks
  user('speaking', 'away'); // 'away' after speaking is a speech_stopped too
  clock = 64_000;
  agent('speaking', 'listening');
  said(62_700); // arrives after turn 4 started: placed by its onset, in turn 3
  clock = 64_500;
  agent('listening', 'speaking');
  clock = 66_000;
  agent('speaking', 'listening');
  said(64_500);

  const turns = tracker.turns();
  assert.deepEqual(cats(turns), ['measured', 'unmeasured', 'measured', 'measured']);
  assert.deepEqual(pub(turns), [
    { t_ms: 6250, reply_ms: 850 },
    { t_ms: 11000 },
    { t_ms: 12000, reply_ms: 700 },
    { t_ms: 13500, reply_ms: 1000 },
  ]);
  for (const t of turns) {
    assert.ok(Number.isInteger(t.t_ms));
    if (t.reply_ms !== undefined) assert.ok(Number.isInteger(t.reply_ms));
  }
  const m = buildLatencyMetrics(turns);
  assert.equal(m.unmeasuredReplyTurns, 1, 'an unmeasurable turn never vanishes');
  assert.equal(m.measuredReplyTurns, 3);
  assert.ok(m.turns.every((t) => !('replyCategory' in t)), 'internal category never listed');
}

// ── agent_ms: attributed to the turn during which the request was sent
{
  let clock = 0;
  const tracker = createTurnMetricsTracker({ callStartMs: 0, mode: 'tool', now: () => clock });
  clock = 300;
  tracker.agentAnswered({ agentMs: 250 }); // the opening request, before any turn: not attributed
  clock = 2000;
  tracker.speechStopped(); // turn 1
  clock = 3000;
  tracker.speechStopped(); // turn 2, while turn 1's request is in flight
  clock = 3200;
  tracker.agentAnswered({ agentMs: 1150.6 }); // sent at 2049.4 → turn 1
  clock = 3900;
  tracker.agentAnswered({ agentMs: 600 }); // sent at 3300 → turn 2
  clock = 4000;
  tracker.agentAnswered({ agentMs: 500, answered: true }); // a later request of turn 2 (sent at 3500): the LAST one decides the category
  tracker.agentAnswered({ agentMs: Number.NaN }); // junk: ignored
  tracker.agentAnswered({ agentMs: -5 });
  assert.deepEqual(pub(tracker.turns()), [
    { t_ms: 2000, agent_ms: 1151 },
    { t_ms: 3000, agent_ms: 700, agentRetried: true }, // first sent 3300 → last outcome 4000
  ]);
  assert.deepEqual(cats(tracker.turns()), ['agentFailed', 'unmeasured'], 'no usable answer vs answered, onset unknown');
}

// ── agent_ms from askClientAgent: around postToAgent, only when an answer came back
{
  const fakeRequest = ((options: https.RequestOptions, onResponse: (res: Readable & { statusCode?: number }) => void) => {
    const r = new EventEmitter() as EventEmitter & { end: (b: string) => void; destroy: () => void };
    r.destroy = () => {};
    r.end = () => {
      const lookup = options.lookup as unknown as (h: string, o: { all: boolean }, cb: (err: Error | null, a: unknown[]) => void) => void;
      lookup(String(options.hostname), { all: true }, () => {
        setTimeout(() => {
          const res = Readable.from([Buffer.from(JSON.stringify({ answer: 'Mock answer 12:00.' }))]) as Readable & { statusCode?: number };
          res.statusCode = 200;
          onResponse(res);
        }, 30);
      });
    };
    return r;
  }) as unknown as typeof https.request;
  const req = buildClientAgentRequest({ callId: CALL_ID, turnId: 1, language: 'fr', question: 'q', callerSaid: 'q', history: [] });
  const ok = await askClientAgent({ url: 'https://agent.example.test/hook' }, req, {
    deps: { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: fakeRequest },
  });
  assert.equal(ok.answer, 'Mock answer 12:00.');
  assert.ok(typeof ok.agentMs === 'number' && Number.isInteger(ok.agentMs) && ok.agentMs >= 25, `agentMs measured (${ok.agentMs})`);
  const refused = await askClientAgent({ url: 'http://agent.example.test/hook' }, req);
  assert.equal(refused.agentMs, undefined, 'no request sent → no agent_ms');
  assert.deepEqual(agentTimingOf(refused), { failed: true, answered: false, elapsedMs: refused.elapsedMs });

  // a timeout: agentMs = the time actually waited, agentTimedOut
  const silentRequest = ((options: https.RequestOptions) => {
    const r = new EventEmitter() as EventEmitter & { end: (b: string) => void; destroy: () => void };
    r.destroy = () => {};
    r.end = () => {
      const lookup = options.lookup as unknown as (h: string, o: { all: boolean }, cb: (err: Error | null, a: unknown[]) => void) => void;
      lookup(String(options.hostname), { all: true }, () => {
        /* never answers */
      });
    };
    return r;
  }) as unknown as typeof https.request;
  const late = await askClientAgent({ url: 'https://agent.example.test/hook' }, req, {
    budgetMs: 80,
    deps: { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: silentRequest },
  });
  assert.equal(late.failure, 'timeout');
  assert.equal(late.agentTimedOut, true);
  assert.ok(typeof late.agentMs === 'number' && late.agentMs >= 75, `time waited (${late.agentMs})`);
  assert.deepEqual(agentTimingOf(late), { agentMs: late.agentMs, answered: false, timedOut: true });
  assert.deepEqual(agentTimingOf(ok), { agentMs: ok.agentMs, answered: true });
  assert.deepEqual(agentTimingOf(null), { failed: true }, 'a thrown error = failed');
}

// ── voice mode: the reach tracker forwards agentMs to the turn tracker
{
  let clock = 1000;
  const tracker = createTurnMetricsTracker({ callStartMs: 0, mode: 'tool', now: () => clock });
  const reach = createClientAgentReachTracker({ onAgentTiming: (t) => tracker.agentAnswered(t) });
  tracker.speechStopped();
  clock = 1800;
  const ask = (async () => ({ answer: 'Mock.', elapsedMs: 700, agentMs: 640, status: 200 }) satisfies ClientAgentResult) as unknown as typeof askClientAgent;
  await runClientAgentVoiceTurn({
    endpoint: { url: 'https://agent.example.test/hook' },
    callId: CALL_ID,
    turnId: 1,
    language: 'fr',
    callerSaid: 'mock',
    history: [],
    speak: async () => {},
    ask,
    reach,
    log: () => {},
  });
  assert.equal(reach.reached, true);
  assert.deepEqual(pub(tracker.turns()), [{ t_ms: 1000, agent_ms: 640 }]);
}


// ── a timeout counts in p50 / max; a network error → agentFailedTurns
{
  let clock = 0;
  const tracker = createTurnMetricsTracker({ callStartMs: 0, mode: 'tool', now: () => clock });
  clock = 1000;
  tracker.speechStopped(); // turn 1: answered in 400
  clock = 1400;
  tracker.agentAnswered({ agentMs: 400, answered: true });
  clock = 5000;
  tracker.speechStopped(); // turn 2: timed out after 2500 waited
  clock = 7500;
  tracker.agentAnswered({ agentMs: 2500, timedOut: true });
  clock = 9000;
  tracker.speechStopped(); // turn 3: network error
  clock = 9100;
  tracker.agentAnswered({ failed: true, elapsedMs: 90 });
  clock = 12000;
  tracker.speechStopped(); // turn 4: answered in 600
  clock = 12600;
  tracker.agentAnswered({ agentMs: 600, answered: true });
  clock = 20000;
  tracker.speechStopped(); // turn 5: the model answered alone (no request, it spoke)
  tracker.assistantSpeech(20600);
  clock = 30000;
  tracker.speechStopped(); // turn 6: overtaken by the next sentence, nothing said, no request
  clock = 31000;
  tracker.speechStopped(); // turn 7: an empty caller turn (the model said "sorry?")
  tracker.callerFinalTranscript('ok'); // turn 1 … in order
  for (let i = 0; i < 5; i++) tracker.callerFinalTranscript('mock');
  tracker.callerFinalTranscript('  '); // turn 7
  tracker.assistantSpeech(31500);
  const m = buildTurnMetrics(tracker.turns(), 'lead');
  assert.deepEqual(m.turns, [
    { t_ms: 1000, agent_ms: 400 },
    { t_ms: 5000, agent_ms: 2500, agentTimedOut: true },
    { t_ms: 9000 },
    { t_ms: 12000, agent_ms: 600 },
    { t_ms: 20000 },
    { t_ms: 30000 },
    { t_ms: 31000 },
  ]);
  assert.equal(m.callerTurnsDiscarded, 2, 'replaced + empty: never blamed on the agent');
  assert.equal(m.measuredAgentTurns, 3, 'the timeout is measured');
  assert.equal(m.agentTimedOutTurns, 1, 'the timeout, in the reply partition');
  assert.equal(m.turnsWithoutAgent, 1);
  assert.equal(m.unmeasuredReplyTurns, 2, 'turns 1 and 4: answered, no onset seen');
  assert.equal(m.measuredReplyTurns + m.unmeasuredReplyTurns + m.agentTimedOutTurns + m.agentFailedTurns + m.turnsWithoutAgent + m.callerTurnsDiscarded, m.totalTurns);
  assert.equal(m.maxAgentMs, 2500, 'the timeout is the max');
  assert.equal(m.p50AgentMs, 600, 'upper middle of 400 / 600 / 2500');
  assert.equal(m.agentFailedTurns, 1, 'the network error, unmeasured');
  assert.ok(m.turns.every((t) => !('replyCategory' in t)), 'the category is never listed');
}

{
  // a timeout, then a retry that answered: the category from the LAST request,
  // agent_ms = the caller's real wait (first sent → last outcome)
  let clock = 0;
  const tracker = createTurnMetricsTracker({ callStartMs: 0, mode: 'tool', now: () => clock });
  clock = 1000;
  tracker.speechStopped();
  clock = 3600;
  tracker.agentAnswered({ agentMs: 2500, timedOut: true }); // sent at 1100
  clock = 4200;
  tracker.agentAnswered({ agentMs: 500, answered: true }); // retry sent at 3700
  tracker.answerReady(3700);
  clock = 4500;
  tracker.assistantSpeech(4500);
  const first = pub(tracker.turns())[0]!;
  assert.deepEqual(first, { t_ms: 1000, agent_ms: 3100, agentTimedOut: true, agentRetried: true, reply_ms: 3500 });
  assert.ok(first.agent_ms! >= 2500, 'at least the timeout wait');
  assert.deepEqual(cats(tracker.turns()), ['measured'], 'the category: answered');
  // and the reverse: answered, then a later request timed out
  clock = 10000;
  tracker.speechStopped();
  clock = 10500;
  tracker.agentAnswered({ agentMs: 400, answered: true });
  clock = 13100;
  tracker.agentAnswered({ agentMs: 2500, timedOut: true }); // sent at 10600
  assert.deepEqual(pub(tracker.turns())[1], { t_ms: 10000, agent_ms: 3000, agentTimedOut: true, agentRetried: true });
  assert.equal(cats(tracker.turns())[1], 'agentTimedOut');
}

// ── the partition: every turn in exactly one category, over randomized sequences
{
  let seed = 42;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  for (const mode of ['tool', 'verbatim', 'own'] as const) {
    for (let run = 0; run < 40; run++) {
      let clock = 0;
      const tracker = createTurnMetricsTracker({ callStartMs: 0, mode, now: () => clock });
      const n = 1 + Math.floor(rand() * 80); // up to 80 turns: the 50-turn cap is crossed
      for (let i = 0; i < n; i++) {
        clock += 500 + Math.floor(rand() * 3000);
        tracker.speechStopped();
        const r = rand();
        const sent = clock + 50;
        tracker.callerFinalTranscript(rand() < 0.1 ? '' : 'mock'); // some empty turns
        if (r < 0.15) {
          /* no request: the model answers alone, or nothing is said (replaced) */
          if (rand() < 0.5) tracker.assistantSpeech(clock + 300);
        } else if (r < 0.3) {
          clock = sent + 2500;
          tracker.agentAnswered({ agentMs: 2500, timedOut: true });
        } else if (r < 0.45) {
          clock = sent + 80;
          tracker.agentAnswered({ failed: true, elapsedMs: 80 });
        } else if (r < 0.55) {
          clock = sent + 300;
          tracker.agentAnswered({ agentMs: 300, answered: false }); // a 500 / bad shape
        } else {
          const ms = 100 + Math.floor(rand() * 2000);
          if (rand() < 0.3) tracker.fillerStarted();
          clock = sent + ms;
          tracker.agentAnswered({ agentMs: ms, answered: true });
          tracker.answerReady(sent);
          if (rand() < 0.8) tracker.assistantSpeech(clock + 100); // else never spoken
        }
        if (rand() < 0.2) tracker.agentAnswered({ agentMs: 200, answered: rand() < 0.5 }); // a second request
      }
      const turns = tracker.turns();
      const m = buildTurnMetrics(turns, 'lead');
      assert.equal(m.totalTurns, n);
      assert.equal(
        m.measuredReplyTurns + m.unmeasuredReplyTurns + m.agentTimedOutTurns + m.agentFailedTurns + m.turnsWithoutAgent + m.callerTurnsDiscarded,
        m.totalTurns,
        `partition (${mode}, run ${run})`,
      );
      assert.equal(m.measuredReplyTurns, turns.filter((t) => t.reply_ms !== undefined).length, 'measured = turns with reply_ms');
      assert.equal(m.measuredAgentTurns, turns.filter((t) => t.agent_ms !== undefined).length);
      assert.ok(m.turns.length === Math.min(n, 50));
      if (mode === 'own') assert.equal(m.agentTimedOutTurns + m.agentFailedTurns + m.turnsWithoutAgent, 0);
      if (mode === 'verbatim') assert.equal(m.turnsWithoutAgent, 0, 'voice always asks: never "without agent"');
      const l = buildLatencyMetrics(turns);
      assert.equal(l.measuredReplyTurns + l.unmeasuredReplyTurns + l.callerTurnsDiscarded, l.totalTurns, `latency partition (${mode}, run ${run})`);
    }
  }
}

// ── the answer = the customer's agent's words (lead and voice), per speech
const harness = (mode: 'tool' | 'verbatim') => {
  const h = { clock: 0 };
  const tracker = createTurnMetricsTracker({ callStartMs: 0, mode, now: () => h.clock });
  const session = new EventEmitter();
  wireTurnMetrics(session, tracker);
  return {
    h,
    tracker,
    at: (ms: number) => {
      h.clock = ms;
    },
    user: (oldState: string, newState: string) => session.emit(USER_STATE_CHANGED, { oldState, newState }),
    agent: (oldState: string, newState: string) => session.emit(AGENT_STATE_CHANGED, { oldState, newState }),
    said: (startedAtMs: number) =>
      session.emit(CONVERSATION_ITEM_ADDED, { item: { type: 'message', role: 'assistant', metrics: { startedSpeakingAt: startedAtMs / 1000 } } }),
  };
};

{
  // lead, the model says its own sentence before the tool: a phrase said while waiting
  const x = harness('tool');
  x.agent('initializing', 'listening');
  x.user('listening', 'speaking');
  x.at(2000);
  x.user('speaking', 'listening');
  x.at(2600);
  x.agent('listening', 'speaking'); // "let me check" (the model's own)
  x.at(3400);
  x.agent('speaking', 'listening');
  x.said(2600);
  x.at(4100);
  x.tracker.answerReady(2100); // tool output with the agent's answer (request started at 2100)
  x.at(4700);
  x.agent('listening', 'speaking'); // the answer
  x.at(7000);
  x.agent('speaking', 'listening');
  x.said(4700);
  assert.deepEqual(pub(x.tracker.turns()), [{ t_ms: 2000, reply_ms: 2700, first_sound_ms: 600, heldWithFiller: true }]);
}

{
  // lead, no speech before the tool: reply_ms at the post-tool speech, no first_sound_ms
  const x = harness('tool');
  x.at(1000);
  x.user('speaking', 'listening');
  x.at(1900);
  x.tracker.answerReady(1050);
  x.at(2300);
  x.agent('listening', 'speaking');
  x.at(3000);
  x.said(2300);
  assert.deepEqual(pub(x.tracker.turns()), [{ t_ms: 1000, reply_ms: 1300 }]);
}

{
  // lead, our holding line (no chat message) then the answer CHAINED with no gap:
  // no listening/thinking → speaking in between, the answer's own onset still counts
  const x = harness('tool');
  x.at(1000);
  x.user('speaking', 'listening');
  x.at(2500);
  x.tracker.fillerStarted();
  x.at(2700);
  x.agent('listening', 'speaking'); // the holding line (addToChatCtx:false)
  x.at(3200);
  x.tracker.answerReady(1100);
  x.at(3900); // the answer starts the very frame the holding line ends: state stays 'speaking'
  x.agent('speaking', 'speaking');
  x.at(6000);
  x.agent('speaking', 'listening');
  x.said(3900);
  const turns = x.tracker.turns();
  assert.deepEqual(pub(turns), [{ t_ms: 1000, reply_ms: 2900, first_sound_ms: 1700, heldWithFiller: true }]);
  const m = buildTurnMetrics(turns, 'lead');
  assert.equal(m.unmeasuredReplyTurns, 0);
  assert.equal(m.p50ReplyMs, 2900);
}

{
  // an ambiguous lead turn: the answer came back after the caller spoke again;
  // the speech that follows is in the newer turn's window → never guessed
  const x = harness('tool');
  x.at(1000);
  x.user('speaking', 'listening'); // turn 1
  x.at(2500);
  x.user('listening', 'speaking');
  x.at(3000);
  x.user('speaking', 'listening'); // turn 2, before turn 1's answer
  x.at(3300);
  x.tracker.answerReady(1200); // turn 1's request
  x.at(3600);
  x.agent('listening', 'speaking');
  x.at(5000);
  x.said(3600);
  const turns = x.tracker.turns();
  assert.deepEqual(pub(turns), [{ t_ms: 1000 }, { t_ms: 3000 }]);
  assert.deepEqual(cats(turns), ['unmeasured', 'callerDiscarded'], "the speech in turn 2 is turn 1's answer, not the model alone");
  const m = buildTurnMetrics(turns, 'lead');
  assert.equal(m.unmeasuredReplyTurns, 1, 'counted, not dropped');
  assert.equal(m.measuredReplyTurns, 0);
  assert.equal(m.p50ReplyMs, null);
  assert.equal(m.turnsWithoutAgent, 0);
  assert.equal(m.callerTurnsDiscarded, 1);
}

{
  // lead, a turn the model answers alone (no ask_client_agent call): turnsWithoutAgent
  const x = harness('tool');
  x.at(1000);
  x.user('speaking', 'listening');
  x.at(1600);
  x.agent('listening', 'speaking');
  x.said(1600);
  const m = buildTurnMetrics(x.tracker.turns(), 'lead');
  assert.deepEqual(m.turns, [{ t_ms: 1000 }]);
  assert.equal(m.unmeasuredReplyTurns, 0);
  assert.equal(m.turnsWithoutAgent, 1);
}

{
  // voice: holding line (a chat message of its own), then the answer;
  // the first-sound stats cover filler turns only
  const x = harness('verbatim');
  x.at(2000);
  x.user('speaking', 'listening'); // turn 1: slow, held
  x.at(3500);
  x.tracker.fillerStarted();
  x.at(3700);
  x.agent('listening', 'speaking');
  x.at(4800);
  x.agent('speaking', 'listening');
  x.said(3700); // the holding line's message
  x.at(5300);
  x.tracker.answerReady(2100);
  x.at(5400);
  x.agent('listening', 'speaking');
  x.at(8000);
  x.agent('speaking', 'listening');
  x.said(5400);
  x.at(10000);
  x.user('speaking', 'listening'); // turn 2: fast
  x.at(10800);
  x.tracker.answerReady(10100);
  x.at(10900);
  x.agent('listening', 'speaking');
  x.at(12000);
  x.agent('speaking', 'listening');
  x.said(10900);
  x.at(14000);
  x.user('speaking', 'listening'); // turn 3: held
  x.at(15500);
  x.tracker.fillerStarted();
  x.at(15900);
  x.agent('listening', 'speaking');
  x.at(16500);
  x.agent('speaking', 'listening');
  x.said(15900);
  x.at(16900);
  x.tracker.answerReady(14100);
  x.at(17000);
  x.agent('listening', 'speaking');
  x.said(17000);
  x.at(20000);
  x.user('speaking', 'listening'); // turn 4: the agent gave nothing (apology): no answer
  x.at(22600);
  x.agent('listening', 'speaking');
  x.said(22600);

  const turns = x.tracker.turns();
  assert.deepEqual(pub(turns), [
    { t_ms: 2000, reply_ms: 3400, first_sound_ms: 1700, heldWithFiller: true },
    { t_ms: 10000, reply_ms: 900 },
    { t_ms: 14000, reply_ms: 3000, first_sound_ms: 1900, heldWithFiller: true },
    { t_ms: 20000 },
  ]);
  const m = buildTurnMetrics(turns, 'lead');
  assert.deepEqual(m.turns[1], { t_ms: 10000, reply_ms: 900 }, 'no first_sound_ms on a no-filler turn');
  assert.equal(m.measuredFirstSoundTurns, 2, 'filler turns only');
  assert.equal(m.p50FirstSoundMs, 1900, 'upper middle of 1700 / 1900, the no-filler 900 excluded');
  assert.equal(m.maxFirstSoundMs, 1900);
  assert.equal(m.p50ReplyMs, 3000, 'upper middle of 900 / 3000 / 3400');
  assert.equal(m.maxReplyMs, 3400);
  assert.equal(m.unmeasuredReplyTurns, 0);
  const l = buildLatencyMetrics(turns);
  assert.equal(l.measuredFirstSoundTurns, 2);
  assert.equal(l.p50FirstSoundMs, 1900);
  assert.deepEqual(l.turns[0], { t_ms: 2000, reply_ms: 3400, first_sound_ms: 1700, heldWithFiller: true });
}

{
  // a mark with no turn (the opening, before the caller spoke) is ignored
  const idle = createTurnMetricsTracker({ callStartMs: 0, mode: 'verbatim', now: () => 100 });
  assert.doesNotThrow(() => idle.fillerStarted());
  assert.doesNotThrow(() => idle.answerReady(50));
  idle.assistantSpeech(120);
  assert.deepEqual(pub(idle.turns()), []);
}

// ── voice: an empty or a replaced caller turn is callerTurnsDiscarded, never turnsWithoutAgent
{
  const x = harness('verbatim');
  x.at(1000);
  x.user('speaking', 'listening'); // turn 1: empty final transcript, nothing sent
  x.at(1200);
  x.tracker.callerFinalTranscript('');
  x.at(3000);
  x.user('speaking', 'listening'); // turn 2: replaced in the voice queue by turn 3
  x.at(3500);
  x.user('speaking', 'listening'); // turn 3: sent, answered, spoken
  x.at(3600);
  x.tracker.callerFinalTranscript('mock one');
  x.tracker.callerFinalTranscript('mock two');
  x.at(4400);
  x.tracker.agentAnswered({ agentMs: 700, answered: true }); // sent at 3700
  x.tracker.answerReady(3700);
  x.at(4600);
  x.said(4600);
  const turns = x.tracker.turns();
  assert.deepEqual(cats(turns), ['callerDiscarded', 'callerDiscarded', 'measured']);
  const m = buildTurnMetrics(turns, 'voice');
  assert.equal(m.callerTurnsDiscarded, 2);
  assert.equal(m.turnsWithoutAgent, 0);
  assert.equal(m.measuredReplyTurns, 1);
  assert.deepEqual(m.turns[2], { t_ms: 3500, agent_ms: 700, reply_ms: 1100 });
  // latencyMetrics ("own" brain): an empty turn with no reply is discarded too
  const own = createTurnMetricsTracker({ callStartMs: 0, mode: 'own', now: () => 1000 });
  own.speechStopped();
  own.callerFinalTranscript('');
  const l = buildLatencyMetrics(own.turns());
  assert.deepEqual([l.measuredReplyTurns, l.unmeasuredReplyTurns, l.callerTurnsDiscarded, l.totalTurns], [0, 0, 1, 1]);
}

// ── voice mode: the stall timer marks the filler before the holding line plays
{
  let held = 0;
  const said: string[] = [];
  const ask = (async () => {
    await new Promise((r) => setTimeout(r, 60));
    return { answer: 'Mock.', elapsedMs: 60, agentMs: 58, status: 200 } satisfies ClientAgentResult;
  }) as unknown as typeof askClientAgent;
  await runClientAgentVoiceTurn({
    endpoint: { url: 'https://agent.example.test/hook' },
    callId: CALL_ID,
    turnId: 1,
    language: 'fr',
    callerSaid: 'mock',
    history: [],
    speak: async (t) => {
      said.push(held > 0 ? 'after-hook' : 'before-hook');
      void t;
    },
    ask,
    stallMs: 10,
    onHolding: () => {
      held += 1;
    },
    log: () => {},
  });
  assert.equal(held, 1, 'one holding line, one hook call');
  assert.deepEqual(said, ['after-hook', 'after-hook'], 'the hook fires before the holding line is spoken');
}

// ── the answer marks: only when the customer's agent answered
{
  const marks: number[] = [];
  const spoken: string[] = [];
  const voiceRun = (result: ClientAgentResult) =>
    runClientAgentVoiceTurn({
      endpoint: { url: 'https://agent.example.test/hook' },
      callId: CALL_ID,
      turnId: 1,
      language: 'en',
      callerSaid: 'mock',
      history: [],
      speak: async (t) => {
        spoken.push(`${marks.length}:${t === 'Mock answer.' ? 'answer' : 'other'}`);
      },
      ask: (async () => result) as unknown as typeof askClientAgent,
      stallMs: 10_000,
      onAnswer: (startedAt) => marks.push(startedAt),
      log: () => {},
    });
  const before = Date.now();
  await voiceRun({ answer: 'Mock answer.', elapsedMs: 5, agentMs: 4, status: 200 });
  assert.equal(marks.length, 1);
  assert.ok(marks[0]! >= before && marks[0]! <= Date.now(), 'the request start');
  assert.deepEqual(spoken, ['1:answer'], 'marked before the answer is spoken');
  await voiceRun({ answer: null, elapsedMs: 5, failure: 'network' });
  assert.equal(marks.length, 1, 'the apology is not an answer: no mark');

  // lead: the tool output carrying the answer
  const leadMarks: number[] = [];
  const leadTool = (result: ClientAgentResult) =>
    makeClientAgentTools({
      webhook: { url: 'https://agent.example.test/hook' },
      getCallId: () => CALL_ID,
      getLanguage: () => 'en',
      getCallerSaid: async () => 'mock',
      getHistory: () => [],
      ask: (async () => result) as unknown as typeof askClientAgent,
      onAnswer: (startedAt) => leadMarks.push(startedAt),
    }).ask_client_agent as unknown as { execute: (a: unknown, o: unknown) => Promise<string> };
  await leadTool({ answer: 'Mock answer.', elapsedMs: 5, agentMs: 4, status: 200 }).execute({ question: 'q' }, {});
  assert.equal(leadMarks.length, 1, 'tool output with an answer: one mark');
  await leadTool({ answer: null, elapsedMs: 2500, agentMs: 2500, agentTimedOut: true, failure: 'timeout' }).execute({ question: 'q' }, {});
  assert.equal(leadMarks.length, 1, 'no answer from the agent: no mark');
  const throwingMark = makeClientAgentTools({
    webhook: { url: 'https://agent.example.test/hook' },
    getCallId: () => CALL_ID,
    getLanguage: () => 'en',
    getCallerSaid: async () => 'mock',
    getHistory: () => [],
    ask: (async () => ({ answer: 'Mock answer.', elapsedMs: 5, status: 200 })) as unknown as typeof askClientAgent,
    onAnswer: () => {
      throw new Error('injected');
    },
  }).ask_client_agent as unknown as { execute: (a: unknown, o: unknown) => Promise<string> };
  assert.match(await throwingMark.execute({ question: 'q' }, {}), /Mock answer\./, 'a throwing mark never changes the tool output');
}

// ── the log line: numbers only, never words
{
  const lines: string[] = [];
  logTurnLatencies(
    CALL_ID,
    [
      { t_ms: 6250, reply_ms: 850, agent_ms: 400 },
      { t_ms: 11000 },
      { t_ms: 15000, agent_ms: 2500, agentTimedOut: true, first_sound_ms: 1600, reply_ms: 3900, heldWithFiller: true },
    ],
    { engine: 'xai', mode: 'lead' },
    (l) => lines.push(l),
  );
  assert.deepEqual(lines, [
    `[latency] call=${CALL_ID} turn=1 t_ms=6250 reply_ms=850 agent_ms=400 first_sound_ms=- filler=0 timeout=0 engine=xai mode=lead`,
    `[latency] call=${CALL_ID} turn=2 t_ms=11000 reply_ms=- agent_ms=- first_sound_ms=- filler=0 timeout=0 engine=xai mode=lead`,
    `[latency] call=${CALL_ID} turn=3 t_ms=15000 reply_ms=3900 agent_ms=2500 first_sound_ms=1600 filler=1 timeout=1 engine=xai mode=lead`,
  ]);
  const shape =
    /^\[latency\] call=[0-9a-f]+ turn=\d+ t_ms=\d+ reply_ms=(\d+|-) agent_ms=(\d+|-) first_sound_ms=(\d+|-) filler=[01] timeout=[01] engine=(openai|gemini|xai|openai_live|-) mode=(lead|voice|-)$/;
  for (const l of lines) assert.match(l, shape);
  assert.match(latencyLogLine(CALL_ID, 3, { t_ms: 0, reply_ms: 0 }), / engine=- mode=-$/);
  assert.match(latencyLogLine(CALL_ID, 3, { t_ms: 0 }, { engine: 'openai_live', mode: 'voice' }), / engine=openai_live mode=voice$/);
  assert.match(latencyLogLine(CALL_ID, 3, { t_ms: 0 }, { engine: 'mock words', mode: 'other' as never }), / engine=- mode=-$/, 'enum values only');
  assert.match(latencyLogLine(CALL_ID, 3, { t_ms: 0 }), shape);
  // agent.ts passes the engine record the failover updates, not the configured provider.
  const agentSrc = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  assert.match(agentSrc, /logTurnLatencies\(currentCallId\(\) \?\? 'none', measured, \{ engine: engine\.provider, mode: clientAgentMode \}\);/);
}

// ── the switch
assert.equal(latencyMetricsEnabled({}), false, 'unset = off');
assert.equal(latencyMetricsEnabled({ LATENCY_METRICS: '' }), false);
assert.equal(latencyMetricsEnabled({ LATENCY_METRICS: '0' }), false);
assert.equal(latencyMetricsEnabled({ LATENCY_METRICS: '1' }), true);
assert.equal(latencyMetricsEnabled({ LATENCY_METRICS: 'true' }), true);

// ── the payload
{
  const base = {
    callId: CALL_ID,
    transcript: [{ role: 'user' as const, text: 'mock' }],
    fromNumber: '+972500000000',
    toNumber: '+972500000001',
    channel: 'pstn' as const,
    durationSeconds: 42,
    engine: { provider: 'openai', model: 'mock-model' },
  };
  // Pinned: the exact bytes sent before this change by a call with no client agent.
  const PINNED =
    '{"callId":"f39f8112641da664","fromNumber":"+972500000000","toNumber":"+972500000001","transcript":[{"role":"user","text":"mock"}],"channel":"pstn","durationSeconds":42,"realtimeProvider":"openai","realtimeModel":"mock-model"}';
  const turns: MeasuredTurn[] = [{ t_ms: 6250, reply_ms: 850 }];

  // no client agent, switch off → no metric key, byte-identical
  const off = callMetricsFields(turns, { clientAgentMode: undefined, latencyMetricsOn: false });
  assert.equal(off, undefined);
  assert.equal(JSON.stringify(buildCallEndPayload({ ...base, ...(off ? { extras: off } : {}) })), PINNED);
  assert.equal(JSON.stringify(buildCallEndPayload(base)), PINNED);

  // turnMetrics carries the mode the call was made in; latencyMetrics has none
  assert.equal(callMetricsFields(turns, { clientAgentMode: 'lead', latencyMetricsOn: false })!.turnMetrics!.mode, 'lead');
  assert.equal(callMetricsFields(turns, { clientAgentMode: 'voice', latencyMetricsOn: false })!.turnMetrics!.mode, 'voice');
  assert.equal('mode' in callMetricsFields(turns, { clientAgentMode: undefined, latencyMetricsOn: true })!.latencyMetrics!, false);

  // no client agent, switch on → latencyMetrics only
  const on = callMetricsFields(turns, { clientAgentMode: undefined, latencyMetricsOn: true })!;
  const pOn = buildCallEndPayload({ ...base, extras: on }) as Record<string, unknown>;
  assert.equal('turnMetrics' in pOn, false);
  assert.deepEqual(pOn['latencyMetrics'], {
    v: 1, turns: [{ t_ms: 6250, reply_ms: 850 }], totalTurns: 1, measuredReplyTurns: 1, unmeasuredReplyTurns: 0, callerTurnsDiscarded: 0, measuredFirstSoundTurns: 0,
    p50ReplyMs: 850, maxReplyMs: 850, p50FirstSoundMs: null, maxFirstSoundMs: null,
  });

  // client agent → turnMetrics only (whatever the switch)
  for (const latencyMetricsOn of [false, true]) {
    const withAgent = callMetricsFields([{ t_ms: 6250, reply_ms: 850, agent_ms: 400 }], { clientAgentMode: 'voice', latencyMetricsOn })!;
    const p = buildCallEndPayload({ ...base, extras: { clientAgentReached: true, ...withAgent } }) as Record<string, unknown>;
    assert.equal('latencyMetrics' in p, false);
    assert.equal(p['clientAgentReached'], true);
    assert.deepEqual(p['turnMetrics'], {
      v: 1,
      mode: 'voice',
      turns: [{ t_ms: 6250, agent_ms: 400, reply_ms: 850 }],
      totalTurns: 1,
      measuredAgentTurns: 1,
      measuredReplyTurns: 1,
      unmeasuredReplyTurns: 0,
      agentTimedOutTurns: 0,
      agentFailedTurns: 0,
      turnsWithoutAgent: 0,
      callerTurnsDiscarded: 0,
      measuredFirstSoundTurns: 0,
      p50AgentMs: 400,
      maxAgentMs: 400,
      p50ReplyMs: 850,
      maxReplyMs: 850,
      p50FirstSoundMs: null,
      maxFirstSoundMs: null,
    });
  }
}

// ── fail-open: a throwing clock, a throwing hook, a throwing tracker
{
  const throwing = () => {
    throw new Error('injected');
  };
  const tracker = createTurnMetricsTracker({ callStartMs: 0, now: throwing });
  assert.doesNotThrow(() => tracker.speechStopped());
  assert.doesNotThrow(() => tracker.agentStateChanged('speaking'));
  assert.doesNotThrow(() => tracker.agentAnswered({ agentMs: 300 }));
  assert.deepEqual(pub(tracker.turns()), [], 'nothing measured, nothing thrown');

  // the clock fails only when the reply starts: that turn is unmeasured
  let calls = 0;
  const flaky = createTurnMetricsTracker({
    callStartMs: 0,
    now: () => {
      calls += 1;
      if (calls === 2) throw new Error('injected');
      return 1000 * calls;
    },
  });
  flaky.speechStopped();
  assert.doesNotThrow(() => flaky.agentStateChanged('speaking'));
  assert.deepEqual(pub(flaky.turns()), [{ t_ms: 1000 }]);
  assert.deepEqual(cats(flaky.turns()), ['unmeasured'], 'own brain: counted as unmeasured');
  assert.doesNotThrow(() => tracker.fillerStarted());
  assert.doesNotThrow(() => tracker.answerReady(5));
  assert.doesNotThrow(() => tracker.assistantSpeech(Number.NaN));

  const reach = createClientAgentReachTracker({ onAgentTiming: throwing });
  assert.doesNotThrow(() => reach.record(true, { agentMs: 200 }));
  assert.equal(reach.reached, true, 'the reach is unchanged');

  const session = new EventEmitter();
  const broken = { speechStopped: throwing, agentStateChanged: throwing, assistantSpeech: throwing };
  wireTurnMetrics(session, broken);
  assert.doesNotThrow(() => session.emit(USER_STATE_CHANGED, { oldState: 'speaking', newState: 'listening' }));
  assert.doesNotThrow(() => session.emit(AGENT_STATE_CHANGED, { oldState: 'thinking', newState: 'speaking' }));
  assert.doesNotThrow(() => session.emit(USER_STATE_CHANGED, null));
  assert.doesNotThrow(() =>
    session.emit(CONVERSATION_ITEM_ADDED, { item: { type: 'message', role: 'assistant', metrics: { startedSpeakingAt: 3 } } }),
  );
  assert.doesNotThrow(() => session.emit(CONVERSATION_ITEM_ADDED, null));

  const badTurns = [{ get t_ms(): number { throw new Error('injected'); } }] as unknown as MeasuredTurn[];
  assert.equal(callMetricsFields(badTurns, { clientAgentMode: 'lead', latencyMetricsOn: false }), undefined);
  assert.doesNotThrow(() => logTurnLatencies(CALL_ID, badTurns, () => {}));
}

console.log('ALL TURN-METRICS TESTS PASSED');
