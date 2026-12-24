// One sentence before a silence / maximum-duration hang-up (src/closing-sentence.ts).
// Fake clock, fake engine.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';

import { CLOSING_LIMITS, createClosingSentence, speaksClosingSentence, type ClosingKind } from '../src/closing-sentence.js';
import { ENDING_SENTENCES, endingInstructions, endingText } from '../src/ending-sentences.js';

beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
afterEach(() => mock.timers.reset());
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

function harness(say?: () => Promise<unknown>) {
  const said: ClosingKind[] = [];
  const closed: string[] = [];
  let finish: () => void = () => {};
  const c = createClosingSentence({
    say: (kind) => {
      said.push(kind);
      return say ? say() : new Promise<void>((r) => (finish = r));
    },
    close: (reason) => void closed.push(reason),
    trailingMs: 600,
    log: () => {},
  });
  return { c, said, closed, finish: () => finish() };
}

test('the sentence is said, then the line closes once, after the trailing window', async () => {
  const h = harness();
  h.c.start('silence', 'silence_30000ms');
  h.c.start('silence', 'again');
  assert.deepEqual(h.said, ['silence']);
  h.c.agentSpeaking();
  h.finish();
  await flush();
  assert.deepEqual(h.closed, []);
  mock.timers.tick(600);
  assert.deepEqual(h.closed, ['silence_30000ms']);
  mock.timers.tick(60_000);
  assert.equal(h.closed.length, 1);
});

test('an engine that never speaks, never stops, fails or throws: the line closes anyway', async () => {
  for (const kind of ['silence', 'max_duration'] as const) {
    const { startMs, totalMs } = CLOSING_LIMITS[kind];
    const mute = harness();
    mute.c.start(kind, 'r');
    mock.timers.tick(startMs - 1);
    assert.deepEqual(mute.closed, []);
    mock.timers.tick(1);
    assert.deepEqual(mute.closed, ['r'], `${kind}: mute`);

    const endless = harness();
    endless.c.start(kind, 'r');
    endless.c.agentSpeaking();
    mock.timers.tick(totalMs);
    mock.timers.tick(600);
    assert.deepEqual(endless.closed, ['r'], `${kind}: endless`);
  }
  const rejects = harness(() => Promise.reject(new Error('closed')));
  rejects.c.start('silence', 'r');
  await flush();
  assert.deepEqual(rejects.closed, ['r']);
  const throws = harness(() => {
    throw new Error('not running');
  });
  throws.c.start('silence', 'r');
  assert.deepEqual(throws.closed, ['r']);
});

test('a caller who speaks cancels a silence hang-up, up to the last moment, and a later one still works', async () => {
  for (const when of ['before', 'during', 'trailing'] as const) {
    const h = harness();
    h.c.start('silence', 'r');
    if (when !== 'before') h.c.agentSpeaking();
    if (when === 'trailing') {
      h.finish();
      await flush();
      mock.timers.tick(599);
    }
    assert.equal(h.c.callerSpoke(), true);
    assert.equal(h.c.active(), false);
    h.finish(); // the interrupted playout ends
    await flush();
    mock.timers.tick(60_000);
    assert.deepEqual(h.closed, [], when);
    h.c.start('silence', 'second');
    mock.timers.tick(60_000);
    assert.deepEqual(h.closed, ['second'], when);
  }
});

test('a maximum duration is not cancelled by the caller', () => {
  const h = harness();
  h.c.start('max_duration', 'max_duration');
  assert.equal(h.c.callerSpoke(), false);
  mock.timers.tick(60_000);
  assert.deepEqual(h.closed, ['max_duration']);
});

test('which calls: phone, live web test, call-me, reception test; never a call we place nor the microphone test', () => {
  for (const kind of ['sip', 'web', 'call_me', 'unknown'] as const) assert.equal(speaksClosingSentence(kind, null), true, kind);
  for (const kind of ['campaign', 'outbound_test'] as const) assert.equal(speaksClosingSentence(kind, null), false, kind);
  assert.equal(speaksClosingSentence('web', { userId: 'u' }), false);
  assert.equal(speaksClosingSentence('web', { userId: 'u', scope: 'reception' }), true);
});

test('the texts: the call language first, the two others offered', () => {
  for (const kind of ['silence', 'max_duration'] as const) {
    for (const lang of ['fr', 'en', 'he'] as const) {
      const text = endingInstructions(kind, lang);
      assert.ok(text.startsWith(`Say exactly: «${ENDING_SENTENCES[kind][lang]}»`));
      for (const other of ['fr', 'en', 'he'] as const) assert.equal(text.split(ENDING_SENTENCES[kind][other]).length, 2, `${lang}: ${other} once`);
    }
  }
  assert.equal(endingText('silence', 'es'), ENDING_SENTENCES.silence.en);
  assert.match(endingInstructions('silence', 'es'), /faithfully/);
});
