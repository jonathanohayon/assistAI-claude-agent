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
//   4. If xAI REFUSES the URL at call start with an HTTP 4xx on the upgrade: the
//      REAL plugin emits an unrecoverable realtime_model_error, and that exact
//      event, through the REAL failover (src/provider-fallback.ts), swaps the call
//      to OpenAI before any audio. NOT covered (and not tested here): a server
//      that ACCEPTS the socket and closes it at once without an error: the plugin
//      then reconnects in a loop with no error event (see the PR body).
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { initializeLogger } from '@livekit/agents';
import * as xai from '@livekit/agents-plugin-xai';
import { WebSocketServer } from 'ws';

import { geminiModelOptions } from '../src/gemini-live.js';
import { gptLiveModelOptions } from '../src/gpt-live.js';
import { createProviderFailover } from '../src/provider-fallback.js';
import { isSessionClosingProviderError } from '../src/refusal-message.js';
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
// The connect limits (src/start-deadline.ts), on every Grok call: the first connection's own.
const conn = { connOptions: { maxRetry: 3, retryIntervalMs: 2_000, timeoutMs: 10_000 } };
assert.deepEqual(grokModelOptions(base, {}, 'eve'), { model: 'grok-voice-mock', voice: 'eve', apiKey: 'test-key', ...conn });
assert.deepEqual(grokModelOptions(base, { turnDetection: td }, 'rex'), { model: 'grok-voice-mock', voice: 'rex', apiKey: 'test-key', turnDetection: td, ...conn });
assert.ok(!('baseURL' in grokModelOptions(base, { turnDetection: td }, 'rex')), 'no effort → no baseURL key');
// Today's inline shape in agent.ts, for comparison: {...grokOptions, ...turnDetection?, voice}.
assert.equal(
  JSON.stringify(grokModelOptions(base, { turnDetection: td }, 'rex')),
  JSON.stringify({ ...base, ...{ turnDetection: td }, voice: 'rex', ...conn }),
  'same keys in the same order as before',
);
assert.deepEqual(grokModelOptions(base, { reasoningEffort: 'none' }, 'eve'), {
  ...base,
  baseURL: 'wss://api.x.ai/v1?reasoning.effort=none',
  voice: 'eve',
  ...conn,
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

// ── 4. xAI refuses the URL at call start → the failover answers on OpenAI ──
type RtError = { type: string; recoverable: boolean; error: unknown };

/** The REAL xAI session against a server that refuses; returns the first unrecoverable error event. */
async function refusedStart(): Promise<{ ev: RtError; sockets: number; model: unknown }> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient: (_info, cb) => cb(false, 400, 'Bad Request') });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  let sockets = 0;
  wss.on('connection', (ws) => {
    sockets++;
    ws.close(1008, 'unknown parameter');
  });
  const port = (wss.address() as AddressInfo).port;
  const opts = grokModelOptions(base, { reasoningEffort: 'none' }, 'eve', `ws://127.0.0.1:${port}/v1`);
  const model = new xai.realtime.RealtimeModel(opts as never);
  const sess = model.session() as unknown as { on(e: string, f: (ev: RtError) => void): void; close(): Promise<void> };
  const ev = await new Promise<RtError>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no unrecoverable error within 20 s')), 20_000);
    sess.on('error', (e) => {
      if (e.recoverable === false) {
        clearTimeout(t);
        resolve(e);
      }
    });
  });
  await sess.close();
  for (const c of wss.clients) c.terminate();
  await new Promise<void>((r) => wss.close(() => r()));
  return { ev, sockets, model };
}

/** The real failover, fed the AgentSession error event the SDK builds from `ev` (agent_activity onError). */
function failoverOn(ev: RtError, model: unknown): string[] {
  const steps: string[] = [];
  const f = createProviderFailover<unknown>({
    initialProvider: 'xai',
    initialModel: model,
    env: { OPENAI_API_KEY: 'test-key', XAI_API_KEY: 'test-key' },
    gateInstalled: true,
    hasAgentAudio: () => false,
    buildModel: (provider) => ({ provider }),
    swapModel: (_m, provider) => steps.push(`swap:${provider}`),
    makeRefusalMessage: () => ({ observe: () => {}, onRefusal: async () => (steps.push('message'), 'played'), playout: () => undefined }) as never,
    makeRefusalReporter: () => () => true,
    remoteLog: () => undefined,
    log: () => {},
  });
  const sessionEvent = { type: 'error', error: ev, source: model, createdAt: Date.now() };
  assert.equal(isSessionClosingProviderError(sessionEvent), true, 'the failover trigger matches this event');
  f.onSessionError(sessionEvent);
  return steps;
}

const refused400 = await refusedStart();
assert.equal(refused400.ev.type, 'realtime_model_error');
assert.equal(refused400.ev.recoverable, false, 'a 4xx on the upgrade is not retried');
assert.equal((refused400.ev.error as { statusCode?: number }).statusCode, 400);
assert.equal(refused400.sockets, 0, 'no socket ever opened');
assert.deepEqual(failoverOn(refused400.ev, refused400.model), ['swap:openai'], 'the call goes to OpenAI, no refusal message');
ok('xAI refuses the URL with HTTP 400: one unrecoverable error → the failover swaps the call to OpenAI');


console.log(`grok-reasoning-reconnect: all assertions passed (${groups} groups)`);
process.exit(0);
