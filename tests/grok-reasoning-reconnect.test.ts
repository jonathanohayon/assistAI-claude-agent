// Grok Voice: reasoning "none" survives the plugin's reconnect. Mock data only,
// loopback only (a local WebSocket server stands in for xAI; no key, no network).
//   1. The URL: grokBaseURL puts reasoning.effort on xAI's base; no effort → undefined.
//   2. Behaviour: the REAL xai.realtime.RealtimeModel, recycled after 300 ms
//      (maxSessionDuration, the same path as the 20-min recycle). Each socket the
//      plugin opens must carry reasoning "none", either on its URL or in a
//      session.update it sent. The worker's one-shot hook (agent.ts) is
//      reproduced, so the initial-only path is visible: without the URL, the
//      SECOND socket has neither (presence control below).
//   3. Byte-identical when the profile sets no effort (today's "high" accounts):
//      the options have no baseURL, so the plugin keeps its own xAI default.
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { initializeLogger } from '@livekit/agents';
import * as xai from '@livekit/agents-plugin-xai';
import { WebSocketServer } from 'ws';

import { geminiModelOptions } from '../src/gemini-live.js';
import { gptLiveModelOptions } from '../src/gpt-live.js';
import { XAI_REALTIME_BASE_URL, grokBaseURL, grokModelOptions } from '../src/grok-connection.js';
import { openaiSessionOptions } from '../src/openai-session-options.js';
import { geminiLiveOptions } from '../src/realtime-provider.js';
import { withSessionHook } from '../src/session-hook.js';
import { mapGemini, mapGrok, resolveVoiceProfile } from '../src/voice-profile.js';

initializeLogger({ pretty: false, level: 'fatal' });

let groups = 0;
const ok = (m: string) => {
  groups++;
  console.log(`  ok - ${m}`);
};

// ── 1. The URL ────────────────────────────────────────────────────────────
assert.equal(grokBaseURL('none'), 'wss://api.x.ai/v1?reasoning.effort=none');
assert.equal(grokBaseURL(undefined), undefined);
assert.equal(grokBaseURL(''), undefined);
// Our constant is the plugin's own default base URL (presence: read from the plugin).
const pluginDefault = new xai.realtime.RealtimeModel({ apiKey: 'test-key' }) as unknown as { _options: { baseURL: string } };
assert.equal(pluginDefault._options.baseURL, XAI_REALTIME_BASE_URL);
ok('URL: reasoning.effort on xAI\'s base (the plugin default); no effort → no URL');

const base = { model: 'grok-voice-mock', voice: 'eve', apiKey: 'test-key' };

// ── 2. Behaviour across a reconnect ──────────────────────────────────────
type Conn = { url: string; messages: Array<Record<string, any>> };

async function runTwoSockets(options: Record<string, unknown>, oneShotHook: boolean): Promise<Conn[]> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const conns: Conn[] = [];
  let reached!: () => void;
  const twoSockets = new Promise<void>((r) => (reached = r));
  wss.on('connection', (ws, req) => {
    const c: Conn = { url: req.url ?? '', messages: [] };
    conns.push(c);
    ws.on('message', (data) => c.messages.push(JSON.parse(String(data))));
    if (conns.length >= 2) setTimeout(reached, 300);
  });
  const port = (wss.address() as AddressInfo).port;
  // The worker's hook (agent.ts LoggingGrokModel): one session.update at session creation.
  const Model = withSessionHook(xai.realtime.RealtimeModel, (sess) => {
    // The recycle is reported as a recoverable error event (the worker listens too).
    (sess as unknown as { on(e: string, f: () => void): void }).on('error', () => {});
    if (oneShotHook) sess.sendEvent({ type: 'session.update', session: { reasoning: { effort: 'none' } } } as never);
  });
  const opts = { ...options } as Record<string, unknown>;
  if (typeof opts.baseURL === 'string') opts.baseURL = opts.baseURL.replace(XAI_REALTIME_BASE_URL, `ws://127.0.0.1:${port}/v1`);
  else opts.baseURL = `ws://127.0.0.1:${port}/v1`; // the plugin default, pointed at loopback
  const model = new Model({ ...opts, maxSessionDuration: 300 } as never);
  const sess = model.session() as unknown as { close(): Promise<void> };
  const timeout = setTimeout(() => reached(), 10_000);
  await twoSockets;
  clearTimeout(timeout);
  await sess.close();
  for (const c of wss.clients) c.terminate();
  await new Promise<void>((r) => wss.close(() => r()));
  return conns;
}

/** reasoning "none" on this socket: on its URL, or in a session.update it carried. */
function socketHasNone(c: Conn): boolean {
  const q = new URL(c.url, 'ws://x').searchParams.get('reasoning.effort');
  const upd = c.messages.some((m) => m.type === 'session.update' && m.session?.reasoning?.effort === 'none');
  return q === 'none' || upd;
}

// The worker's path: the URL from grokModelOptions + the one-shot hook.
const fixed = await runTwoSockets(grokModelOptions(base, { reasoningEffort: 'none' }, 'eve'), true);
assert.ok(fixed.length >= 2, `the plugin reconnected (${fixed.length} sockets)`);
// First what xAI sees (effort "none" on each socket, by whatever channel), then how.
for (const [i, c] of fixed.entries()) assert.ok(socketHasNone(c), `socket ${i + 1}: reasoning none`);
for (const [i, c] of fixed.entries()) {
  assert.equal(new URL(c.url, 'ws://x').searchParams.get('reasoning.effort'), 'none', `socket ${i + 1}: reasoning.effort=none on the URL`);
  assert.equal(new URL(c.url, 'ws://x').searchParams.get('model'), 'grok-voice-mock', `socket ${i + 1}: the model still added`);
}
// Socket 2 is a real reconnect: the plugin replayed its session.update there, without `reasoning`.
assert.ok(fixed[1]!.messages.some((m) => m.type === 'session.update'), 'socket 2: the plugin replayed session.update');
assert.ok(!fixed[1]!.messages.some((m) => m.session?.reasoning !== undefined), 'socket 2: the replay has no reasoning (why the URL is needed)');
ok(`reconnect: every socket (${fixed.length}) carries reasoning.effort=none on its URL`);

// Presence control: the initial-only path (the hook alone, no URL) → the second socket has no "none".
const initialOnly = await runTwoSockets({ model: 'grok-voice-mock', voice: 'eve', apiKey: 'test-key' }, true);
assert.ok(initialOnly.length >= 2);
assert.equal(socketHasNone(initialOnly[0]!), true, 'presence: the sensor sees the one-shot update on socket 1');
assert.equal(socketHasNone(initialOnly[1]!), false, 'the initial-only path loses "none" on socket 2 (the bug)');
ok('presence control: the hook alone reaches socket 1 only; the sensor sees it');

// Byte-identical without an effort: no reasoning anywhere, on any socket.
const high = await runTwoSockets(grokModelOptions(base, {}, 'eve'), false);
for (const c of high) {
  assert.equal(new URL(c.url, 'ws://x').searchParams.has('reasoning.effort'), false);
  assert.ok(!c.messages.some((m) => m.session?.reasoning !== undefined));
}
ok('no effort (xAI default "high"): no reasoning on any URL or session.update, as before');

// ── 3. Byte-identical without an effort ──────────────────────────────────
const td = { type: 'server_vad', threshold: 0.6 };
assert.deepEqual(grokModelOptions(base, {}, 'eve'), { model: 'grok-voice-mock', voice: 'eve', apiKey: 'test-key' });
assert.deepEqual(grokModelOptions(base, { turnDetection: td }, 'rex'), { model: 'grok-voice-mock', voice: 'rex', apiKey: 'test-key', turnDetection: td });
assert.ok(!('baseURL' in grokModelOptions(base, { turnDetection: td }, 'rex')), 'no effort → no baseURL key');
// Today's inline shape in agent.ts, for comparison: {...grokOptions, ...turnDetection?, voice}.
assert.equal(
  JSON.stringify(grokModelOptions(base, { turnDetection: td }, 'rex')),
  JSON.stringify({ ...base, ...{ turnDetection: td }, voice: 'rex' }),
  'same keys in the same order as before',
);
assert.deepEqual(grokModelOptions(base, { reasoningEffort: 'none' }, 'eve'), {
  ...base,
  baseURL: 'wss://api.x.ai/v1?reasoning.effort=none',
  voice: 'eve',
});
ok('options: no effort → byte-identical to before (no baseURL); "none" → only baseURL added');

// The other engines' builders never see the xAI URL, even for a "none" profile.
const noneProfile = resolveVoiceProfile({ grokReasoning: 'none' } as never);
const mapCtx = { model: 'gpt-realtime-2.1', speed: 1, primaryLanguage: 'fr', webhookMode: false };
assert.equal(mapGrok(noneProfile, mapCtx).reasoningEffort, 'none', 'presence: the profile does ask for none');
const oa = openaiSessionOptions({
  apiKey: 'test-key',
  baseURL: 'wss://api.openai.com/v1',
  model: 'gpt-realtime-2.1',
  modalities: ['audio'],
  voice: 'marin',
  transcriptionModel: 'gpt-realtime-whisper',
  profile: noneProfile,
  mapCtx,
} as never);
assert.equal(oa.baseURL, 'wss://api.openai.com/v1', 'OpenAI: its own base URL, untouched');
const gem = geminiModelOptions(geminiLiveOptions({ voice: 'coral' } as never, {}), mapGemini(noneProfile, mapCtx), 'Kore');
assert.ok(!('baseURL' in gem), 'Gemini: no baseURL');
const live = gptLiveModelOptions({ voice: 'marin' }, 'marin', {});
assert.ok(!('baseURL' in live), 'GPT-Live: no baseURL');
ok('OpenAI / Gemini / GPT-Live options: no xAI URL, even on a "none" profile');

console.log(`grok-reasoning-reconnect: all assertions passed (${groups} groups)`);
process.exit(0);
