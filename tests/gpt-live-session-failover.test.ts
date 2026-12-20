// GPT-Live failing at CONNECT / session start, before the agent's first audio:
// the existing failover (src/provider-fallback.ts) moves the call to OpenAI
// Realtime. Mock data only; loopback only (a local WebSocket server stands in
// for OpenAI). Every non-loopback socket and every fetch is blocked BEFORE any
// driver is imported, and any attempt fails the test.
//   1. The REAL GPTLiveModel session, the service answers session.start with a
//      fatal error (invalid_api_key) → the session emits ONE unrecoverable
//      realtime_model_error → wrapped as AgentActivity does (createErrorEvent,
//      agent_activity.js:1439-1444) → the failover swaps to the OpenAI Realtime
//      model, ONE realtime_provider_fallback {from: openai_live, to: openai},
//      no refusal message, the SDK's close is dropped (close gate).
//   2. Same with the socket refused at the handshake (HTTP 401): retried by the
//      plugin, then unrecoverable → the same failover.
//   2b. session.start never acknowledged / the handshake never answered: two attempts
//       (the explicit connect options), the same failover within the computed bound.
//   3. The same error AFTER agent audio → today's path: no swap, the refusal
//      message path runs (it skips itself once the agent spoke).
// Run with:  npx tsx tests/gpt-live-session-failover.test.ts
import assert from 'node:assert/strict';
import net from 'node:net';

const networkAttempts: string[] = [];
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(this: net.Socket, ...args: unknown[]) {
  // net.createConnection passes its normalized [options, cb] array as the first argument.
  const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
  const a = first as { host?: string; path?: string } | number | string;
  const host = typeof a === 'object' && a ? a.host : typeof args[1] === 'string' ? args[1] : undefined;
  const loopback = typeof a === 'object' && a && (a.path || host === '127.0.0.1' || host === 'localhost' || host === '::1');
  if (!loopback) {
    networkAttempts.push(`socket ${JSON.stringify(a)?.slice(0, 80)}`);
    throw new Error('network attempt in a unit test');
  }
  return (realConnect as (...x: unknown[]) => net.Socket).apply(this, args);
} as never;
globalThis.fetch = (async (input: unknown) => {
  networkAttempts.push(`fetch ${String(input).slice(0, 80)}`);
  throw new Error('network attempt in a unit test');
}) as typeof fetch;
process.on('exit', (code) => {
  if (networkAttempts.length && code === 0) {
    console.error('network attempts:', networkAttempts);
    process.exitCode = 1;
  }
});
for (const k of ['OPENAI_API_KEY', 'XAI_API_KEY', 'GOOGLE_API_KEY', 'REALTIME_PROVIDER', 'GPT_LIVE_MODEL']) delete process.env[k];
process.env['INTERNAL_SECRET'] = 'mock';

const { initializeLogger, llm } = await import('@livekit/agents');
const { GPTLiveModel } = await import('@livekit/agents/llm/openai_realtime/gpt_live_model');
const { RealtimeModel: OpenAIRealtimeModel } = await import('@livekit/agents/llm/openai_realtime/realtime_model');
const { WebSocketServer } = await import('ws');
const { GPT_LIVE_CONN_OPTIONS, gptLiveModelOptions, gptLiveWorstCaseStartMs } = await import('../src/gpt-live.js');
const { createProviderFailover, installCloseGate } = await import('../src/provider-fallback.js');
type RealtimeProvider = import('../src/realtime-provider.js').RealtimeProvider;

initializeLogger({ pretty: false, level: 'fatal' });

let groups = 0;
const ok = (m: string) => {
  groups++;
  console.log(`  ok - ${m}`);
};

type Mode = 'fatal_error' | 'reject_401' | 'silent' | 'blackhole';
async function mockService(mode: Mode) {
  let attempts = 0;
  if (mode === 'blackhole') {
    // Accepts the TCP connection and never answers the WebSocket upgrade: the handshake times out.
    const sockets: net.Socket[] = [];
    const srv = net.createServer((sock) => {
      attempts++;
      sockets.push(sock);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    return {
      baseURL: `http://127.0.0.1:${port}/v1`,
      attempts: () => attempts,
      close: async () => {
        for (const so of sockets) so.destroy();
        await new Promise<void>((r) => srv.close(() => r()));
      },
    };
  }
  const wss = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: (_info: unknown, cb: (ok: boolean, code?: number) => void) => {
      attempts++;
      return mode === 'reject_401' ? cb(false, 401) : cb(true);
    },
  });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  wss.on('connection', (ws: { on(e: 'message', f: (d: unknown) => void): void; send(x: string): void }) => {
    ws.on('message', (d: unknown) => {
      const ev = JSON.parse(String(d)) as { type?: string };
      if (ev.type === 'session.start' && mode === 'fatal_error') ws.send(JSON.stringify({ type: 'error', error: { code: 'invalid_api_key', message: 'mock refusal' } }));
    });
  });
  const port = (wss.address() as { port: number }).port;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    attempts: () => attempts,
    close: async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    },
  };
}

type Ev = { event: string; metadata: Record<string, unknown> };

/** agent.ts's wiring (:828-867) around a REAL GPT-Live session; the AgentSession is a stand-in. */
async function callOnGptLive(mode: Mode, opts: { agentSpoke: boolean; accountVoice?: string | null; scale?: number }) {
  const service = await mockService(mode);
  const options = gptLiveModelOptions({ voice: 'coral', instructions: 'Mock business rules.' }, 'brise', { OPENAI_API_KEY: 'mock-key' });
  // The REAL connect options of gptLiveModelOptions; their times divided by `scale` (same code path, no 5 s waits).
  const real = options.connOptions as { timeoutMs: number; maxRetry: number; retryIntervalMs: number } | undefined;
  const connOptions = real && opts.scale ? { ...real, timeoutMs: real.timeoutMs / opts.scale, retryIntervalMs: real.retryIntervalMs / opts.scale } : real;
  const model = new GPTLiveModel({ ...options, baseURL: service.baseURL, ...(connOptions ? { connOptions } : {}) });
  // The model the AgentActivity names as the error's source (the duplex adapter in production).
  const adapterStandIn = { label: 'duplex-adapter' };
  const events: Ev[] = [];
  const swaps: Array<{ provider: RealtimeProvider; model: unknown }> = [];
  const builtVoices: string[] = [];
  let refusals = 0;
  const sdkCloses: unknown[] = [];
  // The AgentSession stand-in: _onError closes the session in the SDK (AgentSession._onError).
  const session: { _onError: (e: unknown) => void } = { _onError: (e) => sdkCloses.push(e) };
  let failover: ReturnType<typeof createProviderFailover<unknown>> | undefined;
  const gate = installCloseGate(session, (e) => failover?.shouldDropError(e) ?? false);
  failover = createProviderFailover<unknown>({
    initialProvider: 'openai_live',
    initialModel: adapterStandIn,
    env: { OPENAI_API_KEY: 'mock-key' },
    gateInstalled: gate,
    hasAgentAudio: () => opts.agentSpoke,
    // agent.ts passes cfg.voice (the one fallback voice rule, fallbackVoiceFor).
    accountVoice: opts.accountVoice,
    buildModel: (_provider, voice) => {
      builtVoices.push(voice);
      return new OpenAIRealtimeModel({ apiKey: 'mock-key', model: 'mock-openai-model', voice });
    },
    swapModel: (m, provider) => swaps.push({ provider, model: m }),
    makeRefusalMessage: () => ({
      observe: () => {},
      onRefusal: async () => {
        refusals++;
        return opts.agentSpoke ? 'skipped_agent_spoke' : 'played';
      },
      playout: async () => {},
    }),
    makeRefusalReporter: () => () => false,
    remoteLog: (_s, event, _m, _l, metadata) => {
      events.push({ event, metadata });
    },
    log: () => {},
  });
  const sess = model.session() as unknown as {
    _updateSession(i?: string, c?: unknown, t?: unknown): Promise<void>;
    on(e: string, f: (ev: unknown) => void): void;
    close(): Promise<void>;
  };
  const errors: Array<{ recoverable?: boolean }> = [];
  const fatal = new Promise<void>((resolve) => {
    sess.on('error', (ev) => {
      const e = ev as { type?: string; recoverable?: boolean };
      errors.push(e);
      // AgentActivity.onError: emit the AgentSession Error (createErrorEvent), then _onError.
      failover!.onSessionError({ type: 'error', error: e, source: adapterStandIn, createdAt: Date.now() });
      session._onError(e);
      if (e.recoverable === false) resolve();
    });
  });
  const t0 = Date.now();
  await sess._updateSession('Mock voice instructions.', llm.ChatContext.empty(), llm.ToolContext.empty());
  await Promise.race([fatal, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('no unrecoverable error')), 15_000))]);
  const elapsedMs = Date.now() - t0;
  await sess.close().catch(() => {});
  await service.close();
  return { events, swaps, builtVoices, refusals, sdkCloses, errors, attempts: service.attempts(), elapsedMs, connOptions, failover: failover! };
}

// ── 1. fatal error after session.start, before any audio ─────────────────
// Gemini / Grok / GPT-Live names are not OpenAI voices → marin (the web serves voiceId on every engine).
for (const [accountVoice, expectedVoice] of [['coral', 'coral'], ['sage', 'sage'], [null, 'marin'], ['', 'marin'], ['Aoede', 'marin'], ['Kore', 'marin'], ['ara', 'marin'], ['eve', 'marin'], ['vesper', 'marin']] as const) {
  const r = await callOnGptLive('fatal_error', { agentSpoke: false, accountVoice });
  assert.deepEqual(r.builtVoices, [expectedVoice], `account voice ${JSON.stringify(accountVoice)} → ${expectedVoice} (the one fallback rule)`);
  assert.equal((r.swaps[0]!.model as unknown as { _options: { voice: string } })._options.voice, expectedVoice);
  assert.equal(r.errors.filter((e) => e.recoverable === false).length, 1, 'ONE unrecoverable error from the real GPT-Live session');
  assert.equal(r.swaps.length, 1, 'the call moves once');
  assert.equal(r.swaps[0]!.provider, 'openai');
  assert.ok(r.swaps[0]!.model instanceof OpenAIRealtimeModel, 'onto the OpenAI Realtime model');
  assert.equal(r.failover.provider(), 'openai');
  const fb = r.events.filter((e) => e.event === 'realtime_provider_fallback');
  assert.equal(fb.length, 1);
  assert.equal(fb[0]!.metadata['from'], 'openai_live');
  assert.equal(fb[0]!.metadata['to'], 'openai');
  assert.equal(r.refusals, 0, 'no refusal message');
  // AgentSession._onError ignores a recoverable error; the unrecoverable one would close the session.
  assert.equal(r.sdkCloses.filter((e) => (e as { recoverable?: boolean }).recoverable === false).length, 0, 'the SDK close is dropped: the session lives on');
}
ok('fatal error at session start → OpenAI Realtime with the account voice (unset → marin), ONE realtime_provider_fallback openai_live→openai');

// ── 2. handshake refused (401) → retried, then the same failover ─────────
{
  const r = await callOnGptLive('reject_401', { agentSpoke: false, accountVoice: 'ash' });
  assert.equal(r.attempts, 2, 'two attempts in all (maxRetry 1)');
  assert.deepEqual(r.builtVoices, ['ash']);
  assert.equal(r.errors.filter((e) => e.recoverable === false).length, 1);
  assert.equal(r.swaps.length, 1);
  assert.equal(r.swaps[0]!.provider, 'openai');
  assert.equal(r.events.filter((e) => e.event === 'realtime_provider_fallback').length, 1);
  assert.equal(r.refusals, 0);
  assert.equal(r.sdkCloses.filter((e) => (e as { recoverable?: boolean }).recoverable === false).length, 0);
  ok(`401 at the handshake → ${r.errors.length - 1} retries, then OpenAI Realtime (${r.elapsedMs} ms of silence)`);
}

// ── 2b. never acknowledged / handshake never answered → timeouts, then the failover within the bound ──
// The explicit options (src/gpt-live.ts): 5 s × 2 attempts; worst case 2 × (5 s handshake + 5 s start) + 100 ms.
assert.deepEqual({ ...GPT_LIVE_CONN_OPTIONS }, { timeoutMs: 5_000, maxRetry: 1, retryIntervalMs: 2_000 });
assert.equal(gptLiveWorstCaseStartMs(), 20_100, 'the computed worst case');
const SCALE = 25; // 5 s → 200 ms; the plugin's fixed 100 ms first-retry wait is not scaled (bound counts it as is)
for (const mode of ['silent', 'blackhole'] as const) {
  const r = await callOnGptLive(mode, { agentSpoke: false, accountVoice: 'coral', scale: SCALE });
  assert.ok(r.connOptions, 'gptLiveModelOptions sets connOptions');
  const bound = gptLiveWorstCaseStartMs(r.connOptions!);
  assert.equal(bound, 2 * 2 * 200 + 100);
  assert.equal(r.attempts, 2, `${mode}: two attempts`);
  assert.equal(r.errors.filter((e) => e.recoverable === false).length, 1);
  assert.ok(r.elapsedMs <= bound + 300, `${mode}: ${r.elapsedMs} ms ≤ bound ${bound} ms (+300 ms slack)`);
  assert.equal(r.swaps.length, 1);
  assert.equal(r.swaps[0]!.provider, 'openai');
  assert.deepEqual(r.builtVoices, ['coral']);
  assert.equal(r.events.filter((e) => e.event === 'realtime_provider_fallback').length, 1);
  assert.equal(r.refusals, 0);
  ok(`${mode === 'silent' ? 'session.start never acknowledged' : 'handshake never answered'} → 2 attempts, OpenAI within the bound (${r.elapsedMs} ms ≤ ${bound} ms at 1/${SCALE} scale)`);
}

// ── 3. after agent audio → today's path ──────────────────────────────────
{
  const r = await callOnGptLive('fatal_error', { agentSpoke: true });
  assert.equal(r.swaps.length, 0, 'no swap once the agent spoke');
  assert.equal(r.events.filter((e) => e.event === 'realtime_provider_fallback').length, 0);
  assert.equal(r.refusals, 1, "the refusal message path runs (it skips itself: the agent spoke)");
  assert.equal(r.sdkCloses.filter((e) => (e as { recoverable?: boolean }).recoverable === false).length, 1, 'the SDK closes the session, as today');
  ok('error after audio → no failover, the refusal path, the SDK closes (unchanged)');
}

assert.deepEqual(networkAttempts, [], 'no network attempt beyond loopback');
ok('no network attempt beyond loopback');
assert.equal(groups, 6);
console.log(`gpt-live-session-failover: ${groups} groups passed`);
