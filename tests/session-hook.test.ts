import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as google from '@livekit/agents-plugin-google';
import * as openai from '@livekit/agents-plugin-openai';
import * as xai from '@livekit/agents-plugin-xai';

import { withSessionHook } from '../src/session-hook.js';

const OPTIONS = {
  instructions: 'mock instructions',
  tools: { mock_tool: {} },
} as never;

// Behaviour with a fake base: the options reach super.session unchanged,
// the hook sees the session, and the session is returned.
{
  const received: unknown[][] = [];
  class FakeModel {
    session(...args: unknown[]) {
      received.push(args);
      return { id: 'fake-session' };
    }
  }
  const hooked: unknown[] = [];
  const Hooked = withSessionHook(FakeModel, (sess) => hooked.push(sess));
  const model = new Hooked();

  const sess = model.session(OPTIONS);
  assert.deepEqual(received, [[OPTIONS]], 'options forwarded to the base');
  assert.deepEqual(sess, { id: 'fake-session' }, 'base session returned');
  assert.equal(hooked[0], sess, 'hook receives the same session');

  model.session();
  assert.deepEqual(received[1], [], 'no options stays no options');
}

// The three real plugin bases: their prototype session is replaced by a
// recorder (no network, no instantiation), and the hooked subclass must
// pass the options through for each engine.
const engines = [
  ['openai', openai.realtime.RealtimeModel],
  ['xai', xai.realtime.RealtimeModel],
  ['gemini', google.realtime.RealtimeModel],
] as const;
for (const [name, Base] of engines) {
  const proto = Base.prototype as unknown as { session: (...args: unknown[]) => unknown };
  const original = proto.session;
  const received: unknown[][] = [];
  const fakeSession = { engine: name };
  proto.session = (...args: unknown[]) => {
    received.push(args);
    return fakeSession;
  };
  try {
    let hooked: unknown = null;
    const Hooked = withSessionHook(Base, (sess) => {
      hooked = sess;
    });
    const sess = (Hooked.prototype.session as (...args: unknown[]) => unknown).call({}, OPTIONS);
    assert.deepEqual(received, [[OPTIONS]], `${name}: options reach super.session`);
    assert.equal(sess, fakeSession, `${name}: session returned`);
    assert.equal(hooked, fakeSession, `${name}: hook runs`);
  } finally {
    proto.session = original;
  }
}

// Source guard: agent.ts builds all three engines through withSessionHook
// and never calls super.session() without its arguments again.
{
  const here = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(resolve(here, '../agent.ts'), 'utf8');
  for (const base of [
    'openai.realtime.RealtimeModel',
    'xai.realtime.RealtimeModel',
    'google.realtime.RealtimeModel',
  ]) {
    // OpenAI and Grok go through src/standby.ts, which forwards the options too (tests/start-standby.test.ts).
    const wrapped = `withSessionHook(withStandby(${base.replace('.RealtimeModel', '')},`;
    assert.ok(src.includes(`withSessionHook(${base},`) || src.includes(wrapped), `agent.ts wraps ${base} with withSessionHook`);
  }
  assert.ok(!/super\.session\(\s*\)/.test(src), 'agent.ts has no argument-less super.session()');
  assert.ok(!/override\s+session\(\s*\)/.test(src), 'agent.ts has no argument-less session() override');

  const hook = readFileSync(resolve(here, '../src/session-hook.ts'), 'utf8');
  assert.ok(/super\.session\(\.\.\.args\)/.test(hook), 'the hook forwards ...args to super.session');
}

console.log('ALL SESSION-HOOK TESTS PASSED');
