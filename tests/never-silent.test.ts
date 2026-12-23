// The caller is never left on a silent open line, nor cut off without a word.
// Fakes and loopback only: no provider, no phone call, mock data.
//   1. The REAL AgentSession with a fake realtime engine, wired as agent.ts
//      wires it: engine lost mid-call; engine lost behind the pre-rendered greeting.
//   2. Fatal errors the plugin calls recoverable (Gemini key / quota).
//   3. The start clock, on a fake clock, then the REAL OpenAI and xAI plugins
//      against a loopback server that never answers; a mid-call cut recovers.
//   4. The web app down at call start.
//   5. agent.ts wiring (source guard: agent.ts cannot run in a unit test).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import { mock, test } from 'node:test';

import { APIStatusError, initializeLogger, llm, voice } from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import * as xai from '@livekit/agents-plugin-xai';
import { AudioFrame } from '@livekit/rtc-node';
import { WebSocketServer } from 'ws';

import { createAgentAudio, openingAfterFailover } from '../src/agent-audio.js';
import { handleConfigRefusal } from '../src/config-refusal-play.js';
import { grokModelOptions } from '../src/grok-connection.js';
import { pcmToFrameStream } from '../src/greeting-player.js';
import { runPrerenderedOpenerStep } from '../src/opener-gate.js';
import { createProviderFailover, installCloseGate, type ProviderFailover } from '../src/provider-fallback.js';
import { createProviderRefusalReporter } from '../src/provider-refusal.js';
import { createFatalGate, geminiErrorCode } from '../src/realtime-errors.js';
import type { RealtimeProvider } from '../src/realtime-provider.js';
import { createRefusalMessage } from '../src/refusal-message.js';
import {
  CALL_START_MS,
  ENGINE_START_MS,
  RECONNECT_ATTEMPT_MS,
  START_ATTEMPT_MS,
  createStartDeadline,
  engineConnOptions,
  reconnectWorstCaseMs,
} from '../src/start-deadline.js';

initializeLogger({ pretty: false, level: 'silent' });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const BOTH = { OPENAI_API_KEY: 'test-openai', XAI_API_KEY: 'test-xai' };

/** The ending path as agent.ts wires it: failover + recorded message + one idempotent close. */
function ending(opts: {
  provider: RealtimeProvider;
  model?: unknown;
  env?: Record<string, string>;
  audio?: ReturnType<typeof createAgentAudio>;
  swap?: (provider: RealtimeProvider, model: unknown) => void;
  play?: () => Promise<void>;
  gateInstalled?: boolean;
  nothingToSay?: () => boolean;
  transferInFlight?: () => Promise<boolean> | null;
}) {
  const steps: string[] = [];
  const events: string[] = [];
  const audio = opts.audio ?? createAgentAudio();
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    steps.push('close');
  };
  const remoteLog = (_s: string, event: string) => void events.push(event);
  const failover: ProviderFailover = createProviderFailover<unknown>({
    initialProvider: opts.provider,
    initialModel: opts.model,
    env: opts.env ?? BOTH,
    gateInstalled: opts.gateInstalled ?? true,
    hasAgentAudio: audio.engineSpoke,
    buildModel: (provider) => ({ provider }),
    swapModel: (m, provider) => {
      steps.push(`swap:${provider}`);
      opts.swap?.(provider, m);
    },
    makeRefusalMessage: (provider) =>
      createRefusalMessage({
        provider,
        primaryLanguage: 'fr',
        hasAgentAudio: audio.heard,
        ...(opts.nothingToSay ? { nothingToSay: opts.nothingToSay } : {}),
        ...(opts.transferInFlight ? { transferInFlight: opts.transferInFlight } : {}),
        load: (file) => {
          if (file.startsWith('midcall')) throw new Error('ENOENT'); // not recorded yet
          steps.push(`play:${file}`);
          return { pcm: Buffer.alloc(480), durationSec: 0.01 };
        },
        play: opts.play ?? (async () => {}),
        hangup: close,
        remoteLog,
        log: () => {},
      }),
    makeRefusalReporter: (provider) => createProviderRefusalReporter({ provider, remoteLog, log: () => {} }),
    remoteLog,
    log: () => {},
  });
  return { steps, events, audio, failover };
}

// ── 1. The real AgentSession ──────────────────────────────────────────────
class FakeRt extends llm.RealtimeModel {
  sessions: FakeRtSession[] = [];
  constructor() {
    super({
      messageTruncation: true,
      turnDetection: true,
      userTranscription: true,
      autoToolReplyGeneration: false,
      audioOutput: true,
      manualFunctionCalls: true,
    } as never);
  }
  get model() {
    return 'fake';
  }
  session() {
    const s = new FakeRtSession(this);
    this.sessions.push(s);
    return s as never;
  }
  async close() {}
}
class FakeRtSession extends llm.RealtimeSession {
  replies: Array<string | undefined> = [];
  get chatCtx() {
    return llm.ChatContext.empty();
  }
  get tools() {
    return llm.ToolContext.empty();
  }
  async updateInstructions() {}
  async updateChatCtx() {}
  async updateTools() {}
  updateOptions() {}
  pushAudio() {}
  generateReply(instructions?: string): Promise<never> {
    this.replies.push(instructions);
    return new Promise<never>(() => {});
  }
  async commitAudio() {}
  async clearAudio() {}
  async interrupt() {}
  async truncate() {}
  fail() {
    this.emit('error', { type: 'realtime_model_error', timestamp: Date.now(), label: 'fake', error: new Error('connection lost'), recoverable: false });
  }
}
/** Plays in real time, counts what the caller heard. */
class FakeSpeaker extends voice.AudioOutput {
  heardMs = 0;
  interrupted = 0;
  private pushedMs = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private t0 = 0;
  constructor() {
    super(24_000);
  }
  override async captureFrame(frame: AudioFrame) {
    await super.captureFrame(frame);
    if (!this.pushedMs) {
      this.t0 = Date.now();
      this.onPlaybackStarted(this.t0);
    }
    this.pushedMs += (frame.samplesPerChannel / frame.sampleRate) * 1000;
  }
  private finish(interrupted: boolean) {
    if (!this.pushedMs) return;
    clearTimeout(this.timer);
    const ms = interrupted ? Math.min(this.pushedMs, Date.now() - this.t0) : this.pushedMs;
    this.heardMs += ms;
    if (interrupted) this.interrupted++;
    this.pushedMs = 0;
    this.onPlaybackFinished({ playbackPosition: ms / 1000, interrupted });
  }
  override flush() {
    super.flush();
    if (this.pushedMs) this.timer = setTimeout(() => this.finish(false), Math.max(0, this.t0 + this.pushedMs - Date.now()));
  }
  override clearBuffer() {
    this.finish(true);
  }
}

const OPENER_MS = 600;
const OPENER = { pcm: Buffer.alloc(24 * 2 * OPENER_MS), sampleRate: 24_000, text: 'Mock greeting.' };

async function realCall(opts: { prerendered: boolean }) {
  const first = new FakeRt();
  const second = new FakeRt();
  const speaker = new FakeSpeaker();
  const audio = createAgentAudio();
  const openings: string[] = [];
  const closes: string[] = [];
  const session = new voice.AgentSession({ llm: first as never });
  session.output.audio = speaker as never;
  let e: ReturnType<typeof ending>;
  class MockAgent extends voice.Agent {
    override async onEnter() {
      if (e.failover.fallbackStarted()) {
        openings.push(openingAfterFailover(audio.sinceOpenerMs()));
        return;
      }
      if (!opts.prerendered) return;
      await runPrerenderedOpenerStep({
        provider: () => 'openai',
        clientAgentVoice: false,
        openerPromise: Promise.resolve(OPENER),
        superseded: () => false,
        session: session as never,
        toAudio: pcmToFrameStream,
        onOpener: (step) => (step === 'started' ? audio.openerStarted() : audio.openerEnded()),
        onPlayError: () => {},
      });
    }
  }
  const gateInstalled = installCloseGate(session, (x) => e.failover.shouldDropError(x));
  assert.equal(gateInstalled, true);
  e = ending({
    provider: 'openai',
    model: first,
    audio,
    gateInstalled,
    swap: () => {
      if (!audio.openerPlaying()) session.interrupt({ force: true });
      session.updateAgent(new MockAgent({ instructions: 'mock', llm: second as never }));
    },
  });
  session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
    if (ev.newState === 'speaking') audio.speaking();
  });
  session.on(voice.AgentSessionEventTypes.Error, (ev) => e.failover.onSessionError(ev));
  session.on(voice.AgentSessionEventTypes.Close, (ev) => {
    closes.push(String(ev.reason));
    if (String(ev.reason) === 'error') void e.failover.lineLost();
  });
  await session.start({ agent: new MockAgent({ instructions: 'mock' }), record: false });
  return { first, second, speaker, audio, openings, closes, session, e };
}

test('real AgentSession: the engine lost after it spoke → one recording, one close', async () => {
  const c = await realCall({ prerendered: false });
  // The engine's own speech, as far as the session tells: a 'speaking' state.
  await c.session.say('x', { audio: pcmToFrameStream(Buffer.alloc(4800), 24_000) }).waitForPlayout();
  assert.equal(c.audio.engineSpoke(), true, 'presence: the session reported speech');
  for (let i = 0; i < 3; i++) c.first.sessions[0]!.fail(); // several errors arrive together
  await sleep(300);
  assert.deepEqual(c.closes, ['error'], 'the SDK closes its session (never the room)');
  assert.deepEqual(c.e.steps, ['play:neutral.fr.wav', 'close'], 'the recording (neutral until midcall exists), then the line closes, once');
});

test('real AgentSession: the engine lost behind the pre-rendered greeting → the other engine, the greeting whole and once', async () => {
  const c = await realCall({ prerendered: true });
  await sleep(150);
  assert.equal(c.audio.openerPlaying(), true, 'presence: the greeting is playing');
  assert.equal(c.audio.heard(), true);
  assert.equal(c.audio.engineSpoke(), false, "our greeting is not the engine's voice");
  c.first.sessions[0]!.fail();
  await sleep(OPENER_MS + 400);
  assert.deepEqual(c.e.steps, ['swap:xai'], 'no recording, no close');
  assert.deepEqual(c.closes, [], 'the session lives on');
  assert.equal(c.speaker.interrupted, 0, 'the greeting was not cut');
  assert.equal(Math.round(c.speaker.heardMs), OPENER_MS);
  assert.equal(c.second.sessions.length, 1, 'the other engine is connected');
  assert.deepEqual(c.openings, ['listen'], 'and listens: no second greeting');
  await c.session.close();
});

test('the fallback agent greets, listens or asks again, by what the caller heard', () => {
  let t = 0;
  const a = createAgentAudio(() => t);
  assert.equal(openingAfterFailover(a.sinceOpenerMs()), 'greet');
  a.openerStarted();
  a.openerEnded(); // failed before a sound
  assert.equal(openingAfterFailover(a.sinceOpenerMs()), 'greet');
  a.openerStarted();
  a.speaking();
  a.openerEnded();
  t = 1_000;
  assert.equal(openingAfterFailover(a.sinceOpenerMs()), 'listen');
  t = 5_000;
  assert.equal(openingAfterFailover(a.sinceOpenerMs()), 'resume');
  assert.equal(a.engineSpoke(), false);
  a.speaking();
  assert.equal(a.engineSpoke(), true);
});

test('the caller hangs up during the recording: one close, no throw', async () => {
  const e = ending({
    provider: 'openai',
    play: async () => {
      throw new Error('room disconnected');
    },
  });
  e.audio.speaking();
  await e.failover.lineLost();
  await e.failover.lineLost();
  assert.deepEqual(e.steps, ['play:neutral.fr.wav', 'close']);
});

test('goodbye already said, or caller gone: no recording, the line closes; caller transferred: untouched', async () => {
  const bye = ending({ provider: 'openai', nothingToSay: () => true });
  bye.audio.speaking();
  await bye.failover.lineLost();
  assert.deepEqual(bye.steps, ['close']);
  const moved = ending({ provider: 'openai', transferInFlight: () => Promise.resolve(true) });
  moved.audio.speaking();
  await moved.failover.lineLost();
  assert.deepEqual(moved.steps, []);
  const failed = ending({ provider: 'openai', transferInFlight: () => Promise.resolve(false) });
  failed.audio.speaking();
  await failed.failover.lineLost();
  assert.deepEqual(failed.steps, ['play:neutral.fr.wav', 'close']);
});

// ── 2. Fatal errors flagged recoverable ───────────────────────────────────
const geminiQuota = () =>
  new APIStatusError({ message: 'You exceeded your current quota', options: { statusCode: 1011, retryable: false, body: { reason: 'quota', code: 1011 } } });

/** agent.ts's gate, then the SDK's own path for the same event. */
function geminiFails(e: ReturnType<typeof ending>, gate: ReturnType<typeof createFatalGate>, source: unknown) {
  const inner = { type: 'realtime_model_error', label: 'gemini', error: geminiQuota(), recoverable: true };
  const code = geminiErrorCode(inner.error);
  if (code && gate(code)) e.failover.onFatalError('gemini', inner.error);
  e.failover.onSessionError({ type: 'error', error: inner, source });
}

test('Gemini out of quota (error flagged recoverable): the other engine starts at once', async () => {
  const model = {};
  const e = ending({ provider: 'gemini', model });
  const gate = createFatalGate();
  geminiFails(e, gate, model);
  geminiFails(e, gate, model);
  await sleep(10);
  assert.deepEqual(e.steps, ['swap:openai']);
  assert.equal(e.failover.provider(), 'openai');
  assert.equal(e.events.filter((x) => x === 'realtime_provider_refused').length, 1, 'the refusal is still reported, once');
  e.failover.onFatalError('gemini', geminiQuota());
  await sleep(10);
  assert.deepEqual(e.steps, ['swap:openai'], 'a late fatal error of the replaced engine does nothing');
});

test('fatal error with no other engine, on each engine: the recorded sentence, then one close', async () => {
  for (const [provider, env] of [
    ['gemini', { GOOGLE_API_KEY: 'k' }],
    ['openai', { OPENAI_API_KEY: 'k' }],
    ['xai', { XAI_API_KEY: 'k' }],
  ] as const) {
    const e = ending({ provider, env });
    e.failover.onFatalError(provider, { message: 'mock', body: { code: 'model_not_found' } });
    e.failover.onFatalError(provider, { message: 'mock', body: { code: 'model_not_found' } });
    await sleep(10);
    assert.deepEqual(e.steps, ['play:neutral.fr.wav', 'close'], provider);
  }
});

// ── 3. The start clock ────────────────────────────────────────────────────
test('the numbers: engine 4.5 s, call 10.5 s, reconnection at most 12.2 s', () => {
  assert.ok(ENGINE_START_MS < START_ATTEMPT_MS, 'the clock, not the attempt, moves the call to the other engine');
  assert.ok(CALL_START_MS < 12_000);
  assert.equal(reconnectWorstCaseMs(), 12_200);
});

test('one attempt: 8 s at the start, 6 s after a cut; the attempts share a budget; each model has its own', () => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const c = engineConnOptions();
    assert.deepEqual(Object.keys(c).sort(), ['maxRetry', 'retryIntervalMs', 'timeoutMs']);
    const next = (after: number) => (mock.timers.setTime(Date.now() + after), c.timeoutMs);
    // Start: hangs, then what is left.
    assert.deepEqual([next(0), next(8_100), next(4_000)], [START_ATTEMPT_MS, 2_000, 100]);
    c.opened();
    // A cut, minutes later: hangs, then what is left.
    assert.deepEqual([next(300_000), next(6_100), next(3_900)], [RECONNECT_ATTEMPT_MS, 1_900, 100]);
    c.opened();
    // A cut whose first attempts are refused at once: the next one still has its time.
    assert.deepEqual([next(5_000), next(100), next(2_000), next(2_000)], [RECONNECT_ATTEMPT_MS, RECONNECT_ATTEMPT_MS, 5_900, 3_900]);
    assert.equal(engineConnOptions().timeoutMs, START_ATTEMPT_MS);
  } finally {
    mock.timers.reset();
  }
});

test('start clock: moves at 4.5 s when it can, else ends at 10.5 s; a connected or speaking engine is left alone', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const make = (canMove: boolean, spoke = false) => {
      const d = createStartDeadline({ canMove: () => canMove, engineSpoke: () => spoke, log: () => {} });
      const watch = (engine: string, sess = new EventEmitter()) => {
        const errors: Array<{ recoverable: boolean }> = [];
        sess.on('error', (x) => errors.push(x));
        d.watch(sess, engine);
        return { sess, errors };
      };
      return watch;
    };
    let w = make(true)('openai');
    mock.timers.tick(ENGINE_START_MS - 1);
    assert.equal(w.errors.length, 0);
    mock.timers.tick(1);
    assert.equal(w.errors.length, 1);
    assert.equal(w.errors[0]!.recoverable, false);
    mock.timers.tick(60_000);
    assert.equal(w.errors.length, 1, 'once');

    w = make(false)('xai');
    mock.timers.tick(CALL_START_MS - 1);
    assert.equal(w.errors.length, 0, 'nobody else can answer: keep trying');
    mock.timers.tick(1);
    assert.equal(w.errors.length, 1);

    w = make(true)('openai_live');
    w.sess.emit('openai_server_event_received', { type: 'session.started' });
    mock.timers.tick(60_000);
    assert.equal(w.errors.length, 0, 'connected');
    w = make(true)('openai');
    w.sess.emit('openai_server_event_received', { type: 'error' });
    mock.timers.tick(60_000);
    assert.equal(w.errors.length, 1, 'an error is not a connection');
    w = make(true, true)('openai');
    mock.timers.tick(60_000);
    assert.equal(w.errors.length, 0, 'speaking');

    // Gemini: the plugin's own field.
    w = make(true)('gemini', Object.assign(new EventEmitter(), { activeSession: undefined }));
    mock.timers.tick(ENGINE_START_MS);
    assert.equal(w.errors.length, 1);
    w = make(true)('gemini', Object.assign(new EventEmitter(), { activeSession: {} }));
    mock.timers.tick(60_000);
    assert.equal(w.errors.length, 0);
    w = make(true)('gemini'); // the field is gone: never cut a healthy call
    mock.timers.tick(60_000);
    assert.equal(w.errors.length, 0);

    // Two engines: the second shares the call's clock.
    let can = true;
    const d = createStartDeadline({ canMove: () => can, engineSpoke: () => false, log: () => {} });
    const t0 = Date.now();
    const at: number[] = [];
    const a = new EventEmitter().on('error', () => at.push(Date.now() - t0));
    const b = new EventEmitter().on('error', () => at.push(Date.now() - t0));
    d.watch(a, 'openai');
    mock.timers.tick(ENGINE_START_MS);
    can = false;
    d.watch(b, 'xai');
    for (let i = 0; i < 600; i++) mock.timers.tick(100); // the mock Date jumps with the tick
    assert.deepEqual(at, [ENGINE_START_MS, CALL_START_MS]);
  } finally {
    mock.timers.reset();
  }
});

/** Accepts TCP and never answers the upgrade. */
async function blackhole() {
  const sockets = new Set<net.Socket>();
  const srv = net.createServer((s) => void sockets.add(s.on('error', () => {})));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return {
    url: `ws://127.0.0.1:${(srv.address() as net.AddressInfo).port}/v1`,
    close: () => {
      for (const s of sockets) s.destroy();
      srv.close();
    },
  };
}
function realModel(plugin: 'openai' | 'xai', url: string) {
  // xAI: the production options builder; OpenAI: the same limits (tests/failover-openai-model.test.ts pins them).
  if (plugin === 'xai') {
    return new xai.realtime.RealtimeModel({ ...grokModelOptions({ model: 'm', voice: 'eve', apiKey: 'test-key' } as never, {}, 'eve'), baseURL: url } as never);
  }
  return new openai.realtime.RealtimeModel({ apiKey: 'test-key', model: 'm', baseURL: url, connOptions: engineConnOptions() });
}

/** Answers every upgrade after `ms` (counts them), then behaves. */
async function slowService(ms: number) {
  const http = createServer();
  const wss = new WebSocketServer({ noServer: true });
  let attempts = 0;
  http.on('upgrade', (req, socket, head) => {
    attempts++;
    socket.on('error', () => {});
    setTimeout(() => {
      if (!socket.destroyed) wss.handleUpgrade(req, socket, head, (ws) => void setTimeout(() => ws.send(JSON.stringify({ type: 'session.created', event_id: 'e', session: {} })), 50));
    }, ms);
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  return {
    url: `ws://127.0.0.1:${(http.address() as net.AddressInfo).port}/v1`,
    attempts: () => attempts,
    close: () => {
      for (const c of wss.clients) c.terminate();
      http.closeAllConnections();
      http.close();
    },
  };
}

test('an engine that always needs 3 s to connect answers, at its first attempt, with or without another engine', async () => {
  await Promise.all(
    (['openai', 'xai'] as const).flatMap((plugin) =>
      [true, false].map(async (canMove) => {
        const service = await slowService(3_000);
        const d = createStartDeadline({ canMove: () => canMove, engineSpoke: () => false, log: () => {} });
        const errors: unknown[] = [];
        let connectedAt = 0;
        const t0 = Date.now();
        const sess = realModel(plugin, service.url).session();
        sess.on('error', (x: unknown) => void errors.push(x));
        sess.on('openai_server_event_received', () => void (connectedAt ||= Date.now() - t0));
        d.watch(sess, plugin);
        await sleep(5_000);
        d.stop();
        await sess.close();
        service.close();
        assert.ok(connectedAt >= 2_900 && connectedAt < 4_000, `${plugin} canMove=${canMove}: ${connectedAt} ms`);
        assert.equal(service.attempts(), 1);
        assert.equal(errors.length, 0);
      }),
    ),
  );
});

/** Connects at once, says hello, is cut; every later upgrade goes to `later`. */
async function cutThen(plugin: 'openai' | 'xai', later: (accept: () => void) => void) {
  const http = createServer();
  const wss = new WebSocketServer({ noServer: true });
  let n = 0;
  http.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const accept = () => {
      if (!socket.destroyed) wss.handleUpgrade(req, socket, head, (ws) => void setTimeout(() => ws.send(JSON.stringify({ type: 'session.created', event_id: 'e', session: {} })), 50));
    };
    if (++n === 1) accept();
    else later(accept);
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  const d = createStartDeadline({ canMove: () => false, engineSpoke: () => true, log: () => {}, connectLog: () => {} });
  const sess = realModel(plugin, `ws://127.0.0.1:${(http.address() as net.AddressInfo).port}/v1`).session();
  const out = { attempts: () => n, reconnectedMs: 0, gaveUpMs: 0, close: async () => {} };
  let cutAt = 0;
  sess.on('session_reconnected', () => void (out.reconnectedMs ||= Date.now() - cutAt));
  sess.on('error', (x: { recoverable: boolean }) => void (x.recoverable || (out.gaveUpMs ||= Date.now() - cutAt)));
  d.watch(sess, plugin);
  await new Promise<void>((r) => sess.on('openai_server_event_received', () => r()));
  await sleep(100);
  cutAt = Date.now();
  for (const c of wss.clients) c.terminate();
  out.close = async () => {
    d.stop();
    await sess.close();
    for (const c of wss.clients) c.terminate();
    http.closeAllConnections();
    http.close();
  };
  return out;
}

test('real plugins: a cut mid-call, each new connection takes 3 s (or 5 s): the call goes on', async () => {
  await Promise.all(
    (['openai', 'xai'] as const).flatMap((plugin) =>
      [3_000, 5_000].map(async (ms) => {
        const c = await cutThen(plugin, (accept) => void setTimeout(accept, ms));
        await sleep(ms + 1_500);
        await c.close();
        assert.ok(c.reconnectedMs >= ms && c.reconnectedMs < ms + 1_000, `${plugin} ${ms}: ${c.reconnectedMs} ms`);
        assert.equal(c.attempts(), 2);
        assert.equal(c.gaveUpMs, 0);
      }),
    ),
  );
});

test('real plugins: a cut mid-call and a service that never answers again: given up in time', async () => {
  await Promise.all(
    (['openai', 'xai'] as const).map(async (plugin) => {
      const c = await cutThen(plugin, () => {});
      await sleep(13_200);
      await c.close();
      assert.ok(c.gaveUpMs >= 11_900 && c.gaveUpMs < 12_900, `${plugin}: ${c.gaveUpMs} ms`);
    }),
  );
});

test('real OpenAI and xAI plugins, a service that never answers: the other engine at 4.5 s', async () => {
  await Promise.all(
    (['openai', 'xai'] as const).map(async (plugin) => {
      const hole = await blackhole();
      const e = ending({ provider: plugin });
      const t0 = Date.now();
      let movedAt = 0;
      const d = createStartDeadline({ canMove: e.failover.eligible, engineSpoke: () => false, log: () => {} });
      const sess = realModel(plugin, hole.url).session();
      d.watch(sess, plugin);
      sess.on('error', (x: unknown) => {
        e.failover.onSessionError({ type: 'error', error: x });
        if (e.steps.length && !movedAt) movedAt = Date.now() - t0;
      });
      await sleep(5_000);
      await sess.close();
      hole.close();
      assert.deepEqual(e.steps, [`swap:${plugin === 'openai' ? 'xai' : 'openai'}`]);
      assert.ok(movedAt >= 4_400 && movedAt < 4_900, `${plugin}: ${movedAt} ms`);
    }),
  );
});

test('real OpenAI plugin: a 3 s network cut mid-call still recovers', async () => {
  const listen = async (port: number) => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    return wss;
  };
  let wss = await listen(0);
  const port = (wss.address() as net.AddressInfo).port;
  const opened = new Promise<void>((r) => wss.once('connection', () => r()));
  const sess = realModel('openai', `ws://127.0.0.1:${port}/v1`).session();
  const unrecoverable: unknown[] = [];
  let reconnected = 0;
  sess.on('error', (x: { recoverable: boolean }) => void (x.recoverable || unrecoverable.push(x)));
  sess.on('session_reconnected', () => void reconnected++);
  await opened;
  await sleep(100);
  for (const c of wss.clients) c.terminate();
  await new Promise<void>((r) => wss.close(() => r()));
  await sleep(3_000);
  wss = await listen(port);
  await sleep(2_500);
  assert.equal(unrecoverable.length, 0);
  assert.equal(reconnected, 1);
  await sess.close();
  for (const c of wss.clients) c.terminate();
  await new Promise<void>((r) => wss.close(() => r()));
});

// ── 4. The web app down ───────────────────────────────────────────────────
test('web app down: the fallback config in 5 s, whatever the log does', async () => {
  const realFetch = globalThis.fetch;
  const env = { ...process.env };
  // The request's own timer does not keep the process alive.
  const alive = setInterval(() => {}, 1_000);
  process.env['APP_URL'] = 'http://127.0.0.1:9';
  process.env['INTERNAL_SECRET'] = 'mock';
  // Never answers: only the request's own timeout ends it.
  const seen: string[] = [];
  globalThis.fetch = ((url: unknown, init?: { signal?: AbortSignal }) => {
    seen.push(String(url));
    return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('timeout'))));
  }) as never;
  try {
    const { fetchConfig, isFallbackConfig } = await import('../src/config-fetcher.js');
    const t0 = Date.now();
    const cfg = await fetchConfig({ kind: 'sip', calledNumber: '+15550000001', channel: 'pstn' });
    const took = Date.now() - t0;
    assert.equal(isFallbackConfig(cfg), true);
    assert.ok(took >= 4_900 && took < 5_500, `${took} ms (was 10 s)`);
    assert.equal(seen.filter((u) => u.includes('/api/events')).length, 1, 'the log is still sent');
  } finally {
    clearInterval(alive);
    globalThis.fetch = realFetch;
    process.env = env;
  }
});

test('a refused call hangs up without waiting for a slow log', async () => {
  let release: () => void = () => {};
  let hung = false;
  const p = handleConfigRefusal({
    reason: 'config_unavailable',
    language: 'fr',
    outbound: true,
    message: 'mock',
    metadata: {},
    play: async () => {},
    hangup: async () => {
      hung = true;
    },
    remoteLog: () => new Promise<void>((r) => (release = r)),
    log: () => {},
  });
  await sleep(10);
  assert.equal(hung, true);
  release();
  await p;
});

test('connected and never spoke: the other engine once, else the recorded sentence, then the line closes', async () => {
  const lost = new Error('connected and never spoke');
  const two = ending({ provider: 'openai' });
  two.failover.onFatalError(two.failover.provider(), lost);
  await sleep(20);
  assert.deepEqual(two.steps, ['swap:xai']);
  two.failover.onFatalError(two.failover.provider(), lost); // the second one never speaks either
  await sleep(50);
  assert.deepEqual(two.steps, ['swap:xai', 'play:neutral.fr.wav', 'close']);
  const one = ending({ provider: 'openai', env: { OPENAI_API_KEY: 'test-openai' } });
  one.failover.onFatalError(one.failover.provider(), lost);
  await sleep(50);
  assert.deepEqual(one.steps, ['play:neutral.fr.wav', 'close']);
});

// ── 5. Wiring ─────────────────────────────────────────────────────────────
test('agent.ts wires them', () => {
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  for (const engine of ['openai', 'xai', 'openai_live', 'gemini']) assert.ok(src.includes(`startDeadline.watch(sess, '${engine}');`), engine);
  assert.equal(src.match(/const fatalGate = createFatalGate\(\);/g)?.length, 3, 'one gate per session: the second engine has its own');
  assert.match(src, /if \(failover\) failover\.onFatalError\(provider, error\);/);
  assert.match(src, /reason === 'error' && !closing\) void activeFailover\.lineLost\(\);/);
  assert.match(src, /hasAgentAudio: agentAudio\.engineSpoke,\n\s+\/\/ The fallback voice/, "the failover asks about the engine's voice");
  assert.match(src, /hasAgentAudio: agentAudio\.heard,/, 'the message about what the caller heard');
  assert.match(src, /if \(closing \|\| closingSentence\.active\(\)\) return;[\s\S]{0,250}if \(endCall !== 'none' \|\| transferPending\(\)\) return;/);
  assert.match(src, /session\.interrupt\(\{ force: true \}\);[\s\S]{0,80}return playPcmInRoom\(ctx\.room, pcm\);/, 'nothing covers the recording');
  assert.match(src, /hangUpAfterSentence\('max_duration', 'max_duration'\);/);
  assert.match(src, /hangUpAfterSentence\('silence', `silence_/);
  assert.match(src, /if \(kind === 'silence' && !agentAudio\.heard\(\)\) \{\s+resetActivity\(\);\s+activeFailover\.onFatalError\(activeFailover\.provider\(\),/);
  assert.equal(src.match(/closingSentence\.callerSpoke\(\);/g)?.length, 2);
});
