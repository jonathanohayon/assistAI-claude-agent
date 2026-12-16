// Connect guard: a realtime connection the provider keeps closing before the
// agent spoke → ONE unrecoverable error → the existing failover. Mock data
// only, loopback only (local WebSocket servers stand in for xAI / OpenAI).
//   1. Behaviour, REAL plugins (xAI and OpenAI) against an accept-then-close
//      server, the SDK's error path reproduced (session `error` → AgentSession
//      Error → the REAL failover): « swap:openai » / « swap:xai » after 3 closes,
//      inside the window, before any audio.
//   2. A single blip MID-CALL (after agent audio): the plugin reconnects, no swap.
//   3. Reset: 2 closes, a healthy connection, 2 closes → no swap.
//   4. The rule, on a fake session and clock: 3 reconnects inside 5 s before any
//      audio → one error; 2 → none; sockets that each lived ≥ 2 s → none; after
//      audio → none; a socket that stayed open ≥ 2 s resets the count; fires once.
//   Presence control: the swap seen in 1 proves the sensor; the same server
//   without the guard → no swap (the silent loop).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';

import { initializeLogger } from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import * as xai from '@livekit/agents-plugin-xai';
import { WebSocketServer } from 'ws';

import {
  CONNECT_GUARD_HEALTHY_MS,
  CONNECT_GUARD_MAX_CLOSES,
  CONNECT_GUARD_WINDOW_MS,
  installConnectGuard,
} from '../src/connect-guard.js';
import { createProviderFailover } from '../src/provider-fallback.js';
import type { RealtimeProvider } from '../src/realtime-provider.js';
import { isSessionClosingProviderError } from '../src/refusal-message.js';
import { withSessionHook } from '../src/session-hook.js';

initializeLogger({ pretty: false, level: 'fatal' });

let groups = 0;
const ok = (m: string) => {
  groups++;
  console.log(`  ok - ${m}`);
};

// ── Harness: a real plugin session + the SDK's error path + the real failover ──
type Script = (n: number, ws: import('ws').WebSocket) => void;

async function run(opts: {
  plugin: 'xai' | 'openai';
  guard: boolean;
  script: Script;
  audioAfterMs?: number;
  waitMs: number;
}): Promise<{ steps: string[]; sockets: number; lines: string[] }> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  let sockets = 0;
  wss.on('connection', (ws) => opts.script(++sockets, ws));
  const port = (wss.address() as AddressInfo).port;
  let spoke = false;
  const lines: string[] = [];
  const steps: string[] = [];
  const initial: RealtimeProvider = opts.plugin;
  const Base = opts.plugin === 'xai' ? xai.realtime.RealtimeModel : openai.realtime.RealtimeModel;
  let model: unknown;
  const holder: { s?: { close(): Promise<void> } } = {};
  const failover = createProviderFailover<unknown>({
    initialProvider: initial,
    initialModel: undefined,
    env: { OPENAI_API_KEY: 'test-key', XAI_API_KEY: 'test-key' },
    gateInstalled: true,
    hasAgentAudio: () => spoke,
    buildModel: (provider) => ({ provider }),
    // session.updateAgent: the new agent's model differs, so the old activity
    // closes its realtime session (agent_activity.js _closeSessionResources).
    swapModel: (_m, provider) => {
      steps.push(`swap:${provider}`);
      void holder.s?.close();
    },
    makeRefusalMessage: () => ({ observe: () => {}, onRefusal: async () => (steps.push('message'), 'played'), playout: () => undefined }) as never,
    makeRefusalReporter: () => () => true,
    remoteLog: () => undefined,
    log: () => {},
  });
  const Model = withSessionHook(Base as typeof xai.realtime.RealtimeModel, (sess) => {
    if (opts.guard) installConnectGuard(sess, { engine: opts.plugin, hasAgentAudio: () => spoke, log: (l) => lines.push(l) });
    // AgentActivity → AgentSession Error → agent.ts → failover.onSessionError.
    (sess as unknown as EventEmitter).on('error', (ev: unknown) => failover.onSessionError({ type: 'error', error: ev, source: model, createdAt: Date.now() }));
  });
  model = new Model({ apiKey: 'test-key', model: 'mock-model', baseURL: `ws://127.0.0.1:${port}/v1` } as never);
  const sess = model as { session(): { close(): Promise<void> } };
  const s = sess.session();
  holder.s = s;
  if (opts.audioAfterMs !== undefined) setTimeout(() => (spoke = true), opts.audioAfterMs);
  await new Promise((r) => setTimeout(r, opts.waitMs));
  await s.close();
  for (const c of wss.clients) c.terminate();
  await new Promise<void>((r) => wss.close(() => r()));
  return { steps, sockets, lines };
}

const closeAtOnce: Script = (_n, ws) => ws.close(1000);

// ── 1. Accept-then-close before any audio → the failover ─────────────────
for (const plugin of ['xai', 'openai'] as const) {
  const r = await run({ plugin, guard: true, script: closeAtOnce, waitMs: 1_500 });
  const to = plugin === 'xai' ? 'openai' : 'xai';
  assert.deepEqual(r.steps, [`swap:${to}`], `${plugin}: one swap, no refusal message`);
  assert.ok(r.sockets >= 4 && r.sockets < 50, `${plugin}: swapped after 3 reconnects (${r.sockets} sockets in 1.5 s, the loop stops being silent)`);
  assert.equal(r.lines.length, 1);
  assert.match(r.lines[0]!, new RegExp(`^\\[realtime\\] connect_guard engine=${plugin} closes=3 window_ms=5000:`));
}
ok('accept-then-close before audio (xAI and OpenAI plugins): « swap » after 3 closes, inside the window, one log line');

// Presence control: the same server, no guard → no swap at all (the silent loop of today).
{
  // Kept short (0.5 s): the unguarded loop opens sockets as fast as it can.
  const r = await run({ plugin: 'xai', guard: false, script: closeAtOnce, waitMs: 500 });
  assert.deepEqual(r.steps, [], 'no guard: no swap, no message');
  assert.ok(r.sockets > 50, `no guard: the hot loop (${r.sockets} sockets in 0.5 s)`);
}
ok('presence control: without the guard the same server gives no swap (the silent hot loop)');

// ── 2. A single blip mid-call (after agent audio) → reconnects, no swap ──
{
  // Socket 1 stays open; the agent speaks at 200 ms; socket 1 drops at 500 ms; socket 2 stays.
  const script: Script = (n, ws) => {
    if (n === 1) setTimeout(() => ws.close(1000), 500);
  };
  const r = await run({ plugin: 'xai', guard: true, script, audioAfterMs: 200, waitMs: 1_500 });
  assert.deepEqual(r.steps, [], 'no swap');
  assert.equal(r.sockets, 2, 'the plugin reconnected once');
  assert.deepEqual(r.lines, []);
}
{
  // Even several drops after audio: today's behaviour, no swap.
  const script: Script = (n, ws) => {
    if (n === 1) setTimeout(() => ws.close(1000), 400);
    else if (n <= 4) ws.close(1000);
  };
  const r = await run({ plugin: 'xai', guard: true, script, audioAfterMs: 200, waitMs: 1_500 });
  assert.deepEqual(r.steps, []);
  assert.equal(r.sockets, 5);
}
ok('after agent audio: a blip (or several) reconnects as today, no swap');

// ── 3. Reset on a healthy connection ─────────────────────────────────────
{
  // Sockets 1-2 close at once, socket 3 stays open 2.5 s (healthy), socket 4 closes at once, socket 5 stays.
  const script: Script = (n, ws) => {
    if (n === 1 || n === 2 || n === 4) ws.close(1000);
    else if (n === 3) setTimeout(() => ws.close(1000), 2_500);
  };
  const r = await run({ plugin: 'xai', guard: true, script, waitMs: 3_500 });
  assert.equal(r.sockets, 5, 'all five sockets opened');
  assert.deepEqual(r.steps, [], '2 closes, healthy, 2 closes: no swap');
  assert.deepEqual(r.lines, []);
}
ok('reset: 2 closes, a healthy connection (≥ 2 s), 2 closes → no swap');

// ── 4. The rule (fake session and clock) ──────────────────────────────────────────────────────────
assert.equal(CONNECT_GUARD_MAX_CLOSES, 3);
assert.equal(CONNECT_GUARD_WINDOW_MS, 5_000);
assert.equal(CONNECT_GUARD_HEALTHY_MS, 2_000);
function fake(audio = false) {
  let t = 1_000_000;
  const sess = new EventEmitter();
  const errors: Array<{ type: string; recoverable: boolean }> = [];
  const lines: string[] = [];
  sess.on('error', (e) => errors.push(e));
  let spoke = audio;
  installConnectGuard(sess, { engine: 'xai', hasAgentAudio: () => spoke, log: (l) => lines.push(l), now: () => t });
  return {
    reconnectAfter: (ms: number) => {
      t += ms;
      sess.emit('session_reconnected', {});
    },
    speak: () => (spoke = true),
    errors,
    lines,
  };
}
{
  const f = fake();
  f.reconnectAfter(50);
  f.reconnectAfter(50);
  assert.equal(f.errors.length, 0, '2 closes: nothing');
  f.reconnectAfter(50);
  assert.equal(f.errors.length, 1, '3 closes inside the window: one error');
  assert.equal(f.errors[0]!.type, 'realtime_model_error');
  assert.equal(f.errors[0]!.recoverable, false);
  assert.equal(isSessionClosingProviderError({ error: f.errors[0] }), true, 'the failover trigger matches it');
  assert.deepEqual(f.lines, [
    '[realtime] connect_guard engine=xai closes=3 window_ms=5000: the connection keeps closing before the agent spoke, reported as unrecoverable',
  ]);
  f.reconnectAfter(50);
  f.reconnectAfter(50);
  assert.equal(f.errors.length, 1, 'fires once');
}
{
  const f = fake();
  f.reconnectAfter(100);
  f.reconnectAfter(1_900); // the socket lived 1.9 s: not healthy
  f.reconnectAfter(1_900);
  assert.equal(f.errors.length, 1, '3 closes in 3.9 s, sockets < 2 s: fires');
}
{
  // Spread out: each socket lived ≥ 2 s (healthy) → never 3 in a row. (Three
  // reconnects whose sockets each lived < 2 s are always < 4 s apart, inside the 5 s window.)
  const f = fake();
  f.reconnectAfter(2_000);
  f.reconnectAfter(2_000);
  f.reconnectAfter(2_000);
  f.reconnectAfter(2_000);
  assert.equal(f.errors.length, 0, 'sockets that each lived 2 s: nothing');
}
{
  const f = fake(true);
  for (let i = 0; i < 6; i++) f.reconnectAfter(10);
  assert.equal(f.errors.length, 0, 'after agent audio: never');
}
{
  const f = fake();
  f.reconnectAfter(10);
  f.reconnectAfter(10);
  f.speak();
  f.reconnectAfter(10);
  assert.equal(f.errors.length, 0, 'audio started between closes: never');
}
{
  const f = fake();
  f.reconnectAfter(10);
  f.reconnectAfter(10);
  f.reconnectAfter(2_500); // the previous socket stayed open 2.5 s: healthy → reset, count 1
  f.reconnectAfter(10);
  assert.equal(f.errors.length, 0, '2 closes, healthy, 2 closes: nothing');
  f.reconnectAfter(10);
  assert.equal(f.errors.length, 1, 'presence: a 3rd close after the reset fires');
}
assert.doesNotThrow(() => installConnectGuard(null, { engine: 'x', hasAgentAudio: () => false }), 'never throws');
ok('rule: 3 closes / 5 s before audio → one unrecoverable error + one log line; reset on a ≥ 2 s socket; never after audio');

console.log(`connect-guard: all assertions passed (${groups} groups)`);
process.exit(0);
