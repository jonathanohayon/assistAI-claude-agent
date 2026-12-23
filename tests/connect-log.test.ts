/** One line per connection attempt at the start of a call: engine, attempt, ms, connected; nothing else. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mock, test } from 'node:test';

import { logConnectAttempts } from '../src/connect-log.js';
import { createStartDeadline } from '../src/start-deadline.js';

const created = { type: 'session.created', session: { instructions: 'secret words' } };

function run(steps: (s: EventEmitter, tick: (ms: number) => void) => void): string[] {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const lines: string[] = [];
    const s = new EventEmitter();
    logConnectAttempts(s, 'xai', (l) => lines.push(l));
    steps(s, (ms) => mock.timers.tick(ms));
    return lines;
  } finally {
    mock.timers.reset();
  }
}

test('connected at once, then nothing more', () => {
  const lines = run((s, tick) => {
    tick(412);
    s.emit('openai_server_event_received', created);
    s.emit('openai_server_event_received', created);
    s.emit('error', { recoverable: true });
  });
  assert.deepEqual(lines, ['[engine_connect] engine=xai attempt=1 ms=412 connected=yes']);
});

test('the wait before a retry is not counted in the attempt', () => {
  const lines = run((s, tick) => {
    tick(8_000);
    s.emit('error', { recoverable: true, error: new Error('+33612345678') });
    tick(100 + 2_000);
    s.emit('error', { recoverable: true });
    tick(2_000 + 300);
    s.emit('openai_server_event_received', { type: 'error' });
    s.emit('openai_server_event_received', created);
  });
  assert.deepEqual(lines, [
    '[engine_connect] engine=xai attempt=1 ms=8000 connected=no',
    '[engine_connect] engine=xai attempt=2 ms=2000 connected=no',
    '[engine_connect] engine=xai attempt=3 ms=300 connected=yes',
  ]);
});

test('an unrecoverable error ends it; a log that throws breaks nothing', () => {
  const lines = run((s, tick) => {
    tick(50);
    s.emit('error', { recoverable: false });
    s.emit('error', { recoverable: true });
    s.emit('openai_server_event_received', created);
  });
  assert.deepEqual(lines, ['[engine_connect] engine=xai attempt=1 ms=50 connected=no']);
  const s = new EventEmitter();
  logConnectAttempts(s, 'openai', () => {
    throw new Error('x');
  });
  s.emit('openai_server_event_received', created);
});

test('the start clock installs it for every engine but Gemini', () => {
  const lines: string[] = [];
  const d = createStartDeadline({ canMove: () => false, engineSpoke: () => false, log: () => {}, connectLog: (l) => lines.push(l) });
  for (const engine of ['openai', 'xai', 'openai_live', 'gemini']) {
    const s = Object.assign(new EventEmitter(), { activeSession: undefined });
    d.watch(s, engine);
    s.emit('openai_server_event_received', created);
  }
  d.stop();
  assert.deepEqual(lines.map((l) => l.replace(/ms=\d+/, 'ms=N')), ['openai', 'xai', 'openai_live'].map((e) => `[engine_connect] engine=${e} attempt=1 ms=N connected=yes`));
});
