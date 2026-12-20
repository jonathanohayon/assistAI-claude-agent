// T5c "lead": a stable interim transcript is taken early (STABLE_MS), and the
// per-turn timing is logged as numbers only. Events are replayed in the order
// the SDK emits them (@livekit/agents, OpenAI Realtime, server VAD):
//   speech_stopped (UserStateChanged speaking→listening)
//   → the model's tool call (often before the transcript)
//   → ...transcription.delta (UserInputTranscribed isFinal:false)
//   → transcription.completed (UserInputTranscribed isFinal:true)
// Mock data only, fake timers, no network.
import assert from 'node:assert/strict';
import { mock } from 'node:test';

import {
  CALLER_SAID_WAIT_MS,
  STABLE_MS,
  callerSaidLogLine,
  createCallerTurnTracker,
  finalAfterLogLine,
} from '../src/caller-turn.js';

const SAID = 'Je voudrais un rendez-vous demain matin.';
const WORDS = ['voudrais', 'rendez-vous', 'demain', 'matin', 'Je'];

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

mock.timers.enable({ apis: ['setTimeout', 'Date'] });

/** Starts a callerSaidWithSource call and lets the test see when it settles. */
function start(turns: ReturnType<typeof createCallerTurnTracker>) {
  const p = turns.callerSaidWithSource();
  const state = { settled: false };
  void p.then(() => (state.settled = true));
  return { p, state };
}

assert.equal(STABLE_MS, 250, 'the stability window is 250 ms');

// ── 1. A stable interim resolves at ~250 ms, source interim-stable ──────────
{
  const turns = createCallerTurnTracker();
  turns.speechEnded();
  turns.interimTranscript('Je voudrais un rendez-vous', 'item_1');
  const { p, state } = start(turns);
  mock.timers.tick(STABLE_MS - 1);
  await flush();
  assert.equal(state.settled, false, 'not before 250 ms');
  mock.timers.tick(1);
  const r = await p;
  assert.deepEqual([r.text, r.source, r.waitedMs], ['Je voudrais un rendez-vous', 'interim-stable', STABLE_MS]);
  assert.equal(r.finalAfterMs, 'pending', 'the final is not in yet');
  // History still gets the final when it lands; the next turn reads it.
  turns.finalTranscript(SAID, 'item_1');
  const next = await turns.callerSaidWithSource();
  assert.deepEqual([next.text, next.source, next.waitedMs], [SAID, 'final', 0]);
}

// ── 2. A growing interim keeps waiting; the final at 600 ms wins ────────────
{
  const turns = createCallerTurnTracker();
  turns.speechEnded();
  turns.interimTranscript('Je', 'item_2');
  const { p, state } = start(turns);
  for (const [t, text] of [
    [200, 'Je voudrais'],
    [400, 'Je voudrais un rendez-vous'],
  ] as const) {
    mock.timers.tick(200);
    await flush();
    assert.equal(state.settled, false, `still growing at ${t} ms`);
    turns.interimTranscript(text, 'item_2');
  }
  mock.timers.tick(200);
  await flush();
  assert.equal(state.settled, false, 'the 250 ms are re-armed on each delta');
  turns.finalTranscript(SAID, 'item_2');
  const r = await p;
  assert.deepEqual([r.text, r.source, r.waitedMs, r.finalAfterMs], [SAID, 'final', 600, 600]);
}

// ── 3. A growing interim that never finalizes: timeout at 1000 ms → interim ─
{
  const turns = createCallerTurnTracker();
  turns.speechEnded();
  const { p, state } = start(turns);
  let text = 'Je';
  for (let t = 0; t < CALLER_SAID_WAIT_MS - 100; t += 100) {
    text += ' mot';
    turns.interimTranscript(text, 'item_3');
    mock.timers.tick(100);
    await flush();
    assert.equal(state.settled, false);
  }
  mock.timers.tick(100);
  const r = await p;
  assert.deepEqual([r.text, r.source, r.waitedMs], [text, 'interim', CALLER_SAID_WAIT_MS]);
  assert.equal(turns.pending, false, 'a timed-out turn is not awaited again');
}

// ── 4. The final before any interim: final, immediately ─────────────────────
{
  const turns = createCallerTurnTracker();
  turns.speechEnded();
  const { p } = start(turns);
  mock.timers.tick(30);
  turns.finalTranscript(SAID, 'item_4');
  const r = await p;
  assert.deepEqual([r.text, r.source, r.waitedMs, r.finalAfterMs], [SAID, 'final', 30, 30]);
}

// ── 5. No interim, no final: none after 1000 ms ─────────────────────────────
{
  const turns = createCallerTurnTracker();
  turns.speechEnded();
  const { p, state } = start(turns);
  mock.timers.tick(CALLER_SAID_WAIT_MS - 1);
  await flush();
  assert.equal(state.settled, false, 'no interim: wait for the final');
  mock.timers.tick(1);
  const r = await p;
  assert.deepEqual([r.text, r.source, r.waitedMs, r.finalAfterMs], ['', 'none', CALLER_SAID_WAIT_MS, 'pending']);
}

// ── 6. An empty interim never counts as stable ──────────────────────────────
{
  const turns = createCallerTurnTracker();
  turns.speechEnded();
  turns.interimTranscript('', 'item_6');
  turns.interimTranscript('   ', 'item_6');
  const { p, state } = start(turns);
  mock.timers.tick(STABLE_MS * 3);
  await flush();
  assert.equal(state.settled, false, 'blank interims are not words');
  turns.finalTranscript(SAID, 'item_6');
  const r = await p;
  assert.equal(r.source, 'final');
}

// ── 7. final_after_ms is measured from speech_stopped, late finals logged ───
{
  const late: Array<[number, number]> = [];
  const turns = createCallerTurnTracker({ onLateFinal: (ms, turn) => late.push([ms, turn]) });
  // Turn 1: the final lands before the tool call; not reported as late.
  turns.speechEnded();
  mock.timers.tick(120);
  turns.finalTranscript('Bonjour', 'item_7a');
  const first = await turns.callerSaidWithSource();
  assert.equal(first.finalAfterMs, 120, 'speech_stopped → final');
  assert.equal(late.length, 0, 'a final in before the tool call is not late');
}
{
  const late: Array<[number, number]> = [];
  const turns = createCallerTurnTracker({ onLateFinal: (ms, turn) => late.push([ms, turn]) });
  turns.speechEnded();
  mock.timers.tick(80);
  turns.interimTranscript('Je voudrais un rendez-vous', 'item_7c');
  const { p } = start(turns);
  mock.timers.tick(STABLE_MS);
  const r = await p;
  assert.deepEqual([r.source, r.finalAfterMs], ['interim-stable', 'pending']);
  mock.timers.tick(470);
  turns.finalTranscript(SAID, 'item_7c');
  assert.deepEqual(late, [[80 + STABLE_MS + 470, 1]], 'the late final, from speech_stopped, once');
  turns.finalTranscript('', 'item_extra');
  assert.equal(late.length, 1, 'a final with no turn reports nothing');
}

// ── 8. The log lines are numbers only, never the caller's words ─────────────
{
  const lines: string[] = [];
  const turns = createCallerTurnTracker({ onLateFinal: (ms, turn) => lines.push(finalAfterLogLine(ms, turn)) });
  turns.speechEnded();
  turns.interimTranscript(SAID, 'item_8');
  const { p } = start(turns);
  mock.timers.tick(STABLE_MS);
  lines.push(callerSaidLogLine(await p));
  mock.timers.tick(300);
  turns.finalTranscript(SAID, 'item_8');
  turns.speechEnded();
  turns.finalTranscript('Merci beaucoup', 'item_9');
  lines.push(callerSaidLogLine(await turns.callerSaidWithSource()));
  for (const source of ['final', 'interim', 'interim-stable', 'none'] as const) {
    lines.push(callerSaidLogLine({ source, waitedMs: 1000, finalAfterMs: 'pending' }));
  }
  assert.deepEqual(lines.slice(0, 3), [
    '[client_agent] caller_said source=interim-stable waited_ms=250 final_after_ms=pending',
    '[client_agent] final_after_ms=550 turn=1',
    '[client_agent] caller_said source=final waited_ms=0 final_after_ms=0',
  ]);
  const NUMBERS_ONLY =
    /^\[client_agent\] (caller_said source=(final|interim|interim-stable|none) waited_ms=\d+ final_after_ms=(\d+|pending)|final_after_ms=\d+ turn=\d+)$/;
  for (const line of lines) {
    assert.match(line, NUMBERS_ONLY);
    for (const w of [...WORDS, 'Merci', 'beaucoup']) assert.ok(!line.includes(w), 'never the caller\'s words');
  }
}

console.log('caller-turn-stable: ok');
