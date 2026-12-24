// A slow engine at the start of a call: a second, bare connection is opened
// beside it (src/standby.ts), and the engine that is not serving keeps its own
// until the serving one is heard. Loopback only, mock data.
//   1. The REAL AgentSession and the REAL OpenAI and Grok plugins against local
//      WebSocket servers, wired as agent.ts wires them. Each call checks at its
//      end that no connection is left open, and that a waiting one was sent nothing.
//   2. The decision itself on fake sockets: same tick, both orders.
//   3. agent.ts wiring (source guard: agent.ts cannot run in a unit test).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type net from 'node:net';
import { after, describe, mock, test } from 'node:test';

import { initializeLogger, llm, voice } from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import * as xai from '@livekit/agents-plugin-xai';
import type { AudioFrame } from '@livekit/rtc-node';
import { WebSocketServer } from 'ws';

import { createAgentAudio } from '../src/agent-audio.js';
import { installConnectGuard } from '../src/connect-guard.js';
import { grokModelOptions } from '../src/grok-connection.js';
import { openaiSessionOptions } from '../src/openai-session-options.js';
import { createProviderFailover, installCloseGate, type ProviderFailover } from '../src/provider-fallback.js';
import { createFatalGate } from '../src/realtime-errors.js';
import type { RealtimeProvider } from '../src/realtime-provider.js';
import { createRefusalMessage } from '../src/refusal-message.js';
import { withSessionHook } from '../src/session-hook.js';
import { CALL_START_MS, ENGINE_START_MS, RECONNECT_BUDGET_MS, START_ATTEMPT_MS, createStartDeadline, engineConnOptions } from '../src/start-deadline.js';
import { createStandby, withStandby, type BareSocket } from '../src/standby.js';
import { resolveVoiceProfile } from '../src/voice-profile.js';

initializeLogger({ pretty: false, level: 'silent' });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
type Name = 'openai' | 'xai';

interface Engine {
  /** Milliseconds before the connection is answered, per attempt (the last one repeats). */
  delay?: number | 'hang' | Array<number | 'hang'>;
  /** HTTP status instead of a connection; per attempt (the last one repeats, 0 accepts). */
  refuse?: number | number[];
  /**
   * Once connected: speaks (default); refuses the session; has no credit at the
   * first answer; closes each connection; never sends a thing.
   */
  then?: 'speaks' | 'refuses_session' | 'no_credit' | 'cuts' | 'nothing';
  /** Milliseconds before each answer; 'never': connected and mute. */
  answerAfter?: number | 'never';
  /** The first answer is a tool call. */
  tool?: boolean;
  /** Each connection is cut after this time; per connection (none after the last one). */
  cutAfter?: number[];
}

interface Conn {
  url: string;
  auth: string;
  got: Array<{ type: string; session?: { model?: string; audio?: { output?: { voice?: string } }; voice?: string } }>;
  openedAt: number;
}

/** Closed at the end whatever happened: a failed check must not keep the process alive. */
const cleanups: Array<() => void> = [];
after(() => cleanups.forEach((f) => f()));

async function service(e: Engine, t0: number) {
  const http = createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<net.Socket>();
  const conns: Conn[] = [];
  const dials: number[] = [];
  const cuts: number[] = [];
  let toolSent = false;
  http.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => {});
  });
  http.on('upgrade', (req, socket, head) => {
    dials.push(Date.now() - t0);
    const delays = Array.isArray(e.delay) ? e.delay : [e.delay ?? 0];
    const delay = delays[Math.min(dials.length, delays.length) - 1]!;
    const refusals = Array.isArray(e.refuse) ? e.refuse : [e.refuse ?? 0];
    const refuse = refusals[Math.min(dials.length, refusals.length) - 1]!;
    // Unanswered, but read: the server sees the other side close.
    socket.on('end', () => socket.destroy());
    if (delay === 'hang') return void socket.resume();
    setTimeout(() => {
      if (socket.destroyed) return;
      if (refuse) return void socket.end(`HTTP/1.1 ${refuse} No\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      wss.handleUpgrade(req, socket as net.Socket, head, (ws) => {
        const conn: Conn = { url: req.url ?? '', auth: String(req.headers.authorization), got: [], openedAt: Date.now() - t0 };
        conns.push(conn);
        const send = (type: string, o: object = {}) => ws.readyState === 1 && ws.send(JSON.stringify({ type, event_id: 'e', ...o }));
        const fatal = () => send('error', { error: { type: 'invalid_request_error', code: 'insufficient_quota', message: 'mock' } });
        ws.on('error', () => {});
        if (e.then === 'nothing') return void ws.on('message', (raw) => conn.got.push(JSON.parse(raw.toString())));
        send('session.created', { session: {} });
        const cut = e.cutAfter?.[conns.length - 1];
        if (cut !== undefined) setTimeout(() => (cuts.push(Date.now() - t0), ws.terminate()), cut);
        if (e.then === 'cuts') setTimeout(() => ws.close(1000), 20);
        ws.on('message', (raw) => {
          const ev = JSON.parse(raw.toString());
          if (ev.type === 'input_audio_buffer.append') return;
          conn.got.push(ev);
          if (ev.type === 'session.update') {
            if (e.then === 'refuses_session') return fatal();
            send('session.updated', { session: ev.session });
          }
          if (ev.type === 'conversation.item.create') send('conversation.item.added', { previous_item_id: ev.previous_item_id ?? null, item: ev.item });
          if (ev.type !== 'response.create' || e.then === 'cuts') return;
          if (e.then === 'no_credit') return fatal();
          if (e.answerAfter === 'never') return;
          setTimeout(() => answer(ev), e.answerAfter ?? 0);
        });
        const answer = (ev: { response?: { metadata?: unknown } }) => {
          if (e.tool && !toolSent) {
            toolSent = true;
            const item = { id: 'f', type: 'function_call', call_id: 'c', name: 'note', arguments: '{}', status: 'completed' };
            send('response.created', { response: { id: 'r', status: 'in_progress', output: [], metadata: ev.response?.metadata ?? null } });
            send('response.output_item.added', { response_id: 'r', output_index: 0, item: { ...item, arguments: '' } });
            send('conversation.item.added', { previous_item_id: null, item });
            send('response.output_item.done', { response_id: 'r', output_index: 0, item });
            send('response.done', { response: { id: 'r', status: 'completed', output: [item], usage: null } });
            return;
          }
          const at = { response_id: 'r', item_id: 'i', output_index: 0, content_index: 0 };
          const item = { id: 'i', type: 'message', role: 'assistant', content: [] };
          send('response.created', { response: { id: 'r', status: 'in_progress', output: [], metadata: ev.response?.metadata ?? null } });
          send('response.output_item.added', { response_id: 'r', output_index: 0, item });
          send('conversation.item.added', { previous_item_id: null, item });
          send('response.content_part.added', { ...at, part: { type: 'audio', transcript: '' } });
          send('response.output_audio.delta', { ...at, delta: Buffer.alloc(9_600).toString('base64') });
          send('response.output_audio.done', at);
          send('response.output_audio_transcript.done', { ...at, transcript: 'mock' });
          send('response.output_item.done', { response_id: 'r', output_index: 0, item: { ...item, status: 'completed' } });
          send('response.done', { response: { id: 'r', status: 'completed', output: [], usage: null } });
        };
      });
    }, delay);
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => {
    for (const s of sockets) s.destroy();
    http.close();
  });
  return {
    url: `ws://127.0.0.1:${(http.address() as net.AddressInfo).port}/v1`,
    dials,
    conns,
    cuts,
    /** WebSockets open now. */
    open: () => wss.clients.size,
    /** Every TCP connection, an unanswered one included. */
    tcp: () => sockets.size,
    close: () => {
      for (const s of sockets) s.destroy();
      http.close();
    },
  };
}

class Speaker extends voice.AudioOutput {
  constructor() {
    super(24_000);
  }
  private ms = 0;
  override async captureFrame(frame: AudioFrame) {
    await super.captureFrame(frame);
    if (!this.ms) this.onPlaybackStarted(Date.now());
    this.ms += (frame.samplesPerChannel / frame.sampleRate) * 1000;
  }
  override flush() {
    super.flush();
    if (!this.ms) return;
    const ms = this.ms;
    this.ms = 0;
    setTimeout(() => this.onPlaybackFinished({ playbackPosition: ms / 1000, interrupted: false }), ms);
  }
  override clearBuffer() {}
}

const VOICE = { openai: 'cedar', xai: 'rex' } as const;

/** One call, wired as agent.ts wires it. Runs until `untilMs`, then the caller hangs up. */
async function call(o: {
  first: Name;
  openai: Engine;
  xai?: Engine;
  untilMs: number;
  /** The tool's duration. */
  toolMs?: number;
  /** The caller asks something at this time. */
  askAt?: number;
  /** The silence limit of the call (agent.ts: 30 s without a sound). */
  silenceAt?: number;
}) {
  const t0 = Date.now();
  const at = () => Date.now() - t0;
  const servers = { openai: await service(o.openai, t0), xai: await service(o.xai ?? { delay: 'hang' }, t0) };
  const steps: string[] = [];
  const times: Record<string, number> = {};
  const lines: string[] = [];
  const mark = (step: string) => {
    steps.push(step);
    times[step] ??= at();
  };
  const audio = createAgentAudio();
  const standby = createStandby((l) => lines.push(l));
  let failover: ProviderFailover | null = null;
  const deadline = createStartDeadline({
    engineSpoke: audio.engineSpoke,
    canMove: () => failover?.eligible() ?? false,
    standby,
    other: () => failover?.prepare() ?? null,
    wayBack: () => failover?.wayBack() ?? null,
    log: () => {},
    connectLog: () => {},
  });
  const OpenaiModel = withSessionHook(withStandby(openai.realtime, 'openai', standby), (sess) => {
    const gate = createFatalGate();
    deadline.watch(sess, 'openai');
    installConnectGuard(sess, { engine: 'openai', hasAgentAudio: audio.engineSpoke, log: () => {} });
    sess.on('openai_server_event_received', (ev: { type?: string; error?: { code?: string } }) => {
      if (ev.type === 'error' && gate(ev.error?.code ?? '')) failover!.onFatalError('openai', { message: 'mock', body: ev.error });
    });
  });
  const GrokModel = withSessionHook(withStandby(xai.realtime, 'xai', standby), (sess) => {
    const gate = createFatalGate();
    deadline.watch(sess, 'xai');
    installConnectGuard(sess, { engine: 'xai', hasAgentAudio: audio.engineSpoke, log: () => {} });
    sess.on('error', (ev: { error?: { code?: string; body?: { code?: string } } }) => {
      const code = ev?.error?.code ?? ev?.error?.body?.code ?? '';
      if (code && gate(code)) failover!.onFatalError('xai', ev.error);
    });
  });
  const mapCtx = { model: 'gpt-realtime-2.1', speed: 1, primaryLanguage: 'fr', webhookMode: false } as never;
  const build = (p: RealtimeProvider, voiceName: string) =>
    (p === 'xai'
      ? new GrokModel(grokModelOptions({ model: 'grok-mock', voice: voiceName, apiKey: 'test-xai' } as never, { reasoningEffort: 'none' }, voiceName, servers.xai.url) as never)
      : new OpenaiModel(
          openaiSessionOptions({
            apiKey: 'test-openai',
            baseURL: servers.openai.url,
            model: 'gpt-realtime-2.1',
            modalities: ['audio'],
            voice: voiceName,
            transcriptionModel: 'mock',
            profile: resolveVoiceProfile(undefined as never),
            mapCtx,
          }) as never,
        )) as unknown;
  const first = build(o.first, VOICE[o.first]);
  const session = new voice.AgentSession({ llm: first as never });
  session.output.audio = new Speaker() as never;
  let toolRuns = 0;
  const tools = {
    note: llm.tool({
      description: 'mock',
      parameters: { type: 'object', properties: {} } as never,
      execute: async () => {
        toolRuns++;
        await sleep(o.toolMs ?? 0);
        return 'noted';
      },
    }),
  };
  class MockAgent extends voice.Agent {
    override async onEnter() {
      await this.session.generateReply({ instructions: 'mock' });
    }
  }
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await session.close();
  };
  const gateInstalled = installCloseGate(session, (e) => failover?.shouldDropError(e) ?? false);
  let ready = false;
  let pending: (() => void) | null = null;
  failover = createProviderFailover<unknown>({
    initialProvider: o.first,
    initialModel: first,
    env: { OPENAI_API_KEY: 'test-openai', ...(o.xai ? { XAI_API_KEY: 'test-xai' } : {}) },
    gateInstalled,
    hasAgentAudio: audio.engineSpoke,
    buildModel: build,
    buildFirstModel: () => build(o.first, VOICE[o.first]),
    mayMove: deadline.mayMove,
    standby,
    swapModel: (model, provider) => {
      mark(`swap:${provider}`);
      const swap = () => {
        try {
          session.interrupt({ force: true });
        } catch {
          // nothing to interrupt
        }
        session.updateAgent(new MockAgent({ instructions: 'mock', tools, llm: model as never }));
      };
      if (ready) swap();
      else pending = swap;
    },
    makeRefusalMessage: (provider) =>
      createRefusalMessage({
        provider,
        primaryLanguage: 'fr',
        hasAgentAudio: audio.heard,
        nothingToSay: () => closed,
        load: () => ({ pcm: Buffer.alloc(480), durationSec: 0.01 }),
        play: async () => mark('sentence'),
        hangup: close,
        remoteLog: () => {},
        log: () => {},
      }),
    makeRefusalReporter: () => () => true,
    remoteLog: () => {},
    log: () => {},
  });
  session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
    if (ev.newState === 'speaking') {
      audio.speaking();
      mark(`heard:${failover!.provider()}`);
    }
    if (audio.engineSpoke()) standby.spoke(failover!.provider());
  });
  session.on(voice.AgentSessionEventTypes.Error, (ev) => failover!.onSessionError(ev));
  const over = new Promise<void>((r) => session.once(voice.AgentSessionEventTypes.Close, () => r()));
  session.on(voice.AgentSessionEventTypes.Close, (ev) => {
    if (String(ev.reason) === 'error') void failover!.lineLost();
  });
  await session.start({ agent: new MockAgent({ instructions: 'mock', tools }), record: false });
  ready = true;
  (pending as (() => void) | null)?.();
  const timers = [
    o.askAt && setTimeout(() => void session.generateReply({ instructions: 'mock' }), o.askAt - at()),
    o.silenceAt && setTimeout(() => !audio.heard() && failover!.onFatalError(failover!.provider(), { message: 'mock' }), o.silenceAt - at()),
  ];
  await Promise.race([over, sleep(o.untilMs - at())]);
  for (const t of timers) if (t) clearTimeout(t);
  const whileRunning = { openai: servers.openai.open(), xai: servers.xai.open() };
  const t1 = Date.now();
  await Promise.race([close(), sleep(3_000)]);
  const closeMs = Date.now() - t1;
  deadline.stop();
  await sleep(150);
  const left = servers.openai.open() + servers.xai.open();
  return {
    steps,
    times,
    lines,
    servers,
    whileRunning,
    closeMs,
    toolRuns,
    /** Checks the end of every call: nothing open, then nothing opens later. */
    end: async () => {
      assert.equal(left, 0, `connections left open: ${left}`);
      // An attempt still in progress at the end lives at most START_ATTEMPT_MS.
      await sleep(Math.max(0, Math.max(ENGINE_START_MS, ...servers.openai.dials, ...servers.xai.dials) + START_ATTEMPT_MS + 300 - at()));
      assert.equal(servers.openai.open() + servers.xai.open(), 0, 'nothing opens and stays after the end');
      assert.equal(servers.openai.tcp() + servers.xai.tcp(), 0, 'no attempt is left either');
      servers.openai.close();
      servers.xai.close();
    },
  };
}
type Call = Awaited<ReturnType<typeof call>>;
const near = (ms: number | undefined, from: number, to: number, what: string) =>
  assert.ok(ms !== undefined && ms >= from && ms < to, `${what}: ${ms} ms, expected ${from} to ${to}`);
const other = (n: Name): Name => (n === 'openai' ? 'xai' : 'openai');
const voiceOf = (c: Conn) => {
  const s = c.got.find((e) => e.type === 'session.update')?.session;
  return s?.audio?.output?.voice ?? s?.voice;
};
/** The same call, OpenAI first and Grok first, at the same time. */
const both = (run: (first: Name, second: Name) => Promise<Call>) =>
  Promise.all((['openai', 'xai'] as const).map(async (first) => (await run(first, other(first))).end()));
const engines = (first: Name, a: Engine, b: Engine) => (first === 'openai' ? { openai: a, xai: b } : { openai: b, xai: a });

// ── 1. Real session, real plugins ─────────────────────────────────────────
const cases: Array<[string, () => Promise<unknown>]> = [
  ['a normal fast call opens no second connection', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, {}, {}), untilMs: 6_000 });
      assert.deepEqual(c.steps, [`heard:${first}`]);
      assert.equal(c.servers[first].dials.length, 1);
      assert.equal(c.servers[second].dials.length, 0);
      assert.deepEqual(c.lines, []);
      return c;
    })],
  ['the first engine connects first: it serves, the other one is closed unused', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 6_000 }, { delay: 3_000 }), untilMs: 8_500 });
      assert.deepEqual(c.steps, [`heard:${first}`]);
      near(c.times[`heard:${first}`], 5_900, 6_900, 'heard');
      assert.equal(c.servers[first].dials.length, 1);
      assert.equal(c.servers[second].dials.length, 1);
      near(c.servers[second].dials[0], ENGINE_START_MS - 50, ENGINE_START_MS + 300, 'second connection');
      assert.ok(c.servers[second].conns.every((x) => x.got.length === 0), 'nothing sent on it');
      assert.equal(c.whileRunning[second], 0, 'closed before the end of the call');
      return c;
    })],
  ['both engines need 5 s: the first one answers, no move', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 5_000 }, { delay: 5_000 }), untilMs: 10_000 });
      assert.deepEqual(c.steps, [`heard:${first}`]);
      near(c.times[`heard:${first}`], 4_900, 5_900, 'heard');
      assert.ok(c.servers[second].conns.every((x) => x.got.length === 0));
      return c;
    })],
  ['the second one opens first: it takes the call on that connection; the first one opens later and is closed, sent nothing', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 6_000 }, {}), untilMs: 7_000 });
      assert.deepEqual(c.steps, [`swap:${second}`, `heard:${second}`]);
      near(c.times[`heard:${second}`], 4_450, 5_300, 'heard');
      assert.equal(c.servers[second].dials.length, 1, 'taken over, not dialled again');
      const conn = c.servers[second].conns[0]!;
      assert.match(conn.url, second === 'xai' ? /^\/v1\/realtime\?reasoning\.effort=none&model=grok-mock$/ : /^\/v1\/realtime\?model=gpt-realtime-2\.1$/);
      assert.equal(conn.auth, `Bearer test-${second}`);
      assert.equal(conn.got[0]!.type, 'session.update');
      assert.ok(c.servers[first].conns.every((x) => x.got.length === 0), 'the engine left was sent nothing');
      assert.equal(c.whileRunning[first], 0);
      assert.match(c.lines[0]!, new RegExp(`^\\[engine_connect\\] engine=${second} standby=yes ms=\\d+ connected=yes$`));
      assert.equal(c.lines[1], `[engine_connect] served=${second}`);
      return c;
    })],
  ['the second one is refused: the first one keeps its time and answers', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 6_000 }, { refuse: 403 }), untilMs: 8_000 });
      assert.deepEqual(c.steps, [`heard:${first}`]);
      assert.equal(c.servers[second].dials.length, 1);
      assert.match(c.lines[0]!, /standby=yes ms=\d+ connected=no$/);
      return c;
    })],
  ['the first one is refused while the second is still opening: the call takes that attempt over', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 6_000, refuse: 401 }, { delay: 3_000 }), untilMs: 9_500 });
      assert.deepEqual(c.steps, [`swap:${second}`, `heard:${second}`]);
      near(c.times[`swap:${second}`], 5_900, 6_600, 'moved');
      near(c.times[`heard:${second}`], 7_400, 8_300, 'heard');
      assert.equal(c.servers[second].dials.length, 1);
      return c;
    })],
  ['neither ready at the limit: one sentence, no new attempt', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 'hang' }, { delay: 'hang' }), untilMs: 20_000 });
      assert.deepEqual(c.steps, ['sentence']);
      near(c.times['sentence'], CALL_START_MS - 100, CALL_START_MS + 700, 'sentence');
      assert.equal(c.servers[second].dials.length, 1, 'the second engine is not started from zero at the limit');
      return c;
    })],
  ['both refused for good: the sentence at once', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 6_000, refuse: 401 }, { refuse: 403 }), untilMs: 20_000 });
      assert.deepEqual(c.steps, ['sentence']);
      near(c.times['sentence'], 5_900, 6_700, 'sentence');
      assert.equal(c.servers[second].dials.length, 1);
      return c;
    })],
  ['no other engine, the first attempt hangs: a second connection to the same engine serves', async () => {
    const c = await call({ first: 'openai', openai: { delay: ['hang', 0] }, untilMs: 6_500 });
    assert.deepEqual(c.steps, ['heard:openai']);
    near(c.times['heard:openai'], 4_450, 5_300, 'heard');
    assert.equal(c.servers.openai.dials.length, 2);
    assert.equal(voiceOf(c.servers.openai.conns[0]!), VOICE.openai);
    return c.end();
  }],
  ['no other engine, 9 s to connect: answered at the first attempt', async () => {
    const c = await call({ first: 'openai', openai: { delay: 9_000 }, untilMs: 11_000 });
    assert.deepEqual(c.steps, ['heard:openai']);
    near(c.times['heard:openai'], 8_900, 9_900, 'heard');
    return c.end();
  }],
  ['both engines need 9 s: the first one answers', () =>
    both(async (first) => {
      const c = await call({ first, ...engines(first, { delay: 9_000 }, { delay: 9_000 }), untilMs: 11_000 });
      assert.deepEqual(c.steps, [`heard:${first}`]);
      near(c.times[`heard:${first}`], 8_900, 9_900, 'heard');
      return c;
    })],
  ['the caller hangs up during the wait: closed at once, nothing stays', () =>
    both(async (first) => {
      const c = await call({ first, ...engines(first, { delay: 7_000 }, { delay: 3_000 }), untilMs: 5_500 });
      assert.deepEqual(c.steps, []);
      assert.ok(c.closeMs < 700, `closing took ${c.closeMs} ms`);
      return c;
    })],
  ['the second one opens, then fails before a sound: back to the first one, on its own connection, with its own voice', async () => {
    await Promise.all(
      (['refuses_session', 'no_credit', 'cuts'] as const).map((then) =>
        both(async (first, second) => {
          const c = await call({ first, ...engines(first, { delay: 6_000 }, { then }), untilMs: 9_000 });
          assert.deepEqual(c.steps, [`swap:${second}`, `swap:${first}`, `heard:${first}`], then);
          near(c.times[`heard:${first}`], 5_900, 7_000, 'heard');
          assert.equal(c.servers[first].dials.length, 1, 'the attempt of the start, still opening, is the one used');
          assert.equal(voiceOf(c.servers[first].conns[0]!), VOICE[first]);
          assert.equal(c.whileRunning[second], 0);
          return c;
        }),
      ),
    );
  }],
  ['the first one opens, then refuses: the second one, on its waiting connection', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 5_500, then: 'no_credit' }, { delay: 2_000 }), untilMs: 9_000 });
      assert.deepEqual(c.steps, [`swap:${second}`, `heard:${second}`]);
      assert.equal(c.servers[second].dials.length, 1);
      return c;
    })],
  ['the first one opens, then refuses, and the waiting connection failed: a fresh one', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 5_500, then: 'no_credit' }, { refuse: [503, 503, 0] }), untilMs: 7_000 });
      assert.deepEqual(c.steps, [`swap:${second}`, `heard:${second}`]);
      assert.equal(c.servers[second].dials.length, 3);
      return c;
    })],
  ['the first one hangs, the second fails once for a passing reason: tried again, it takes the call', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 'hang' }, { refuse: [503, 0] }), untilMs: 7_000 });
      assert.deepEqual(c.steps, [`swap:${second}`, `heard:${second}`]);
      near(c.times[`heard:${second}`], ENGINE_START_MS + 50, 5_500, 'heard');
      assert.equal(c.servers[second].dials.length, 2);
      return c;
    })],
  ['the first one is refused for good while the second waits to be tried again: its own session dials, once', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 5_500, refuse: 401 }, { refuse: [503, 503, 0] }), untilMs: 8_500 });
      assert.deepEqual(c.steps, [`swap:${second}`, `heard:${second}`]);
      near(c.times[`heard:${second}`], 5_400, 6_400, 'heard');
      assert.equal(c.servers[second].dials.length, 3, 'two bare attempts, then the session');
      assert.equal(c.whileRunning[second], 1);
      await c.end();
      assert.equal(c.servers[second].dials.length, 3);
      return c;
    })],
  ['the caller hangs up while the second waits to be tried again: nothing opens afterwards', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 'hang' }, { refuse: [503, 503, 0] }), untilMs: 5_500 });
      await c.end();
      assert.deepEqual(c.steps, []);
      assert.equal(c.servers[second].dials.length, 2);
      return c;
    })],
  ['both fail one after the other: two moves at most, one sentence', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 6_000, then: 'no_credit' }, { then: 'no_credit' }), untilMs: 20_000 });
      assert.deepEqual(c.steps, [`swap:${second}`, `swap:${first}`, 'sentence']);
      near(c.times['sentence'], 5_900, 7_000, 'sentence');
      assert.equal(c.servers[second].dials.length, 1);
      assert.equal(c.servers[first].dials.length, 1);
      return c;
    })],
  ['connected just before the limit: it gets the time to say something', async () => {
    const c = await call({ first: 'openai', openai: { delay: 9_000, then: 'nothing' }, xai: { refuse: 403 }, untilMs: 20_000 });
    assert.deepEqual(c.steps, ['sentence']);
    near(c.times['sentence'], 9_000 + ENGINE_START_MS - 50, 9_000 + ENGINE_START_MS + 700, 'sentence');
    return c.end();
  }],
  ['the longest wait on the clock: both open late and never send a thing', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 9_700, then: 'nothing' }, { delay: 5_000, then: 'nothing' }), untilMs: 25_000 });
      assert.deepEqual(c.steps, [`swap:${second}`, `swap:${first}`, 'sentence']);
      near(c.times['sentence'], 18_000, 19_800, 'sentence');
      return c;
    })],

  // After a cut: a second connection to the same engine.
  ['a cut, the first new attempt hangs: the second connection serves, 4.5 s after the cut; the next cut starts from zero', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: [0, 'hang', 0, 'hang', 0], cutAfter: [800, 800] }, {}), askAt: 11_500, untilMs: 12_500 });
      const { dials, conns, cuts } = c.servers[first];
      assert.equal(dials.length, 5);
      for (const [i, cut] of cuts.entries()) {
        near(dials[1 + 2 * i]! - cut, 0, 300, 'the first attempt');
        near(dials[2 + 2 * i]! - cut, ENGINE_START_MS - 50, ENGINE_START_MS + 400, 'the second one');
        near(conns[1 + i]!.openedAt - cut, ENGINE_START_MS - 50, ENGINE_START_MS + 500, 'connected');
      }
      assert.deepEqual(c.steps, [`heard:${first}`, `heard:${first}`], 'the engine answers on it');
      assert.ok(conns[2]!.got.some((e) => e.type === 'session.update'));
      assert.equal(c.whileRunning[first], 1);
      assert.equal(c.servers[second].dials.length, 0, 'never another engine');
      return c;
    })],
  ['a cut, the engine needs 7 s each time: back at the first attempt; the second connection is closed, sent nothing', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: [0, 7_000], cutAfter: [800] }, {}), askAt: 8_500, untilMs: 14_000 });
      const { dials, conns, cuts } = c.servers[first];
      assert.equal(dials.length, 3);
      near(conns[1]!.openedAt - cuts[0]!, 6_950, 7_500, 'connected');
      assert.ok(conns.slice(2).every((x) => x.got.length === 0));
      assert.deepEqual(c.steps, [`heard:${first}`, `heard:${first}`]);
      assert.equal(c.whileRunning[first], 1);
      assert.equal(c.servers[second].dials.length, 0);
      return c;
    })],
  ['a cut, the engine never answers again: 4 attempts, given up at 24 s, one sentence', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: [0, 'hang'], cutAfter: [800] }, {}), untilMs: 32_000 });
      const { dials, cuts } = c.servers[first];
      const after = dials.slice(1).map((d) => d - cuts[0]!);
      assert.equal(after.length, 4, String(after));
      [0, ENGINE_START_MS, 10_100, 22_100].forEach((t, i) => near(after[i], t - 50, t + 500, `attempt ${i}`));
      assert.deepEqual(c.steps, [`heard:${first}`, 'sentence']);
      near(c.times['sentence']! - cuts[0]!, RECONNECT_BUDGET_MS - 50, RECONNECT_BUDGET_MS + 800, 'sentence');
      assert.equal(c.servers[second].dials.length, 0);
      return c;
    })],
  ['a cut, the engine refuses at once: given up after about 4 s, no second connection', () =>
    both(async (first) => {
      const c = await call({ first, ...engines(first, { refuse: [0, 503], cutAfter: [800] }, {}), untilMs: 12_000 });
      const { dials, cuts } = c.servers[first];
      assert.deepEqual(c.steps, [`heard:${first}`, 'sentence']);
      near(c.times['sentence']! - cuts[0]!, 4_050, 5_000, 'sentence');
      assert.equal(dials.length, 5);
      await c.end();
      assert.equal(dials.length, 5, 'none later');
      return c;
    })],
  ['the caller hangs up during a reconnection, before and after the second connection began: nothing stays', () =>
    Promise.all(
      ([[3_000, 2], [6_500, 3]] as const).map(([untilMs, dials]) =>
        both(async (first) => {
          const c = await call({ first, ...engines(first, { delay: [0, 'hang', 3_000], cutAfter: [800] }, {}), untilMs });
          assert.deepEqual(c.steps, [`heard:${first}`]);
          assert.ok(c.closeMs < 700, `closing took ${c.closeMs} ms`);
          await c.end();
          assert.equal(c.servers[first].dials.length, dials);
          return c;
        }),
      ),
    )],
  ['a cut while a tool runs, or just after: it runs once', () =>
    Promise.all(
      ([[2_000, 0], [500, 400]] as const).map(([toolMs, answerAfter]) =>
        both(async (first) => {
          const c = await call({ first, ...engines(first, { tool: true, answerAfter, cutAfter: [1_000] }, {}), toolMs, untilMs: 7_000 });
          assert.equal(c.toolRuns, 1);
          assert.equal(c.servers[first].conns.length, 2);
          return c;
        }),
      ),
    )],

  // The second engine took the call and stays mute.
  ['the second engine is mute: back to the first one, open since 6 s; one voice', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 6_000 }, { answerAfter: 'never' }), untilMs: 11_000 });
      assert.deepEqual(c.steps, [`swap:${second}`, `swap:${first}`, `heard:${first}`]);
      near(c.times[`heard:${first}`], 2 * ENGINE_START_MS - 50, 2 * ENGINE_START_MS + 900, 'heard');
      assert.equal(c.servers[first].dials.length, 1, 'on the connection that waited');
      assert.equal(voiceOf(c.servers[first].conns[0]!), VOICE[first]);
      assert.equal(c.whileRunning[second], 0);
      return c;
    })],
  ['the second engine is mute and the first one opens later: back at that moment', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 9_700 }, { answerAfter: 'never' }), untilMs: 12_000 });
      assert.deepEqual(c.steps, [`swap:${second}`, `swap:${first}`, `heard:${first}`]);
      near(c.times[`swap:${first}`], 9_600, 10_300, 'back');
      return c;
    })],
  ['the second engine is mute and the first one never opens: nothing changes', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 'hang' }, { answerAfter: 'never' }), untilMs: 13_000 });
      assert.deepEqual(c.steps, [`swap:${second}`]);
      assert.equal(c.whileRunning[second], 1);
      return c;
    })],
  ['the second engine is only slow (5 s): one voice, one greeting, from the first one', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 6_000 }, { answerAfter: 5_000 }), untilMs: 12_000 });
      assert.deepEqual(c.steps, [`swap:${second}`, `swap:${first}`, `heard:${first}`]);
      assert.equal(c.servers[first].conns[0]!.got.filter((e) => e.type === 'response.create').length, 1);
      return c;
    })],
  ['the second engine speaks after 3 s: it stays, the waiting connection is closed', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 6_000 }, { answerAfter: 3_000 }), untilMs: 11_000 });
      assert.deepEqual(c.steps, [`swap:${second}`, `heard:${second}`]);
      assert.equal(c.whileRunning[first], 0);
      return c;
    })],
  ['the second engine has begun a tool: we stay, it runs once', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 6_000 }, { tool: true, answerAfter: 2_000 }), toolMs: 4_000, untilMs: 14_500 });
      assert.deepEqual(c.steps, [`swap:${second}`, `heard:${second}`]);
      assert.equal(c.toolRuns, 1);
      return c;
    })],
  ['a tool call of the engine we left, sent too late, is not run', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 6_000 }, { tool: true, answerAfter: ENGINE_START_MS + 30 }), untilMs: 11_500 });
      assert.deepEqual(c.steps, [`swap:${second}`, `swap:${first}`, `heard:${first}`]);
      assert.equal(c.toolRuns, 0);
      return c;
    })],
  ['back on the first engine, mute too: no other move, the sentence', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 6_000, answerAfter: 'never' }, { answerAfter: 'never' }), silenceAt: 17_000, untilMs: 25_000 });
      assert.deepEqual(c.steps, [`swap:${second}`, `swap:${first}`, 'sentence']);
      near(c.times['sentence'], 16_950, 17_700, 'sentence');
      return c;
    })],
  ['the caller hangs up while the second engine is mute: nothing moves afterwards', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 6_000 }, { answerAfter: 'never' }), untilMs: 7_500 });
      await c.end();
      assert.deepEqual(c.steps, [`swap:${second}`]);
      return c;
    })],

  // The second engine refuses for good.
  ['the first one hangs, the second refuses for good: a second connection to the first one', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: ['hang', 300] }, { refuse: 401 }), untilMs: 7_000 });
      assert.deepEqual(c.steps, [`heard:${first}`]);
      near(c.times[`heard:${first}`], ENGINE_START_MS + 250, 5_600, 'heard');
      assert.equal(c.servers[second].dials.length, 1);
      assert.equal(c.servers[first].dials.length, 2);
      return c;
    })],
  ['the same, and the first one never opens: the refused engine is not tried again, the sentence', () =>
    both(async (first, second) => {
      const c = await call({ first, ...engines(first, { delay: 'hang' }, { refuse: 401 }), untilMs: 20_000 });
      assert.deepEqual(c.steps, ['sentence']);
      near(c.times['sentence'], CALL_START_MS - 100, CALL_START_MS + 700, 'sentence');
      assert.equal(c.servers[second].dials.length, 1);
      return c;
    })],
];
// Mostly waiting: side by side, or the file would take ten minutes.
describe('real calls', { concurrency: 8 }, () => {
  for (const [name, run] of cases) test(name, run as () => Promise<void>);
});

// ── 2. The decision ───────────────────────────────────────────────────────
function fakeSocket() {
  const calls: string[] = [];
  const s: BareSocket = { readyState: 1, pause: () => calls.push('pause'), resume: () => calls.push('resume'), terminate: () => ((s.readyState = 3), calls.push('terminate')) };
  return { s, calls };
}
function deferred() {
  let resolve!: (s: BareSocket) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<BareSocket>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
}
function race() {
  const h = createStandby(() => {});
  const a = deferred();
  const b = deferred();
  const sessionA = {};
  const sessionB = {};
  let moved = 0;
  const gotA: BareSocket[] = [];
  const dialled = h.dial(sessionA, 'openai', () => a.promise).then((s) => void gotA.push(s), () => {});
  h.start('xai', () => b.promise, () => {
    moved++;
    h.leave(true);
  });
  return { h, a, b, sessionA, sessionB, gotA, dialled, moved: () => moved };
}

test('both open in the same tick, the first engine a step before: it serves', async () => {
  const r = race();
  const [a, b] = [fakeSocket(), fakeSocket()];
  r.a.resolve(a.s);
  r.b.resolve(b.s);
  await sleep(5);
  assert.equal(r.moved(), 0);
  assert.deepEqual(r.gotA, [a.s]);
  assert.deepEqual(b.calls, ['pause'], 'the other one waits');
  r.h.spoke('openai');
  assert.deepEqual(b.calls, ['pause', 'terminate']);
  assert.ok(!a.calls.includes('terminate'));
});

test('both open in the same tick, the second engine a step before: it takes the call, once', async () => {
  const r = race();
  const [a, b] = [fakeSocket(), fakeSocket()];
  r.b.resolve(b.s);
  r.a.resolve(a.s);
  await sleep(5);
  assert.equal(r.moved(), 1);
  assert.deepEqual(r.gotA, [], 'the session left never gets a connection');
  assert.deepEqual(a.calls, ['pause']);
  let dialledAgain = 0;
  const got = await r.h.dial(r.sessionB, 'xai', () => (dialledAgain++, deferred().promise));
  assert.equal(got, b.s);
  assert.equal(dialledAgain, 0);
  await sleep(5);
  assert.deepEqual(b.calls, ['pause', 'resume']);
  r.h.closed(r.sessionA);
  await r.dialled; // its wait ended
  assert.ok(!a.calls.includes('terminate'), 'kept until the engine is heard');
  r.h.spoke('xai');
  assert.ok(a.calls.includes('terminate'));
});

test('the serving session closes by itself: the waiting connection is closed too', async () => {
  const r = race();
  const [a, b] = [fakeSocket(), fakeSocket()];
  r.a.resolve(a.s);
  r.b.resolve(b.s);
  await sleep(5);
  r.h.closed(r.sessionA);
  assert.deepEqual(b.calls, ['pause', 'terminate']);
});

test('the call is over: every connection is closed, a later one too, and none is opened', async () => {
  const r = race();
  const b = fakeSocket();
  r.b.resolve(b.s);
  await sleep(5);
  r.h.stop();
  assert.ok(b.calls.includes('terminate'));
  const a = fakeSocket();
  r.a.resolve(a.s);
  await sleep(5);
  assert.ok(a.calls.includes('terminate'));
  await assert.rejects(r.h.dial({}, 'xai', () => assert.fail('no attempt')), /the call is over/);

  const h = createStandby(() => {});
  const late = deferred();
  void h.dial({}, 'openai', () => late.promise);
  h.stop(); // while the first engine is still connecting
  late.resolve(a.s);
  a.calls.length = 0;
  await sleep(5);
  assert.deepEqual(a.calls, ['terminate']);
});

test('a second connection waiting to be tried again is not, once it is no longer wanted', async () => {
  const passing = Object.assign(new Error('mock'), { retryable: true });
  const refusal = Object.assign(new Error('mock'), { retryable: false });
  type H = ReturnType<typeof createStandby>;
  const wait = async (error: unknown, during: (h: H, first: ReturnType<typeof deferred>) => void, wanted = () => true) => {
    const h = createStandby(() => {});
    const first = deferred();
    const session = {};
    h.dial(session, 'openai', () => first.promise).catch(() => {});
    let attempts = 0;
    h.start('xai', () => (attempts++, attempts === 1 ? Promise.reject(error) : deferred().promise), () => {}, wanted);
    await sleep(20);
    during(h, first);
    await sleep(200);
    const n = attempts;
    h.stop();
    return n;
  };
  assert.equal(await wait(passing, () => {}), 2, 'presence: it is tried again');
  assert.equal(await wait(refusal, () => {}), 1, 'refused for good');
  assert.equal(await wait(passing, (_h, first) => first.resolve(fakeSocket().s)), 1, 'the first engine is connected');
  assert.equal(await wait(passing, () => {}, () => false), 1, 'connected, on an engine without our hook');
  assert.equal(await wait(passing, (h) => h.leave(false)), 1, 'the call has moved');
  assert.equal(await wait(passing, (h) => h.spoke('openai')), 1, 'an engine was heard');
  assert.equal(await wait(passing, (h) => h.end()), 1, 'the sentence plays');
  assert.equal(await wait(passing, (h) => h.stop()), 1, 'the call is over');
  let own = 0;
  assert.equal(await wait(passing, (h) => void h.dial({}, 'xai', () => (own++, deferred().promise)).catch(() => {})), 1);
  assert.equal(own, 1, 'the session dials by itself');
});

test('the second engine refuses for good: one connection to the first one instead, only while it is wanted, and that engine is not asked again if it refuses too', async () => {
  const refusal = Object.assign(new Error('mock'), { retryable: false });
  const run = async (o: { wanted?: boolean; before?: (h: ReturnType<typeof createStandby>) => void; alsoRefuses?: boolean }) => {
    const h = createStandby(() => {});
    h.dial({}, 'openai', () => deferred().promise).catch(() => {});
    const b = deferred();
    let own = 0;
    h.start('xai', () => b.promise, () => {}, () => o.wanted ?? true, {
      engine: 'openai',
      real: () => (own++, o.alsoRefuses && own < 5 ? Promise.reject(refusal) : deferred().promise),
    });
    o.before?.(h);
    b.reject(refusal);
    await sleep(20);
    if (!o.before) assert.equal(h.refused('xai'), true, 'no longer another engine');
    h.stop();
    return own;
  };
  assert.equal(await run({}), 1);
  assert.equal(await run({ alsoRefuses: true }), 1);
  assert.equal(await run({ wanted: false }), 0, 'connected meanwhile');
  assert.equal(await run({ before: (h) => h.stop() }), 0, 'hung up meanwhile');
});

test('the second connection is given up after the plugin\'s number of attempts, at the plugin\'s rhythm', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const t0 = Date.now();
    const at: number[] = [];
    createStandby(() => {}).start('xai', () => (at.push(Date.now() - t0), Promise.reject(Object.assign(new Error('mock'), { retryable: true }))), () => {});
    for (let i = 0; i < 200; i++) {
      for (let j = 0; j < 5; j++) await Promise.resolve();
      mock.timers.tick(100);
    }
    assert.deepEqual(at, [0, 100, 2_100, 4_100]);
  } finally {
    mock.timers.reset();
  }
});

test('a throw of ours: the plugin connects its own way, and the call still moves', async () => {
  const t0 = Date.now();
  const server = await service({}, t0);
  const broken = { ...createStandby(() => {}), dial: () => { throw new Error('mock'); } };
  const Model = withStandby(openai.realtime, 'openai', broken as never);
  const sess = new Model({ apiKey: 'test-openai', model: 'm', baseURL: server.url }).session();
  await Promise.race([new Promise<void>((r) => sess.on('openai_server_event_received', () => r())), sleep(1_000)]);
  assert.equal(server.dials.length, 1);
  await sess.close();
  server.close();

  const broken2 = { engine: 'xai', model: { openBare: () => Promise.reject(new TypeError('mock')) } };
  await Promise.all(
    [() => { throw new Error('mock'); }, () => broken2].map(async (other) => {
      const errors: unknown[] = [];
      const d = createStartDeadline({ canMove: () => true, engineSpoke: () => false, log: () => {}, connectLog: () => {}, standby: createStandby(() => {}), other });
      const fake = new EventEmitter();
      fake.on('error', (e: unknown) => errors.push(e));
      d.watch(fake, 'openai');
      await sleep(ENGINE_START_MS + 200);
      assert.equal(errors.length, 1, 'moved at the usual moment');
      d.stop();
    }),
  );
});

test('an engine without our hook (GPT-Live, Gemini) first: the other one takes the call when its connection opens, not when it is already connected', async () => {
  for (const [engine, connect] of [
    ['openai_live', (s: EventEmitter) => s.emit('openai_server_event_received', { type: 'session.started' })],
    ['gemini', (s: EventEmitter) => Object.assign(s, { activeSession: {} })],
  ] as const) {
    await Promise.all(
      [true, false].map(async (connects) => {
        const b = deferred();
        const socket = fakeSocket();
        const h = createStandby(() => {});
        const d = createStartDeadline({
          canMove: () => true,
          engineSpoke: () => false,
          log: () => {},
          connectLog: () => {},
          standby: h,
          other: () => ({ engine: 'openai', model: { openBare: () => b.promise } }),
        });
        const errors: unknown[] = [];
        const sess = Object.assign(new EventEmitter(), { activeSession: undefined });
        sess.on('error', (e) => errors.push(e));
        d.watch(sess, engine);
        await sleep(ENGINE_START_MS + 100);
        assert.equal(errors.length, 0, 'not dropped at 4.5 s');
        if (connects) connect(sess);
        b.resolve(socket.s);
        await sleep(10);
        assert.equal(errors.length, connects ? 0 : 1, `${engine} connected=${connects}`);
        assert.ok(h.isOpen('openai'));
        d.stop();
        assert.ok(socket.calls.includes('terminate'));
      }),
    );
  }
});

/** A session whose connection has been cut `agoMs` ago, seen by the standby alone. */
async function cutCall(agoMs: number) {
  const h = createStandby(() => {});
  const session = {};
  const cutAt = Date.now() - agoMs;
  const again = (real: () => Promise<BareSocket>) => ({ cutAt: () => cutAt, real });
  const got: BareSocket[] = [];
  const old = fakeSocket();
  await h.dial(session, 'openai', async () => old.s);
  old.s.readyState = 3;
  const [a, b] = [deferred(), deferred()];
  let second = 0;
  const wait = h.dial(session, 'openai', () => a.promise, again(() => (second++, b.promise))).then((s) => void got.push(s), (e) => e as { retryable?: boolean });
  return { h, session, a, b, got, wait, second: () => second };
}

test('after a cut, both connections open in the same tick: one serves, the other is closed at once', async () => {
  for (const order of [['a', 'b'], ['b', 'a']] as const) {
    const r = await cutCall(ENGINE_START_MS - 20);
    await sleep(40);
    assert.equal(r.second(), 1);
    const socket = { a: fakeSocket(), b: fakeSocket() };
    for (const k of order) r[k].resolve(socket[k].s);
    await sleep(10);
    assert.deepEqual(r.got, [socket[order[0]].s]);
    assert.ok(!socket[order[0]].calls.includes('terminate'));
    assert.ok(socket[order[1]].calls.includes('terminate') && !socket[order[1]].calls.includes('resume'));
    r.h.stop();
  }
});

test('after a cut: a sound still playing leaves the second connection alone; the end of the call, or its return, does not', async () => {
  const waiting = async (during: (r: Awaited<ReturnType<typeof cutCall>>) => void) => {
    const r = await cutCall(ENGINE_START_MS - 60);
    r.h.spoke('openai'); // heard before the cut
    during(r);
    await sleep(90);
    const n = r.second();
    r.h.spoke('openai'); // a change of state during the wait
    const b = fakeSocket();
    r.b.resolve(b.s);
    await sleep(10);
    const served = r.got.includes(b.s);
    r.h.stop();
    return [n, served];
  };
  assert.deepEqual(await waiting(() => {}), [1, true]);
  assert.deepEqual(await waiting((r) => r.a.resolve(fakeSocket().s)), [0, false], 'already back');
  assert.deepEqual(await waiting((r) => r.h.closed(r.session)), [0, false], 'hung up');
  assert.deepEqual(await waiting((r) => r.h.stop()), [0, false], 'over');
  assert.deepEqual(await waiting((r) => r.h.leave(false)), [0, false], 'moved');
});

test('after a cut: no attempt without at least a second for it, given up at once', async () => {
  const passing = Object.assign(new Error('mock'), { retryable: true });
  const early = await cutCall(5_000);
  early.a.reject(passing);
  assert.equal((await early.wait)?.retryable, true, 'the plugin tries again');
  early.h.stop();
  const late = await cutCall(RECONNECT_BUDGET_MS - 2_500);
  late.a.reject(passing);
  assert.equal((await late.wait)?.retryable, false, 'nothing left after the wait');
  late.h.stop();
  const h = createStandby(() => {});
  await assert.rejects(
    h.dial({}, 'openai', () => assert.fail('no attempt'), { cutAt: () => Date.now() - RECONNECT_BUDGET_MS + 500, real: () => assert.fail('nor a second one') }),
    { retryable: false },
  );
});

test('the engine left is cut off in the same step: nothing it has already sent is heard or run', async () => {
  const h = createStandby(() => {});
  const { s, calls } = fakeSocket();
  s.onmessage = () => {};
  await h.dial({}, 'xai', async () => s);
  h.leave(false);
  assert.equal(s.onmessage, null);
  assert.ok(calls.includes('terminate'));
});

test('the mute clock: from the request to speak, only while the call may go back, and not once a sound or a tool has begun', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const run = (o: { asked?: boolean; back?: string | null; event?: object; spoke?: boolean; stop?: boolean }) => {
      let errors = 0;
      const sess = new EventEmitter().on('error', () => errors++);
      const standby = { ...createStandby(() => {}), whenOpen: (_e: string, then: () => void) => then() };
      const d = createStartDeadline({ canMove: () => false, engineSpoke: () => o.spoke ?? false, wayBack: () => (o.back === undefined ? 'openai' : o.back), standby, log: () => {}, connectLog: () => {} });
      d.watch(sess, 'xai');
      sess.emit('openai_server_event_received', { type: 'session.created' });
      mock.timers.tick(3_000); // connected, not asked yet: doesn't count
      if (o.asked !== false) sess.emit('openai_client_event_queued', { type: 'response.create' });
      sess.emit('openai_client_event_queued', { type: 'session.update' });
      mock.timers.tick(ENGINE_START_MS - 1);
      assert.equal(errors, 0);
      if (o.event) sess.emit('openai_server_event_received', o.event);
      if (o.stop) d.stop();
      mock.timers.tick(1);
      const n = errors;
      mock.timers.tick(60_000);
      assert.equal(errors, n, 'once');
      return n;
    };
    assert.equal(run({}), 1);
    assert.equal(run({ asked: false }), 0, 'a recorded greeting: not asked');
    assert.equal(run({ back: null }), 0, 'nowhere to go back to');
    assert.equal(run({ spoke: true }), 0);
    assert.equal(run({ stop: true }), 0);
    assert.equal(run({ event: { type: 'response.created' } }), 1, 'not a sound');
    assert.equal(run({ event: { type: 'response.output_audio.delta' } }), 0);
    assert.equal(run({ event: { type: 'response.audio.delta' } }), 0);
    assert.equal(run({ event: { type: 'response.output_item.added', item: { type: 'function_call' } } }), 0);
    assert.equal(run({ event: { type: 'response.function_call_arguments.delta' } }), 0);

    // The first engine opens later, when the call may no longer go back.
    for (const back of ['openai', null]) {
      let errors = 0;
      let now: string | null = 'openai';
      let opened = () => {};
      const sess = new EventEmitter().on('error', () => errors++);
      const standby = { ...createStandby(() => {}), whenOpen: (_e: string, then: () => void) => void (opened = then) };
      createStartDeadline({ canMove: () => false, engineSpoke: () => false, wayBack: () => now, standby, log: () => {}, connectLog: () => {} }).watch(sess, 'xai');
      sess.emit('openai_server_event_received', { type: 'session.created' });
      sess.emit('openai_client_event_queued', { type: 'response.create' });
      mock.timers.tick(ENGINE_START_MS);
      now = back;
      opened();
      assert.equal(errors, back ? 1 : 0);
    }
  } finally {
    mock.timers.reset();
  }
});

test('the limits after a cut: known to the standby from the first new attempt, and gone once connected', () => {
  const c = engineConnOptions();
  void c.timeoutMs;
  assert.equal(c.cutAt(), null, 'the start of a call');
  c.opened();
  assert.equal(c.cutAt(), null);
  void c.timeoutMs;
  assert.ok(Math.abs(Date.now() - c.cutAt()!) < 50);
  c.opened();
  assert.equal(c.cutAt(), null);
});

/** The failover alone, on fake models. */
function failoverOnly() {
  const steps: string[] = [];
  let spoke = false;
  let ended = 0;
  const f = createProviderFailover<{ id: string }>({
    initialProvider: 'xai',
    initialModel: { id: 'first' },
    env: { OPENAI_API_KEY: 'k', XAI_API_KEY: 'k' },
    gateInstalled: true,
    hasAgentAudio: () => spoke,
    buildModel: (provider, voiceName) => ({ id: `${provider}:${voiceName}` }),
    buildFirstModel: () => ({ id: 'first again' }),
    standby: { leave: () => {}, end: () => void ended++ },
    swapModel: (m, provider, back) => steps.push(`${provider} ${m.id} back=${back}`),
    makeRefusalMessage: (p) => ({ observe: () => {}, onRefusal: async () => (steps.push(`sentence ${p}`), 'played'), playout: async () => {} }) as never,
    makeRefusalReporter: () => () => true,
    remoteLog: () => {},
    log: () => {},
  });
  const fail = (error: unknown, source?: unknown) => {
    const inner = { type: 'realtime_model_error', error, recoverable: false };
    f.onSessionError({ error: inner, source });
    return f.shouldDropError(inner);
  };
  return { f, steps, fail, ended: () => ended, speak: () => (spoke = true) };
}
/** The clock's own error, when the second connection opens first. */
async function slowStartError(): Promise<unknown> {
  const sess = new EventEmitter();
  const d = createStartDeadline({
    canMove: () => true,
    engineSpoke: () => false,
    log: () => {},
    connectLog: () => {},
    standby: createStandby(() => {}),
    other: () => ({ engine: 'openai', model: { openBare: async () => fakeSocket().s } }),
  });
  const error = new Promise((r) => sess.on('error', (e: { error: unknown }) => r(e.error)));
  d.watch(sess, 'xai');
  const e = await error;
  d.stop();
  return e;
}

test('the way back: once, only to an engine that was slow, never after a sound, late errors ignored', async () => {
  const slow = await slowStartError();
  const a = failoverOnly();
  assert.equal(a.f.wayBack(), null, 'a first move is not a way back');
  assert.equal(a.fail(slow), true);
  assert.equal(a.f.wayBack(), 'xai');
  const second = { id: 'other' };
  assert.equal(a.fail(new Error('refused'), undefined), true, 'the session is not closed by the SDK');
  assert.deepEqual(a.steps, ['openai openai:marin back=false', 'xai first again back=true']);
  assert.equal(a.f.provider(), 'xai');
  assert.equal(a.fail(new Error('late'), second), true, 'late error of a replaced model');
  a.f.onFatalError('openai', new Error('late'));
  assert.equal(a.steps.length, 2);
  assert.equal(a.f.eligible(), false);
  assert.equal(a.f.wayBack(), null);
  assert.equal(a.ended(), 0);
  assert.equal(a.fail(new Error('refused')), false, 'no third move');
  assert.deepEqual(a.steps.slice(2), ['sentence xai']);
  assert.equal(a.ended(), 1, 'waiting connections closed before the sentence plays');

  const refused = failoverOnly();
  refused.fail(new Error('key refused'));
  refused.fail(new Error('refused'));
  assert.deepEqual(refused.steps, ['openai openai:marin back=false', 'sentence openai']);

  const heard = failoverOnly();
  heard.fail(slow);
  heard.speak();
  heard.fail(new Error('lost'));
  assert.deepEqual(heard.steps, ['openai openai:marin back=false', 'sentence openai']);
});

// ── 3. Wiring ─────────────────────────────────────────────────────────────
test('agent.ts wires them', () => {
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  assert.match(src, /withSessionHook\(withStandby\(openai\.realtime, 'openai', standby\), /);
  assert.match(src, /withSessionHook\(withStandby\(xai\.realtime, 'xai', standby\), /);
  assert.match(src, /standby,\n\s+other: \(\) => failover\?\.prepare\(\) \?\? null,/);
  assert.match(src, /wayBack: \(\) => failover\?\.wayBack\(\) \?\? null,/);
  assert.match(src, /mayMove: startDeadline\.mayMove,\n\s+standby,/);
  assert.match(src, /if \(agentAudio\.engineSpoke\(\)\) standby\.spoke\(engine\.provider\);/);
  assert.match(src, /buildRealtimeModel\(firstModel\.provider, firstModel\.voice, firstModel\.failedOver\?\.openaiModel\)/, "the way back: the first session's voice and model");
  assert.match(src, /engine\.model = back \? firstEngineModel : failoverModel\.engineModel\(provider\);/);
  assert.match(src, /back \? servedVoice : fallbackVoiceFor\(provider, cfg\.voice\)/);
  assert.equal(src.match(/startDeadline\.stop\(\);/g)?.length, 2, 'at the end of the call and of the job');
});
