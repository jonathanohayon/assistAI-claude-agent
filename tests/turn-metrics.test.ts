// Per-turn response times (src/turn-metrics.ts) and their /api/calls/end keys
// (src/post-call.ts). Mock ids and data only; the SDK session is a plain
// EventEmitter emitting the SDK's event names in the real order.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type https from 'node:https';

import { voice } from '@livekit/agents';

import { runClientAgentVoiceTurn } from '../src/brain-mode.js';
import { createClientAgentReachTracker } from '../src/client-agent-reach.js';
import { askClientAgent, buildClientAgentRequest, type ClientAgentResult } from '../src/client-agent.js';
import { buildCallEndPayload } from '../src/post-call.js';
import {
  AGENT_MS_METHOD,
  AGENT_STATE_CHANGED,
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

// ── method strings, verbatim (the web pins them)
assert.equal(AGENT_MS_METHOD, "request sent → answer received, measured by Vox Tamara's server");
assert.equal(REPLY_MS_METHOD, "end of caller speech → first reply audio, measured by Vox Tamara's server");

// ── the SDK event names used are the SDK's own
assert.equal(USER_STATE_CHANGED, voice.AgentSessionEventTypes.UserStateChanged);
assert.equal(AGENT_STATE_CHANGED, voice.AgentSessionEventTypes.AgentStateChanged);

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
  const m = buildTurnMetrics(turns);
  assert.deepEqual(m, {
    v: 1,
    turns: [
      { t_ms: 1000, agent_ms: 400, reply_ms: 900 },
      { t_ms: 5000, reply_ms: 700 },
      { t_ms: 9000, agent_ms: 800 },
      { t_ms: 12000 },
    ],
    totalTurns: 4,
    measuredAgentTurns: 2,
    measuredReplyTurns: 2,
    p50AgentMs: 800,
    maxAgentMs: 800,
    p50ReplyMs: 900,
    maxReplyMs: 900,
  });
}

{
  // all unmeasured → that metric's p50 / max are null
  const m = buildTurnMetrics([{ t_ms: 1200 }, { t_ms: 3400, reply_ms: 650 }]);
  assert.equal(m.measuredAgentTurns, 0);
  assert.equal(m.p50AgentMs, null);
  assert.equal(m.maxAgentMs, null);
  assert.equal(m.p50ReplyMs, 650);
  const none = buildTurnMetrics([]);
  assert.deepEqual(none, {
    v: 1, turns: [], totalTurns: 0, measuredAgentTurns: 0, measuredReplyTurns: 0,
    p50AgentMs: null, maxAgentMs: null, p50ReplyMs: null, maxReplyMs: null,
  });
}

{
  // the 50-turn cap: the first 50 listed, totals and stats over every turn
  const turns: MeasuredTurn[] = Array.from({ length: 60 }, (_, i) => ({ t_ms: i * 1000, reply_ms: i + 1, agent_ms: 10 * (i + 1) }));
  const m = buildTurnMetrics(turns);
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

// ── t_ms relative to the call start; integer ms; reply_ms wiring with the
// SDK events in the real order (greeting, then two caller turns)
{
  let clock = 50_000;
  const tracker = createTurnMetricsTracker({ callStartMs: 50_000, now: () => clock });
  const session = new EventEmitter();
  wireTurnMetrics(session, tracker);
  const user = (oldState: string, newState: string) => session.emit(USER_STATE_CHANGED, { type: 'user_state_changed', oldState, newState });
  const agent = (oldState: string, newState: string) => session.emit(AGENT_STATE_CHANGED, { type: 'agent_state_changed', oldState, newState });

  agent('initializing', 'listening');
  clock = 50_400;
  agent('listening', 'speaking'); // the greeting: no caller turn yet, ignored
  clock = 53_000;
  agent('speaking', 'listening');
  clock = 54_000;
  user('listening', 'speaking');
  clock = 56_250.4;
  user('speaking', 'listening'); // speech_stopped, turn 1
  clock = 56_600;
  agent('listening', 'thinking');
  clock = 57_100;
  agent('thinking', 'speaking'); // first reply audio: 849.6 → 850
  clock = 59_000;
  agent('speaking', 'listening');
  clock = 60_000;
  user('listening', 'speaking');
  clock = 61_000;
  user('speaking', 'listening'); // turn 2
  clock = 61_300;
  agent('listening', 'thinking');
  // the caller speaks again before any reply: turn 2 stays unmeasured
  clock = 61_500;
  user('listening', 'speaking');
  clock = 62_000;
  user('speaking', 'listening'); // turn 3
  clock = 62_700;
  agent('thinking', 'speaking');
  clock = 63_000;
  agent('speaking', 'speaking'); // not a transition: ignored
  // turn 4 ends while the agent is still speaking (overlap): unmeasured
  user('listening', 'speaking');
  clock = 63_500;
  user('speaking', 'listening');
  clock = 64_000;
  agent('speaking', 'listening');
  clock = 64_500;
  agent('listening', 'speaking');
  // 'away' after speaking is a speech_stopped too
  clock = 70_000;
  agent('speaking', 'listening');
  user('listening', 'speaking');
  clock = 71_000;
  user('speaking', 'away');
  clock = 71_900;
  agent('listening', 'speaking');

  assert.deepEqual(tracker.turns(), [
    { t_ms: 6250, reply_ms: 850 },
    { t_ms: 11000 },
    { t_ms: 12000, reply_ms: 700 },
    { t_ms: 13500 },
    { t_ms: 21000, reply_ms: 900 },
  ]);
  for (const t of tracker.turns()) {
    assert.ok(Number.isInteger(t.t_ms));
    if (t.reply_ms !== undefined) assert.ok(Number.isInteger(t.reply_ms));
  }
}

// ── agent_ms: attributed to the turn during which the request was sent
{
  let clock = 0;
  const tracker = createTurnMetricsTracker({ callStartMs: 0, now: () => clock });
  clock = 300;
  tracker.agentAnswered(250); // the opening request, before any turn: not attributed
  clock = 2000;
  tracker.speechStopped(); // turn 1
  clock = 3000;
  tracker.speechStopped(); // turn 2, while turn 1's request is in flight
  clock = 3200;
  tracker.agentAnswered(1150.6); // sent at 2049.4 → turn 1
  clock = 3900;
  tracker.agentAnswered(600); // sent at 3300 → turn 2
  clock = 4000;
  tracker.agentAnswered(500); // a second request of turn 2: the first one wins
  tracker.agentAnswered(Number.NaN); // junk: ignored
  tracker.agentAnswered(-5);
  assert.deepEqual(tracker.turns(), [
    { t_ms: 2000, agent_ms: 1151 },
    { t_ms: 3000, agent_ms: 600 },
  ]);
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
}

// ── voice mode: the reach tracker forwards agentMs to the turn tracker
{
  let clock = 1000;
  const tracker = createTurnMetricsTracker({ callStartMs: 0, now: () => clock });
  const reach = createClientAgentReachTracker({ onAgentMs: (ms) => tracker.agentAnswered(ms) });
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
  assert.deepEqual(tracker.turns(), [{ t_ms: 1000, agent_ms: 640 }]);
}

// ── the log line: numbers only, never words
{
  const lines: string[] = [];
  logTurnLatencies(CALL_ID, [{ t_ms: 6250, reply_ms: 850, agent_ms: 400 }, { t_ms: 11000 }], (l) => lines.push(l));
  assert.deepEqual(lines, [
    `[latency] call=${CALL_ID} turn=1 t_ms=6250 reply_ms=850 agent_ms=400`,
    `[latency] call=${CALL_ID} turn=2 t_ms=11000 reply_ms=- agent_ms=-`,
  ]);
  const shape = /^\[latency\] call=[0-9a-f]+ turn=\d+ t_ms=\d+ reply_ms=(\d+|-) agent_ms=(\d+|-)$/;
  for (const l of lines) assert.match(l, shape);
  assert.match(latencyLogLine(CALL_ID, 3, { t_ms: 0, reply_ms: 0 }), shape);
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
  const off = callMetricsFields(turns, { hasClientAgent: false, latencyMetricsOn: false });
  assert.equal(off, undefined);
  assert.equal(JSON.stringify(buildCallEndPayload({ ...base, ...(off ? { extras: off } : {}) })), PINNED);
  assert.equal(JSON.stringify(buildCallEndPayload(base)), PINNED);

  // no client agent, switch on → latencyMetrics only
  const on = callMetricsFields(turns, { hasClientAgent: false, latencyMetricsOn: true })!;
  const pOn = buildCallEndPayload({ ...base, extras: on }) as Record<string, unknown>;
  assert.equal('turnMetrics' in pOn, false);
  assert.deepEqual(pOn['latencyMetrics'], {
    v: 1, turns: [{ t_ms: 6250, reply_ms: 850 }], totalTurns: 1, measuredReplyTurns: 1, p50ReplyMs: 850, maxReplyMs: 850,
  });

  // client agent → turnMetrics only (whatever the switch)
  for (const latencyMetricsOn of [false, true]) {
    const withAgent = callMetricsFields([{ t_ms: 6250, reply_ms: 850, agent_ms: 400 }], { hasClientAgent: true, latencyMetricsOn })!;
    const p = buildCallEndPayload({ ...base, extras: { clientAgentReached: true, ...withAgent } }) as Record<string, unknown>;
    assert.equal('latencyMetrics' in p, false);
    assert.equal(p['clientAgentReached'], true);
    assert.deepEqual(p['turnMetrics'], {
      v: 1,
      turns: [{ t_ms: 6250, agent_ms: 400, reply_ms: 850 }],
      totalTurns: 1,
      measuredAgentTurns: 1,
      measuredReplyTurns: 1,
      p50AgentMs: 400,
      maxAgentMs: 400,
      p50ReplyMs: 850,
      maxReplyMs: 850,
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
  assert.doesNotThrow(() => tracker.agentAnswered(300));
  assert.deepEqual(tracker.turns(), [], 'nothing measured, nothing thrown');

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
  assert.deepEqual(flaky.turns(), [{ t_ms: 1000 }]);

  const reach = createClientAgentReachTracker({ onAgentMs: throwing });
  assert.doesNotThrow(() => reach.record(true, 200));
  assert.equal(reach.reached, true, 'the reach is unchanged');

  const session = new EventEmitter();
  const broken = { speechStopped: throwing, agentStateChanged: throwing, agentAnswered: throwing, turns: () => [] };
  wireTurnMetrics(session, broken);
  assert.doesNotThrow(() => session.emit(USER_STATE_CHANGED, { oldState: 'speaking', newState: 'listening' }));
  assert.doesNotThrow(() => session.emit(AGENT_STATE_CHANGED, { oldState: 'thinking', newState: 'speaking' }));
  assert.doesNotThrow(() => session.emit(USER_STATE_CHANGED, null));

  const badTurns = [{ get t_ms(): number { throw new Error('injected'); } }] as unknown as MeasuredTurn[];
  assert.equal(callMetricsFields(badTurns, { hasClientAgent: true, latencyMetricsOn: false }), undefined);
  assert.doesNotThrow(() => logTurnLatencies(CALL_ID, badTurns, () => {}));
}

console.log('ALL TURN-METRICS TESTS PASSED');
