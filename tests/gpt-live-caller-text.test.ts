// GPT-Live gives a turn's final transcript BEFORE its speech_stopped (the
// plugin's endSpeech), the other engines after: no wait on the first, the wait
// kept on the others, and never the PREVIOUS question sent for the new one.
// The order is taken from the REAL plugin session (no connection, no key used),
// then replayed on the tracker. Fake timers, mock data, no network.
import assert from 'node:assert/strict';
import { mock } from 'node:test';

import { initializeLogger } from '@livekit/agents';
import { GPTLiveModel } from '@livekit/agents/llm/openai_realtime/gpt_live_model';

import { CALLER_SAID_WAIT_MS, STABLE_MS, createCallerTurnTracker } from '../src/caller-turn.js';

const Q1 = 'Combien coûte le café mock ?';
const Q2 = 'Et la livraison mock ?';

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

// ── 1. The plugin's own order: final, then stop ─────────────────────────────
{
  initializeLogger({ pretty: false, level: 'silent' });
  const model = new GPTLiveModel({ apiKey: 'mock-key-not-used' } as never) as unknown as { duplexModel?: unknown; session(): unknown };
  const proto = Object.getPrototypeOf(((model.duplexModel ?? model) as { session(): object }).session()) as {
    endSpeech(role: string): void;
  };
  const order: string[] = [];
  const fake = {
    speech: new Map([['user', { messageId: 'm1', text: Q1, startedAt: 1 }]]),
    emit: (type: string, ev: { isFinal?: boolean }) => void order.push(ev.isFinal ? 'final' : type),
  };
  proto.endSpeech.call(fake, 'user');
  assert.deepEqual(order, ['final', 'input_speech_stopped'], 'the plugin gives the final first (if this changes, finalBeforeStop must go)');
}

mock.timers.enable({ apis: ['setTimeout', 'Date'] });

const live = () => createCallerTurnTracker({ finalBeforeStop: () => true });
function start(turns: ReturnType<typeof createCallerTurnTracker>) {
  const state: { r?: { text: string; source: string; waitedMs: number; finalAfterMs: unknown } } = {};
  void turns.callerSaidWithSource().then((r) => (state.r = r));
  return state;
}

// ── 2. GPT-Live: every question at once, each with its own words ────────────
{
  const turns = live();
  for (const [id, q] of [['a', Q1], ['b', Q2], ['c', Q1]] as const) {
    turns.interimTranscript(q.slice(0, 8), id);
    turns.interimTranscript(q, id);
    turns.finalTranscript(q, id);
    turns.speechEnded();
    const s = start(turns);
    await flush();
    assert.deepEqual([s.r?.text, s.r?.source, s.r?.waitedMs, s.r?.finalAfterMs], [q, 'final', 0, 0], `${id}: no wait, its own words`);
  }
  assert.equal(turns.pending, false);
}

// ── 3. GPT-Live hands over BEFORE the end of the turn: the new words, never the previous question ──
{
  const turns = live();
  turns.interimTranscript(Q1, 'a');
  turns.finalTranscript(Q1, 'a');
  turns.speechEnded();
  turns.interimTranscript('Et la', 'b');
  const s = start(turns);
  await flush();
  assert.equal(s.r, undefined, 'words still coming: not sent yet');
  mock.timers.tick(STABLE_MS - 50);
  turns.interimTranscript(Q2, 'b');
  mock.timers.tick(STABLE_MS - 1);
  await flush();
  assert.equal(s.r, undefined, 'a new word starts the quiet time again');
  mock.timers.tick(1);
  await flush();
  assert.deepEqual([s.r?.text, s.r?.source], [Q2, 'interim-stable']);
  // …and its final then its stop leave nothing pending.
  turns.finalTranscript(Q2, 'b');
  turns.speechEnded();
  const after = start(turns);
  await flush();
  assert.deepEqual([after.r?.text, after.r?.waitedMs], [Q2, 0]);
}

// ── 4. GPT-Live, a stop whose final did NOT come first: the wait stays ──────
{
  const turns = live();
  turns.finalTranscript(Q1, 'a');
  turns.interimTranscript(Q2, 'b'); // new words take the « final first » mark away
  turns.speechEnded();
  const s = start(turns);
  await flush();
  assert.equal(s.r, undefined);
  turns.finalTranscript(Q2, 'b');
  await flush();
  assert.equal(s.r?.text, Q2, 'the new question, not the previous one');
}

// ── 5. The other engines: today's behaviour, to the millisecond ─────────────
for (const [name, opts] of [['no option', {}], ['another engine', { finalBeforeStop: () => false }]] as const) {
  // A final repeated between two turns must not cancel the next wait: it would send the previous question.
  const turns = createCallerTurnTracker(opts);
  turns.speechEnded();
  turns.finalTranscript(Q1, 'a');
  turns.finalTranscript(Q1, 'a-again');
  turns.speechEnded();
  const s = start(turns);
  mock.timers.tick(CALLER_SAID_WAIT_MS - 1);
  await flush();
  assert.equal(s.r, undefined, `${name}: still waiting just before 1 s`);
  turns.finalTranscript(Q2, 'b');
  await flush();
  assert.deepEqual([s.r?.text, s.r?.waitedMs], [Q2, CALLER_SAID_WAIT_MS - 1], `${name}: the new question`);
  // Nothing comes: 1 s, no more.
  turns.speechEnded();
  const late = start(turns);
  mock.timers.tick(CALLER_SAID_WAIT_MS);
  await flush();
  assert.equal(late.r?.waitedMs, CALLER_SAID_WAIT_MS, `${name}: the 1 s limit`);
}

// ── 6. GPT-Live falls back to another engine during the call: the wait is back ──
{
  let provider = 'openai_live';
  const turns = createCallerTurnTracker({ finalBeforeStop: () => provider === 'openai_live' });
  turns.finalTranscript(Q1, 'a');
  provider = 'openai';
  turns.speechEnded();
  const s = start(turns);
  await flush();
  assert.equal(s.r, undefined, 'the final of the engine that left does not count for the new one');
  turns.finalTranscript(Q2, 'b');
  await flush();
  assert.equal(s.r?.text, Q2);
}

mock.timers.reset();
console.log("ok: GPT-Live's caller text is taken at once, the other engines still wait, never the previous question");
