// After a recorded greeting the engine that took a slow call isn't asked to
// speak: it listens. Silent, it gives the call back to the first engine, with
// the caller's audio since the greeting. Loopback only, mock data.
//   1. The REAL AgentSession and the REAL OpenAI and Grok plugins against local
//      WebSocket servers, a microphone whose frames are numbered: what each
//      engine received is compared with what was said.
//   2. The decisions on fakes. 3. agent.ts wiring (source guard).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type net from 'node:net';
import { after, before, describe, mock, test } from 'node:test';

import { initializeLogger, llm, voice } from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import * as xai from '@livekit/agents-plugin-xai';
import { AudioFrame } from '@livekit/rtc-node';
import { WebSocketServer } from 'ws';

import { createAgentAudio, openingAfterFailover } from '../src/agent-audio.js';
import { createCallerAudio } from '../src/caller-audio.js';
import { grokModelOptions } from '../src/grok-connection.js';
import { runPrerenderedOpenerStep } from '../src/opener-gate.js';
import { pcmToFrameStream } from '../src/greeting-player.js';
import { createProviderFailover, installCloseGate, type ProviderFailover } from '../src/provider-fallback.js';
import type { RealtimeProvider } from '../src/realtime-provider.js';
import { createRefusalMessage } from '../src/refusal-message.js';
import { withSessionHook } from '../src/session-hook.js';
import { ENGINE_START_MS, createStartDeadline, engineConnOptions } from '../src/start-deadline.js';
import { createStandby, withStandby } from '../src/standby.js';

initializeLogger({ pretty: false, level: 'silent' });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const FRAME = 480; // 20 ms at 24 kHz
type Name = 'openai' | 'xai';

interface Engine {
  /** Before the connection is accepted. */
  delay?: number;
  refuse?: number;
  /** Before each answer; 'never': connected and mute. */
  answerAfter?: number | 'never';
  tool?: boolean;
}
interface Conn {
  types: string[];
  /** Number and loudness of each microphone frame received, in order. */
  frames: Array<{ n: number; loud: boolean }>;
  replies: number;
}

const cleanups: Array<() => void> = [];
after(() => cleanups.forEach((f) => f()));

/** A turn: 60 ms of sound, then 500 ms of quiet. Answers each turn by itself, and each request. */
async function service(e: Engine) {
  const http = createServer();
  const wss = new WebSocketServer({ noServer: true });
  const conns: Conn[] = [];
  const sockets = new Set<net.Socket>();
  let toolSent = false;
  http.on('connection', (s) => (sockets.add(s), s.on('close', () => sockets.delete(s)), s.on('error', () => {})));
  http.on('upgrade', (req, socket, head) => {
    socket.on('end', () => socket.destroy());
    setTimeout(() => {
      if (socket.destroyed) return;
      if (e.refuse) return void socket.end(`HTTP/1.1 ${e.refuse} No\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      wss.handleUpgrade(req, socket as net.Socket, head, (ws) => {
        const conn: Conn = { types: [], frames: [], replies: 0 };
        conns.push(conn);
        const send = (type: string, o: object = {}) => ws.readyState === 1 && ws.send(JSON.stringify({ type, event_id: 'e', ...o }));
        let answering: ReturnType<typeof setTimeout> | undefined;
        let k = 0;
        const answer = (metadata: unknown = null) => {
          clearTimeout(answering);
          if (e.answerAfter === 'never') return;
          answering = setTimeout(() => {
            const id = `r${++k}`;
            send('response.created', { response: { id, status: 'in_progress', output: [], metadata } });
            if (e.tool && !toolSent) {
              toolSent = true;
              const item = { id: 'f', type: 'function_call', call_id: 'c', name: 'note', arguments: '{}', status: 'completed' };
              send('response.output_item.added', { response_id: id, output_index: 0, item: { ...item, arguments: '' } });
              send('conversation.item.added', { previous_item_id: null, item });
              send('response.output_item.done', { response_id: id, output_index: 0, item });
              return void send('response.done', { response: { id, status: 'completed', output: [item], usage: null } });
            }
            conn.replies++;
            const at = { response_id: id, item_id: `i${k}`, output_index: 0, content_index: 0 };
            const item = { id: `i${k}`, type: 'message', role: 'assistant', content: [] };
            send('response.output_item.added', { response_id: id, output_index: 0, item });
            send('conversation.item.added', { previous_item_id: null, item });
            send('response.content_part.added', { ...at, part: { type: 'audio', transcript: '' } });
            send('response.output_audio.delta', { ...at, delta: Buffer.alloc(9_600).toString('base64') });
            send('response.output_audio.done', at);
            send('response.output_item.done', { response_id: id, output_index: 0, item: { ...item, status: 'completed' } });
            send('response.done', { response: { id, status: 'completed', output: [], usage: null } });
          }, e.answerAfter ?? 100);
        };
        let loud = 0;
        let quiet = 0;
        let talking = false;
        let turns = 0;
        const hear = (pcm: Buffer) => {
          for (let i = 0; i + 2 * FRAME <= pcm.length; i += 2 * FRAME) {
            const f = { n: pcm.readInt16LE(i), loud: pcm.readInt16LE(i + 2) > 0 };
            conn.frames.push(f);
            if (f.loud) (loud += 20), (quiet = 0);
            else (quiet += 20), talking || (loud = 0);
            if (!talking && loud >= 60) {
              talking = true;
              clearTimeout(answering);
              send('input_audio_buffer.speech_started', { audio_start_ms: 0, item_id: `u${++turns}` });
            } else if (talking && quiet >= 500) {
              talking = false;
              loud = 0;
              send('input_audio_buffer.speech_stopped', { audio_end_ms: 0, item_id: `u${turns}` });
              answer();
            }
          }
        };
        let rest = Buffer.alloc(0);
        ws.on('error', () => {});
        send('session.created', { session: {} });
        ws.on('message', (raw) => {
          const ev = JSON.parse(raw.toString());
          if (ev.type === 'input_audio_buffer.append') {
            rest = Buffer.concat([rest, Buffer.from(ev.audio, 'base64')]);
            const whole = rest.length - (rest.length % (2 * FRAME));
            hear(rest.subarray(0, whole));
            rest = rest.subarray(whole);
            return;
          }
          conn.types.push(ev.type);
          if (ev.type === 'session.update') send('session.updated', { session: ev.session });
          if (ev.type === 'conversation.item.create') send('conversation.item.added', { previous_item_id: null, item: ev.item });
          if (ev.type === 'response.create') answer(ev.response?.metadata);
        });
      });
    }, e.delay ?? 0);
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  const close = () => {
    for (const s of sockets) s.destroy();
    http.close();
  };
  cleanups.push(close);
  return { url: `ws://127.0.0.1:${(http.address() as net.AddressInfo).port}/v1`, conns, open: () => wss.clients.size, close };
}

/** Real time, as a call: a frame each 20 ms, none while the input is off. */
class Microphone extends voice.AudioInput {
  private on = true;
  private timer: ReturnType<typeof setInterval>;
  /** Frames said (loud), and the first one of any kind once the greeting had ended. */
  readonly said: number[] = [];
  constructor(loudAt: (ms: number) => boolean) {
    super();
    const t0 = Date.now();
    let n = 0;
    let out!: ReadableStreamDefaultController<AudioFrame>;
    (this as unknown as { multiStream: { addInputStream(s: unknown): void } }).multiStream.addInputStream(new ReadableStream<AudioFrame>({ start: (c) => void (out = c) }));
    this.timer = setInterval(() => {
      while (n * 20 <= Date.now() - t0) {
        const data = new Int16Array(FRAME);
        data[0] = n;
        const loud = loudAt(n * 20);
        data[1] = loud ? 1 : 0;
        if (this.on) {
          out.enqueue(new AudioFrame(data, 24_000, 1, FRAME));
          if (loud) this.said.push(n);
        }
        n++;
      }
    }, 10);
  }
  override setAttached(on: boolean) {
    this.on = on;
  }
  off() {
    clearInterval(this.timer);
  }
}
class Speaker extends voice.AudioOutput {
  private ms = 0;
  private t0 = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor() {
    super(24_000);
  }
  override async captureFrame(frame: AudioFrame) {
    await super.captureFrame(frame);
    if (!this.ms) this.onPlaybackStarted((this.t0 = Date.now()));
    this.ms += (frame.samplesPerChannel / frame.sampleRate) * 1000;
  }
  private finish(interrupted: boolean) {
    clearTimeout(this.timer);
    if (!this.ms) return;
    const playbackPosition = Math.min(this.ms, Date.now() - this.t0) / 1000;
    this.ms = 0;
    this.onPlaybackFinished({ playbackPosition, interrupted });
  }
  override flush() {
    super.flush();
    if (this.ms) this.timer = setTimeout(() => this.finish(false), Math.max(0, this.t0 + this.ms - Date.now()));
  }
  override clearBuffer() {
    this.finish(true);
  }
}

/** One call, wired as agent.ts wires it. `say`: when the caller speaks, [from, to] in ms. */
async function call(o: { first?: Name; a: Engine; b: Engine; greetingMs?: number; say?: Array<[number, number]>; toolMs?: number; silenceAt?: number; untilMs: number }) {
  const first = o.first ?? 'openai';
  const second: Name = first === 'openai' ? 'xai' : 'openai';
  const greetingMs = o.greetingMs ?? 5_200;
  const [a, b] = [await service(o.a), await service(o.b)];
  const url = { [first]: a.url, [second]: b.url } as Record<Name, string>;
  const t0 = Date.now();
  const at = () => Date.now() - t0;
  const steps: string[] = [];
  const times: Record<string, number> = {};
  const mark = (s: string) => (steps.push(s), (times[s] ??= at()));
  const audio = createAgentAudio();
  const standby = createStandby(() => {});
  let failover: ProviderFailover | null = null;
  const deadline = createStartDeadline({
    engineSpoke: audio.engineSpoke,
    canMove: () => failover?.eligible() ?? false,
    standby,
    other: () => failover?.prepare() ?? null,
    wayBack: () => failover?.wayBack() ?? null,
    greeted: audio.heard,
    log: () => {},
    connectLog: () => {},
  });
  const OpenaiModel = withSessionHook(withStandby(openai.realtime, 'openai', standby), (s) => deadline.watch(s, 'openai'));
  const GrokModel = withSessionHook(withStandby(xai.realtime, 'xai', standby), (s) => deadline.watch(s, 'xai'));
  const build = (p: RealtimeProvider): unknown =>
    p === 'xai'
      ? new GrokModel(grokModelOptions({ model: 'grok-mock', voice: 'rex', apiKey: 'test' } as never, { reasoningEffort: 'none' }, 'rex', url.xai) as never)
      : new OpenaiModel({ apiKey: 'test', model: 'mock', baseURL: url.openai, voice: 'cedar', connOptions: engineConnOptions() } as never);
  const model = build(first);
  const session = new voice.AgentSession({ llm: model as never });
  const mic = new Microphone((ms) => (o.say ?? []).some(([from, to]) => ms >= from && ms < to));
  session.output.audio = new Speaker() as never;
  session.input.audio = mic as never;
  let toolRuns = 0;
  const tools = {
    note: llm.tool({ description: 'mock', parameters: { type: 'object', properties: {} } as never, execute: async () => (toolRuns++, await sleep(o.toolMs ?? 0), 'noted') }),
  };
  class MockAgent extends voice.Agent {
    override async onEnter() {
      const superseded = () => this.session.currentAgent !== this;
      if (failover!.fallbackStarted()) {
        const opening = deadline.opening() ?? openingAfterFailover(audio.sinceOpenerMs());
        if (opening === 'listen') return deadline.listening();
        if (opening === 'resume') {
          mark('resume');
          await this.session.generateReply({ instructions: 'mock' });
          return;
        }
      }
      const step = deadline.mayReturn()
        ? 'model'
        : await runPrerenderedOpenerStep({
            provider: () => failover!.provider(),
            clientAgentVoice: false,
            openerPromise: Promise.resolve({ pcm: Buffer.alloc(48 * greetingMs), sampleRate: 24_000, text: 'Mock greeting.' }),
            superseded,
            session: this.session,
            toAudio: pcmToFrameStream,
            onOpener: (s) => (s === 'started' ? (mark('recorded'), audio.openerStarted()) : (mark('recorded ends'), audio.openerEnded())),
            onPlayError: () => {},
          });
      if (step !== 'model' || superseded()) return;
      await this.session.generateReply({ instructions: 'mock' });
    }
  }
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await session.close();
  };
  let ready = false;
  let pending: (() => void) | null = null;
  failover = createProviderFailover<unknown>({
    initialProvider: first,
    initialModel: model,
    env: { OPENAI_API_KEY: 'test', XAI_API_KEY: 'test' },
    gateInstalled: installCloseGate(session, (e) => failover?.shouldDropError(e) ?? false),
    hasAgentAudio: audio.engineSpoke,
    buildModel: build,
    buildFirstModel: () => build(first),
    mayMove: deadline.mayMove,
    standby,
    swapModel: (m, provider) => {
      mark(`swap:${provider}`);
      const swap = () => {
        if (!audio.openerPlaying()) {
          try {
            session.interrupt({ force: true });
          } catch {
            // nothing to interrupt
          }
        }
        session.updateAgent(new MockAgent({ instructions: 'mock', tools, llm: m as never }));
      };
      if (ready) swap();
      else pending = swap;
    },
    makeRefusalMessage: (provider) =>
      createRefusalMessage({ provider, primaryLanguage: 'fr', hasAgentAudio: audio.heard, nothingToSay: () => closed, load: () => ({ pcm: Buffer.alloc(480), durationSec: 0.01 }), play: async () => void mark('sentence'), hangup: close, remoteLog: () => {}, log: () => {} }),
    makeRefusalReporter: () => () => true,
    remoteLog: () => {},
    log: () => {},
  });
  session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
    if (ev.newState === 'speaking') {
      const recorded = audio.openerPlaying();
      audio.speaking();
      if (!recorded) mark(`heard:${failover!.provider()}`);
    }
    if (audio.engineSpoke()) standby.spoke(failover!.provider());
  });
  session.on(voice.AgentSessionEventTypes.Error, (ev) => failover!.onSessionError(ev));
  await session.start({ agent: new MockAgent({ instructions: 'mock', tools }), record: false });
  ready = true;
  (pending as (() => void) | null)?.();
  const silence = o.silenceAt && setTimeout(() => failover!.onFatalError(failover!.provider(), { message: 'mock' }), o.silenceAt - at());
  await sleep(o.untilMs - at());
  if (silence) clearTimeout(silence);
  mic.off();
  const open = [a.open(), b.open()];
  await Promise.race([close(), sleep(3_000)]);
  deadline.stop();
  await sleep(200);
  assert.deepEqual([a.open(), b.open()], [0, 0], 'no connection left');
  a.close();
  b.close();
  return { steps, times, a: a.conns, b: b.conns, open, mic, toolRuns };
}
const near = (ms: number | undefined, from: number, to: number, what: string) => assert.ok(ms !== undefined && ms >= from && ms < to, `${what}: ${ms} ms, expected ${from} to ${to}`);
/** Every frame, in order, none missing, none twice; every loud one among them. */
const whole = (conn: Conn, said: number[], what = 'the first engine has every word') => {
  const got = conn.frames.map((f) => f.n);
  assert.deepEqual(got, got.map((_, i) => got[0]! + i), 'no gap, no repeat');
  assert.deepEqual(conn.frames.filter((f) => f.loud).map((f) => f.n), said, what);
};
const MUTE: Engine = { answerAfter: 'never' };
const GREETED = ['recorded', 'swap:xai', 'recorded ends'];

const cases: Array<[string, () => Promise<void>]> = [
  ['the caller waits, then asks: already back on the first engine, answered once', async () => {
    const c = await call({ a: { delay: 6_000 }, b: MUTE, say: [[8_000, 9_000]], untilMs: 11_500 });
    assert.deepEqual(c.steps, [...GREETED, 'swap:openai', 'heard:openai']);
    near(c.times['swap:openai'], 5_900, 6_500, 'back');
    whole(c.a[0]!, c.mic.said);
    assert.equal(c.a[0]!.replies, 1);
    assert.ok(!c.a[0]!.types.includes('response.create'), 'nothing is asked again');
    assert.deepEqual(c.open, [1, 0]);
  }],
  ['the caller is speaking when the first engine opens: it has the first word', async () => {
    const c = await call({ a: { delay: 6_000 }, b: MUTE, say: [[5_500, 7_500]], untilMs: 10_000 });
    assert.deepEqual(c.steps, [...GREETED, 'swap:openai', 'heard:openai']);
    near(c.times['swap:openai'], 5_900, 6_500, 'back');
    whole(c.a[0]!, c.mic.said);
    assert.equal(c.a[0]!.replies, 1);
  }],
  ['the question has ended before the first engine opens: back 4.5 s after its end, answered once', async () => {
    const c = await call({ a: { delay: 7_500 }, b: MUTE, say: [[5_400, 6_400]], untilMs: 13_500 });
    assert.deepEqual(c.steps, [...GREETED, 'swap:openai', 'heard:openai']);
    near(c.times['swap:openai'], 6_900 + ENGINE_START_MS - 100, 6_900 + ENGINE_START_MS + 500, 'back');
    whole(c.a[0]!, c.mic.said);
    assert.equal(c.a[0]!.replies, 1);
    assert.ok(!c.a[0]!.types.includes('response.create'));
  }],
  ['words said just after the greeting, before the second engine listens: the first engine has them', async () => {
    const c = await call({ greetingMs: 4_000, a: { delay: 6_000 }, b: MUTE, say: [[4_150, 5_500]], untilMs: 13_500 });
    assert.deepEqual(c.steps, ['recorded', 'recorded ends', 'swap:xai', 'swap:openai', 'heard:openai']);
    assert.ok(c.b[0]!.frames.filter((f) => f.loud).length < c.mic.said.length, 'presence: the second engine missed the beginning');
    whole(c.a[0]!, c.mic.said);
    assert.equal(c.a[0]!.replies, 1);
  }],
  ['the caller speaks over the greeting, then asks again: that question whole, answered once', async () => {
    const c = await call({ a: { delay: 6_600 }, b: MUTE, say: [[2_000, 5_600], [13_000, 14_000]], untilMs: 16_000 });
    assert.deepEqual(c.steps.slice(0, 5), [...GREETED, 'swap:openai', 'heard:openai']);
    near(c.times['swap:openai'], 10_400, 11_200, 'back');
    whole(c.a[0]!, c.mic.said);
    assert.equal(c.a[0]!.replies, 2, 'one for the last words, one for the question');
  }],
  ['the same, and the question comes while the call waits: it is let finish, answered once', async () => {
    const c = await call({ a: { delay: 6_600 }, b: MUTE, say: [[2_000, 5_600], [8_000, 11_500]], untilMs: 18_500 });
    near(c.times['swap:openai'], 12_000 + ENGINE_START_MS - 100, 12_000 + ENGINE_START_MS + 500, 'back');
    whole(c.a[0]!, c.mic.said);
    assert.equal(c.a[0]!.replies, 1);
  }],
  ['a noise too short for a turn: back at once, nobody says a thing', async () => {
    const c = await call({ a: { delay: 6_000 }, b: MUTE, say: [[5_400, 5_440]], untilMs: 9_000 });
    assert.deepEqual(c.steps, [...GREETED, 'swap:openai']);
    whole(c.a[0]!, c.mic.said);
  }],
  ['the first engine never opens: nothing changes', async () => {
    const c = await call({ a: { delay: 60_000 }, b: MUTE, say: [[5_400, 6_400]], untilMs: 13_000 });
    assert.deepEqual(c.steps, GREETED);
    assert.deepEqual(c.open, [0, 1]);
  }],
  ['the second engine answers 4 s after the question: it stays, one voice', async () => {
    const c = await call({ a: { delay: 7_500 }, b: { answerAfter: 4_000 }, say: [[5_400, 6_400]], untilMs: 13_000 });
    assert.deepEqual(c.steps, [...GREETED, 'heard:xai']);
    assert.equal(c.b[0]!.replies, 1);
    assert.ok(c.a.every((x) => x.types.length === 0 && x.frames.length === 0), 'the other one was sent nothing');
    assert.deepEqual(c.open, [0, 1]);
  }],
  ['the second engine has begun a tool: it stays, the tool runs once', async () => {
    const c = await call({ a: { delay: 7_500 }, b: { tool: true, answerAfter: 1_000 }, toolMs: 4_500, say: [[5_400, 6_400]], untilMs: 15_000 });
    assert.deepEqual(c.steps, [...GREETED, 'heard:xai']);
    assert.equal(c.toolRuns, 1);
  }],
  ['back on the first engine, mute too: no other move, the sentence', async () => {
    const c = await call({ a: { delay: 6_000, answerAfter: 'never' }, b: MUTE, say: [[8_000, 9_000]], silenceAt: 13_000, untilMs: 14_000 });
    assert.deepEqual(c.steps, [...GREETED, 'swap:openai', 'sentence']);
  }],
  ['the caller hangs up while the second engine listens: nothing moves', async () => {
    const c = await call({ a: { delay: 7_000 }, b: MUTE, untilMs: 6_000 });
    await sleep(2_000);
    assert.deepEqual(c.steps, GREETED);
  }],
  ['late after the greeting: the second engine is asked to speak, its own clock alone counts', async () => {
    const c = await call({ greetingMs: 1_500, a: { delay: 6_000 }, b: MUTE, untilMs: 11_000 });
    assert.deepEqual(c.steps, ['recorded', 'recorded ends', 'swap:xai', 'resume', 'swap:openai', 'resume', 'heard:openai']);
    near(c.times['swap:openai'], 2 * ENGINE_START_MS - 50, 2 * ENGINE_START_MS + 500, 'back, once');
    assert.equal(c.a[0]!.replies, 1);
  }],
  ['Grok first, OpenAI mute: no recorded greeting, one voice', async () => {
    const c = await call({ first: 'xai', a: { delay: 6_000 }, b: MUTE, untilMs: 11_000 });
    assert.deepEqual(c.steps, ['swap:openai', 'swap:xai', 'heard:xai']);
    assert.equal(c.a[0]!.replies, 1);
  }],
  ['Grok first, OpenAI normal: it greets by itself, once', async () => {
    const c = await call({ first: 'xai', a: { delay: 6_000 }, b: {}, untilMs: 8_000 });
    assert.deepEqual(c.steps, ['swap:openai', 'heard:openai']);
    assert.equal(c.b[0]!.replies, 1);
  }],
  ['Grok refused, no way back: the recorded greeting, as before', async () => {
    const c = await call({ first: 'xai', a: { refuse: 401 }, b: {}, greetingMs: 1_000, untilMs: 3_000 });
    assert.deepEqual(c.steps, ['swap:openai', 'recorded', 'recorded ends']);
  }],
  ['a normal call: nothing is kept, nothing moves', async () => {
    const c = await call({ a: {}, b: {}, greetingMs: 1_000, say: [[1_500, 2_500]], untilMs: 5_000 });
    assert.deepEqual(c.steps, ['recorded', 'recorded ends', 'heard:openai']);
    whole(c.a[0]!, c.mic.said);
    assert.equal(c.b.length, 0);
  }],
];
describe('real calls', { concurrency: 6 }, () => {
  before(async () => void (await call({ a: {}, b: {}, greetingMs: 100, untilMs: 1_500 }))); // the first call of a process starts late
  for (const [name, run] of cases) test(name, run);
});

// ── 2. The decisions ──────────────────────────────────────────────────────
const frame = (n: number, ms = 1_000) => ({ n, samplesPerChannel: 24 * ms, sampleRate: 24_000 });
type F = ReturnType<typeof frame>;
const fakeSession = () => {
  const got: number[] = [];
  return { got, session: { pushAudio: (f: unknown) => void got.push((f as F).n) } };
};

test('the audio kept: in order across sessions, once, at most the limit, and the session always gets its own', () => {
  const [a, b, c] = [fakeSession(), fakeSession(), fakeSession()];
  const k = createCallerAudio(3_000);
  k.keepFrom(a.session);
  a.session.pushAudio(frame(1));
  k.keepFrom(b.session);
  b.session.pushAudio(frame(2));
  assert.equal(k.giveTo(c.session, false), true);
  assert.deepEqual([a.got, b.got, c.got], [[1], [2], [1, 2]]);
  b.session.pushAudio(frame(3));
  assert.equal(k.giveTo(c.session, true), false, 'handed over: nothing is kept any more');
  assert.deepEqual([b.got, c.got], [[2, 3], [1, 2]]);

  const long = () => {
    const from = fakeSession();
    const to = fakeSession();
    const kept = createCallerAudio(3_000);
    kept.keepFrom(from.session);
    for (let i = 1; i <= 5; i++) from.session.pushAudio(frame(i));
    return { kept, to };
  };
  let l = long();
  assert.equal(l.kept.giveTo(l.to.session, false), false, 'the beginning is lost');
  assert.deepEqual(l.to.got, []);
  l = long();
  assert.equal(l.kept.giveTo(l.to.session, true), false);
  assert.deepEqual(l.to.got, [3, 4, 5], 'no turn has ended: what follows is still of use');
  l = long();
  l.kept.drop();
  assert.equal(l.kept.giveTo(l.to.session, true), false);
  assert.deepEqual(l.to.got, []);

  const odd = fakeSession();
  const broken = createCallerAudio();
  broken.keepFrom(odd.session);
  odd.session.pushAudio({ n: 9, get sampleRate(): number { throw new Error('mock'); } } as never);
  assert.deepEqual(odd.got, [9], 'a fault of ours never takes the audio from the session');
  const none = {};
  broken.keepFrom(none as never);
  assert.ok(!('pushAudio' in none), 'a session without this method is left as it is');
});

/** A slow first engine, then a second one that listens. */
function clock(o: { open?: boolean; waits?: boolean; greeted?: boolean; back?: () => string | null; first?: string } = {}) {
  const s = { open: o.open ?? true, spoke: false, moves: 0, errors: 0, opened: () => {} };
  const callerAudio = createCallerAudio();
  const first = o.first ?? 'openai';
  const back = o.back ?? (() => (s.moves === 1 ? first : null));
  const standby = {
    ...createStandby(() => {}),
    waits: () => o.waits ?? true,
    isOpen: () => s.open,
    whenOpen: (_e: string, then: () => void) => (s.open ? then() : void (s.opened = then)),
  };
  const d = createStartDeadline({ canMove: () => false, engineSpoke: () => s.spoke, wayBack: back, greeted: () => o.greeted ?? true, callerAudio, standby, log: () => {}, connectLog: () => {} });
  const session = (engine: string) => {
    const got: number[] = [];
    const sess = Object.assign(new EventEmitter(), { got, pushAudio: (f: unknown) => void got.push((f as F).n) });
    sess.on('error', () => s.errors++);
    d.watch(sess, engine);
    return sess;
  };
  const a = session(first);
  a.pushAudio(frame(1));
  s.moves = 1;
  const b = session('xai');
  const say = (type: string, more = {}) => b.emit('openai_server_event_received', { type, ...more });
  say('session.created');
  b.pushAudio(frame(2));
  return { s, d, b, say, session, callerAudio };
}

test('the engine that listens: when it is left, and when it is not', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const tick = (ms: number) => mock.timers.tick(ms);
    const started = 'input_audio_buffer.speech_started';
    const stopped = 'input_audio_buffer.speech_stopped';
    let c = clock();
    tick(60_000);
    assert.equal(c.s.errors, 0, 'not told to listen: nothing');
    c.d.listening();
    assert.equal(c.s.errors, 0, 'never inside the session that starts');
    tick(1);
    assert.equal(c.s.errors, 1, 'no turn has ended: at once');
    c.d.listening();
    tick(60_000);
    assert.equal(c.s.errors, 1, 'once');

    c = clock();
    c.say(started), c.d.listening(), tick(1);
    assert.equal(c.s.errors, 1, 'in the middle of the first words: at once');

    c = clock();
    c.say(started), c.say(stopped), c.d.listening(), tick(ENGINE_START_MS - 1);
    assert.equal(c.s.errors, 0);
    tick(1);
    assert.equal(c.s.errors, 1, 'the time of an answer');

    c = clock();
    c.say(started), c.say(stopped), c.d.listening(), tick(2_000), c.say(started), tick(60_000);
    assert.equal(c.s.errors, 0, 'the caller speaks again');
    c.say(stopped), tick(ENGINE_START_MS);
    assert.equal(c.s.errors, 1);

    c = clock({ open: false });
    c.d.listening(), tick(60_000);
    assert.equal(c.s.errors, 0, 'not open');
    c.say(started), c.say(stopped), tick(2_000), (c.s.open = true), c.s.opened(), tick(ENGINE_START_MS - 2_001);
    assert.equal(c.s.errors, 0, 'opened later: still the time of an answer');
    tick(1);
    assert.equal(c.s.errors, 1);

    for (const [what, act] of [
      ['a sound', (x) => x.say('response.output_audio.delta')],
      ['a tool', (x) => x.say('response.output_item.added', { item: { type: 'function_call' } })],
      ['heard', (x) => (x.s.spoke = true)],
      ['the end of the call', (x) => x.d.stop()],
      ['the first engine is gone', (x) => (x.s.open = false)],
      ['no way back any more', (x) => (x.s.moves = 2)],
    ] as Array<[string, (x: ReturnType<typeof clock>) => void]>) {
      const x = clock();
      x.say(started), x.say(stopped), x.d.listening(), tick(2_000), act(x), tick(60_000);
      assert.equal(x.s.errors, 0, what);
    }

    c = clock({ open: false });
    c.say(started), c.say(stopped), c.d.listening(), tick(1_000), c.say(started);
    (c.s.open = true), c.s.opened(), tick(60_000);
    assert.equal(c.s.errors, 0, 'opened while the caller speaks again');
    c.say(stopped), tick(ENGINE_START_MS);
    assert.equal(c.s.errors, 1);

    // Asked to speak meanwhile: the other clock, alone, from the request.
    c = clock();
    c.say(started), c.say(stopped), c.d.listening(), tick(2_000);
    c.b.emit('openai_client_event_queued', { type: 'response.create' });
    tick(ENGINE_START_MS - 1);
    assert.equal(c.s.errors, 0);
    tick(60_000);
    assert.equal(c.s.errors, 1);
    c.s.moves = 2;
    const back = c.session('openai');
    assert.deepEqual(back.got, [], 'its usual opening, no audio before it');
    assert.equal(c.d.opening(), null);
  } finally {
    mock.timers.reset();
  }
});

test('the return: the audio and how the first engine opens', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const back = (o: Parameters<typeof clock>[0], during: (c: ReturnType<typeof clock>) => void) => {
      const c = clock(o);
      during(c);
      c.d.listening();
      mock.timers.tick(ENGINE_START_MS);
      c.s.moves = 2;
      const got = c.session(o?.first ?? 'openai').got;
      return [got.length > 3 ? `${got[0]}..${got.at(-1)}` : got.join(), c.d.opening()];
    };
    const turn = (c: ReturnType<typeof clock>) => (c.say('input_audio_buffer.speech_started'), c.say('input_audio_buffer.speech_stopped'));
    const long = (c: ReturnType<typeof clock>) => {
      for (let i = 3; i <= 40; i++) c.b.pushAudio(frame(i));
    };
    assert.deepEqual(back({}, () => {}), ['1,2', 'listen']);
    assert.deepEqual(back({}, turn), ['1,2', 'listen']);
    assert.deepEqual(back({}, (c) => (turn(c), long(c))), ['', 'resume'], 'the question is no longer whole: it is asked again');
    assert.deepEqual(back({}, long), ['11..40', 'listen'], '30 s at most');
    assert.deepEqual(back({ greeted: false }, turn), ['', 'resume'], 'nothing kept');
    const c = clock();
    c.b.emit('error', {});
    c.s.moves = 2;
    assert.deepEqual([c.session('openai').got, c.d.opening()], [[], null], 'back for another reason: as before');

    // Kept only while of use.
    for (const [what, act] of [
      ['a sound', (x) => x.say('response.output_audio.delta')],
      ['a tool', (x) => x.say('response.output_item.added', { item: { type: 'function_call' } })],
      ['asked to speak', (x) => x.b.emit('openai_client_event_queued', { type: 'response.create' })],
      ['the end of the call', (x) => x.d.stop()],
    ] as Array<[string, (x: ReturnType<typeof clock>) => void]>) {
      const x = clock();
      x.d.listening();
      assert.equal(x.callerAudio.keeping(), true, 'presence');
      act(x);
      assert.equal(x.callerAudio.keeping(), false, what);
    }
    const callerAudio = createCallerAudio();
    const d = createStartDeadline({ canMove: () => true, engineSpoke: () => false, wayBack: () => null, callerAudio, log: () => {}, connectLog: () => {} });
    const only = Object.assign(new EventEmitter(), { pushAudio: () => {} });
    d.watch(only, 'openai');
    assert.equal(callerAudio.keeping(), true, 'presence');
    only.emit('openai_server_event_received', { type: 'session.created' });
    assert.equal(callerAudio.keeping(), false, 'a normal call: nothing once it is connected');
    d.watch(Object.assign(new EventEmitter(), { pushAudio: () => {} }), 'xai');
    assert.equal(callerAudio.keeping(), false);
  } finally {
    mock.timers.reset();
  }
});

test('while the call may go back, the second engine greets by itself; else the recorded greeting, as before', () => {
  assert.equal(clock().d.mayReturn(), 'openai');
  assert.equal(clock({ waits: false }).d.mayReturn(), null, 'no connection of the first engine');
  assert.equal(clock({ back: () => null }).d.mayReturn(), null);
  let broken = false;
  const c = clock({ back: () => { if (broken) throw new Error('mock'); return 'openai'; } });
  broken = true;
  assert.equal(c.d.mayReturn(), null);
  assert.doesNotThrow(() => c.d.listening());
});

test('a connection waits: opening or open, not failed, not closed, not absent', async () => {
  const h = createStandby(() => {});
  assert.equal(h.waits('openai'), false);
  let open!: (s: never) => void;
  h.start('openai', () => new Promise((r) => (open = r)), () => {});
  assert.equal(h.waits('openai'), true);
  const socket = { readyState: 1, pause() {}, resume() {}, terminate() {} };
  open(socket as never);
  await sleep(5);
  assert.equal(h.waits('openai'), true);
  socket.readyState = 3;
  assert.equal(h.waits('openai'), false);
  const failed = createStandby(() => {});
  failed.start('openai', () => Promise.reject(Object.assign(new Error('mock'), { retryable: false })), () => {});
  await sleep(5);
  assert.equal(failed.waits('openai'), false);
});

// ── 3. Wiring ─────────────────────────────────────────────────────────────
test('agent.ts wires it', () => {
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  assert.match(src, /greeted: agentAudio\.heard,/);
  assert.match(src, /const opening = startDeadline\.opening\(\) \?\? openingAfterFailover\(agentAudio\.sinceOpenerMs\(\)\);\n\s+if \(opening === 'listen'\) return startDeadline\.listening\(\);/);
  assert.match(src, /const openerStep = startDeadline\.mayReturn\(\) \? 'model' : await runPrerenderedOpenerStep\(\{/);
});
