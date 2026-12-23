// Gemini Live: a tool's result always reaches the model (src/gemini-tool-result.ts).
// The REAL plugin session and the REAL AgentSession; only Google's socket and
// the loudspeaker are fakes. No network, no key, mock data only.
//   1. The model's own turn goes on after the tool call: without the guard the
//      result is lost, with it exactly one final function response goes out.
//   2. A slow tool (side effect, 800 ms, deaf to the abort signal).
//   3. Real interruptions cut the agent as before; a tool that was running
//      still reports its result, silently.
//   4. end_call: the goodbye is no longer cut; agent.ts hangs up after it.
//   5. Drift: plugin version and private pieces pinned; a missing piece leaves
//      the session untouched.
//   6. The other engines are untouched.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { GoogleGenAI } from '@google/genai';
import { initializeLogger, llm, voice } from '@livekit/agents';
import { GPTLiveSession } from '@livekit/agents/llm/openai_realtime/gpt_live_model';
import * as google from '@livekit/agents-plugin-google';
import * as openai from '@livekit/agents-plugin-openai';
import * as xai from '@livekit/agents-plugin-xai';
import type { AudioFrame } from '@livekit/rtc-node';
import { z } from 'zod';

import { GEMINI_GUARD_PLUGIN_VERSION, installGeminiToolResultGuard, withLateToolResults } from '../src/gemini-tool-result.js';
import { withSessionHook } from '../src/session-hook.js';

globalThis.fetch = (async () => {
  throw new Error('no network in this test');
}) as never;
initializeLogger({ pretty: false, level: 'fatal' });

let groups = 0;
const ok = (m: string) => {
  groups++;
  console.log(`  ok - ${m}`);
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (what: string, cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(5);
  }
};

// ── Fakes: Google's socket, a loudspeaker playing in real time ───────────
type FnResponse = { id?: string; name?: string; response?: unknown; willContinue?: boolean; scheduling?: string };
let onmessage: ((m: unknown) => void) | undefined;
let sent: FnResponse[] = [];
const live = Object.getPrototypeOf(new GoogleGenAI({ apiKey: 'fake' }).live) as { connect: unknown };
live.connect = async (p: { callbacks: { onopen?: () => void; onmessage: (m: unknown) => void } }) => {
  onmessage = p.callbacks.onmessage;
  setTimeout(() => p.callbacks.onopen?.(), 0);
  setTimeout(() => p.callbacks.onmessage({ setupComplete: {} }), 1);
  return {
    sendClientContent() {},
    sendRealtimeInput() {},
    sendContextUpdate() {},
    sendToolResponse: (x: { functionResponses: FnResponse[] }) => void sent.push(...x.functionResponses),
    close() {},
  };
};

class Speaker extends voice.AudioOutput {
  private startedAt = 0;
  private dur = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor() {
    super(24000, undefined, { pause: false });
  }
  get playing() {
    return this.dur > 0;
  }
  override async captureFrame(f: AudioFrame) {
    await super.captureFrame(f);
    if (!this.dur) {
      this.startedAt = Date.now();
      this.onPlaybackStarted(this.startedAt);
    }
    this.dur += f.samplesPerChannel / f.sampleRate;
  }
  override flush() {
    super.flush();
    if (!this.dur || this.timer) return;
    this.timer = setTimeout(() => this.end(false), Math.max(0, this.startedAt + this.dur * 1000 - Date.now()));
  }
  private end(interrupted: boolean) {
    clearTimeout(this.timer);
    this.timer = undefined;
    const playbackPosition = interrupted ? Math.min(this.dur, (Date.now() - this.startedAt) / 1000) : this.dur;
    this.dur = 0;
    this.onPlaybackFinished({ playbackPosition, interrupted });
  }
  clearBuffer() {
    if (this.dur) this.end(true);
  }
}

// ── Server messages ──────────────────────────────────────────────────────
const speech = (text: string, ms: number) => ({
  serverContent: {
    outputTranscription: { text },
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: Buffer.alloc(48 * ms, 1).toString('base64') } }] },
  },
});
const toolCall = (id: string, name = 'lookup') => ({ toolCall: { functionCalls: [{ id, name, args: {} }] } });
const turnComplete = () => ({ serverContent: { generationComplete: true, turnComplete: true } });
const interrupted = () => ({ serverContent: { interrupted: true } });
const callerWords = (text: string) => ({ serverContent: { inputTranscription: { text } } });

// ── One call ─────────────────────────────────────────────────────────────
type Call = {
  server: (m: unknown) => void;
  said: { text: string; cut: boolean }[];
  states: string[];
  ran: string[];
  /** Side effects done, one entry per completed action. */
  done: string[];
  finals: () => FnResponse[];
  speaker: Speaker;
};
async function call(fix: boolean, toolMs: number, play: (c: Call) => Promise<void>, settleMs = 150): Promise<Call> {
  sent = [];
  onmessage = undefined;
  const ran: string[] = [];
  const done: string[] = [];
  const tool = (name: string, fails = false) =>
    llm.tool({
      description: 'mock',
      parameters: z.object({}),
      // Like the worker's own tools: the abort signal is not read.
      execute: async () => {
        ran.push(name);
        await sleep(toolMs);
        done.push(name);
        if (fails) throw new Error('private detail');
        return `result of ${name}`;
      },
    });
  // As in agent.ts: the wrapper installs the guard, the tool map is wrapped.
  let current: unknown = null;
  const Model = withSessionHook(google.realtime.RealtimeModel, (sess) => {
    current = sess;
    if (fix) assert.equal(installGeminiToolResultGuard(sess), true, 'installed on the real plugin session');
  });
  const tools = { lookup: tool('lookup'), second: tool('second'), slow: tool('slow'), broken: tool('broken', true), end_call: tool('end_call') };
  const session = new voice.AgentSession({
    llm: new Model({ model: 'gemini-4-live', apiKey: 'fake', inputAudioTranscription: {}, outputAudioTranscription: {} }),
  });
  const speaker = new Speaker();
  const said: Call['said'] = [];
  const states: string[] = [];
  session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => void states.push(ev.newState));
  session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
    const item = ev.item as { role?: string; textContent?: string; interrupted?: boolean };
    if (item.role === 'assistant') said.push({ text: item.textContent ?? '', cut: item.interrupted === true });
  });
  session.output.audio = speaker;
  await session.start({
    agent: new voice.Agent({ instructions: 'mock', tools: fix ? withLateToolResults(tools, () => current) : tools }),
    record: false,
  });
  await until('connected', () => onmessage !== undefined);
  await sleep(30);
  const c: Call = { server: (m) => onmessage!(m), said, states, ran, done, finals: () => sent.filter((r) => r.willContinue === false), speaker };
  try {
    await play(c);
    await sleep(settleMs);
    return c;
  } finally {
    await session.close();
  }
}

/** A waiting sentence, then the tool, still inside the model's turn. */
const waitAndCall = async (c: Call, name = 'lookup', ms = 300) => {
  c.server(speech('One moment, ', ms));
  await until('the sentence plays', () => c.speaker.playing);
  c.server(toolCall('c1', name));
  await until('tool started', () => c.ran.length === 1);
};

async function main() {
  // ── 1. The model's own turn goes on while the tool runs ────────────────
  const goesOn: Record<string, () => unknown[]> = {
    'the rest of the sentence': () => [speech('I am checking.', 200), turnComplete()],
    'turnComplete alone': () => [turnComplete()],
    'a second tool call': () => [toolCall('c2', 'second'), turnComplete()],
  };
  for (const [how, messages] of Object.entries(goesOn)) {
    // ── 2 is the same with the slow tool: 800 ms, a side effect.
    for (const [name, toolMs] of [['lookup', 80], ['slow', 800]] as const) {
      const wanted = how === 'a second tool call' ? ['c1', 'c2'] : ['c1'];
      const play = (fix: boolean) => async (c: Call) => {
        await waitAndCall(c, name);
        for (const m of messages()) c.server(m);
        // Without the fix a second tool call is never even run.
        await until('tools done', () => (fix ? c.done.length === wanted.length : c.done.includes(name)));
        if (fix) await until(`${how}: final response`, () => c.finals().length >= wanted.length);
        else await sleep(400);
      };
      const before = await call(false, toolMs, play(false));
      assert.ok(before.done.includes(name), 'control: the action was done');
      assert.ok(!before.finals().some((r) => r.id === 'c1'), `${how}: control: its result is never sent (the plugin still has the fault)`);

      const after = await call(true, toolMs, play(true), 300);
      assert.equal(after.done.filter((n) => n === name).length, 1, `${how}: the action is done once`);
      assert.deepEqual(after.finals().map((r) => r.id).sort(), wanted, `${how}: one final response per call`);
      assert.match(JSON.stringify(after.finals().find((r) => r.id === 'c1')?.response), new RegExp(`result of ${name}`));
      assert.ok(after.finals().every((r) => r.scheduling !== 'SILENT'), `${how}: the model is asked to answer`);
      assert.equal(after.said[0]?.cut, false, `${how}: the waiting sentence is not cut`);
      ok(`${name} (${toolMs} ms), then ${how}: lost without the fix, sent once with it`);
    }
  }

  // A tool that ended before the turn went on: its result was sent SILENT
  // (known to the model, never spoken); now it asks for an answer.
  {
    const play = async (c: Call) => {
      await waitAndCall(c);
      await until('tool done', () => c.done.length === 1);
      await sleep(20);
      c.server(turnComplete());
      await until('final response', () => c.finals().length === 1);
    };
    assert.equal((await call(false, 0, play)).finals()[0]?.scheduling, 'SILENT', 'control: silenced');
    assert.notEqual((await call(true, 0, play)).finals()[0]?.scheduling, 'SILENT');
    ok('a fast tool: its result was sent SILENT, now it asks for an answer');
  }

  // ── 3. Real interruptions, no tool: the same with and without the fix ──
  const cuts: Record<string, () => { first: unknown[]; then: unknown[] }> = {
    'server interruption during an answer': () => ({ first: [speech('A long answer', 1500)], then: [interrupted(), turnComplete()] }),
    'caller words after the answer was generated': () => ({ first: [speech('A long answer', 1500), turnComplete()], then: [callerWords('wait')] }),
    'the next answer starts over the previous one': () => ({ first: [speech('A long answer', 1500), turnComplete()], then: [speech('Next', 40)] }),
  };
  for (const [name, messages] of Object.entries(cuts)) {
    for (const fix of [false, true]) {
      const { first, then } = messages(); // fresh: the plugin edits what it receives
      const c = await call(fix, 0, async (c) => {
        for (const m of first) c.server(m);
        await until('playing', () => c.speaker.playing);
        for (const m of then) c.server(m);
        await until('cut', () => c.said.length === 1, 500);
      });
      assert.deepEqual(c.said[0], { text: 'A long answer', cut: true }, `${name} (fix ${fix})`);
    }
    ok(`cut at once, as before: ${name}`);
  }

  // Real interruption while the tool runs and the sentence plays: the agent
  // is cut at once; the action is done, so its result follows, once, SILENT.
  for (const [how, message] of [['server interruption', interrupted], ['caller words', () => callerWords('no, wait')]] as const) {
    for (const fix of [false, true]) {
      const c = await call(fix, 800, async (c) => {
        await waitAndCall(c, 'slow', 1500);
        c.server(message());
        await until('cut', () => !c.speaker.playing, 500);
        assert.equal(c.done.length, 0, 'cut before the tool ends');
        await until('tool done', () => c.done.length === 1);
      }, 300);
      assert.deepEqual(c.said, [{ text: 'One moment, ', cut: true }], `${how} (fix ${fix})`);
      assert.deepEqual(c.done, ['slow']);
      if (!fix) {
        assert.deepEqual(c.finals(), [], `${how}: control: done, and the model never told`);
        continue;
      }
      assert.equal(c.finals().length, 1, `${how}: sent once`);
      const [r] = c.finals();
      assert.deepEqual([r!.id, r!.name, r!.willContinue, r!.scheduling], ['c1', 'slow', false, 'SILENT']);
      assert.match(JSON.stringify(r!.response), /result of slow/);
      assert.ok(!c.speaker.playing, 'nothing spoken over the caller');
    }
    ok(`${how} while the tool runs: agent cut, result sent once and silently`);
  }
  {
    const c = await call(true, 60, async (c) => {
      await waitAndCall(c, 'broken', 1500);
      c.server(interrupted());
      await until('tool done', () => c.done.length === 1);
    });
    assert.deepEqual(c.finals().map((r) => r.response), [{ error: 'An internal error occurred' }]);
    ok('a tool that fails after an interruption: reported as failed, without its message');
  }

  // Sentence over, tool still running: the SDK keeps the tool, as before.
  for (const fix of [false, true]) {
    const c = await call(fix, 800, async (c) => {
      await waitAndCall(c, 'slow', 100);
      await until('sentence over', () => c.said.length === 1);
      c.server(callerWords('hello?'));
      c.server(turnComplete());
      await until('final response', () => c.finals().length === 1);
    }, 300);
    assert.deepEqual([c.done, c.finals().map((r) => r.id)], [['slow'], ['c1']], `fix ${fix}`);
  }
  ok('caller words after the sentence, tool running: result sent once, as before');

  // The rest of the sentence plays while the tool runs (only possible with the
  // fix): the server's interruption still cuts it.
  {
    const c = await call(true, 500, async (c) => {
      await waitAndCall(c, 'slow', 60);
      c.server(speech('I am checking.', 1500));
      await until('the rest plays', () => c.said.length === 1 && c.speaker.playing);
      c.server(interrupted());
      await until('cut', () => !c.speaker.playing, 400);
      c.server(turnComplete());
      await until('final response', () => c.finals().length === 1);
    }, 300);
    assert.deepEqual(c.said, [{ text: 'One moment, ', cut: false }, { text: 'I am checking.', cut: true }]);
    assert.equal(c.finals().length, 1);
    ok('interruption during the rest of the sentence: cut at once, result sent once');
  }

  // A real interruption ends the protection, while the call is still unanswered.
  {
    const c = await call(true, 1200, async (c) => {
      await waitAndCall(c, 'slow', 1500);
      c.server(interrupted());
      await until('cut', () => c.said.length === 1, 500);
      c.server(speech('A long answer', 1500));
      c.server(turnComplete());
      await until('playing', () => c.speaker.playing);
      c.server(speech('Next', 40));
      await until('cut again', () => c.said.length >= 2, 500);
      assert.equal(c.done.length, 0, 'still running');
    });
    assert.deepEqual(c.said[1], { text: 'A long answer', cut: true });
    ok('after a real interruption, later turns behave as before');
  }

  // ── 4. end_call ────────────────────────────────────────────────────────
  // agent.ts hangs up when the agent leaves "speaking". Before: for
  // "listening", at the false interruption (goodbye cut). Now the goodbye plays
  // to its end and the state is "thinking" (a tool result is on its way).
  {
    const play = async (c: Call) => {
      await waitAndCall(c, 'end_call', 400);
      c.server(turnComplete());
      await until('goodbye over', () => c.said.length === 1);
    };
    const leaves = (c: Call) => c.states[c.states.indexOf('speaking') + 1];
    const before = await call(false, 0, play);
    assert.deepEqual([before.said[0]!.cut, leaves(before)], [true, 'listening'], 'control');
    const after = await call(true, 0, play);
    assert.deepEqual([after.said[0]!.cut, leaves(after)], [false, 'thinking']);
    const agent = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
    assert.match(agent, /engine\.provider === 'gemini' && ev\.newState === 'thinking'/, 'end_call hangs up on that state, on Gemini only');
    ok('end_call: the goodbye is whole, and the hang-up still follows it');
  }

  // ── 5. Version drift ───────────────────────────────────────────────────
  {
    const plugin = new URL('../node_modules/@livekit/agents-plugin-google/', import.meta.url);
    const pkg = JSON.parse(readFileSync(new URL('package.json', plugin), 'utf8')) as { version: string };
    assert.equal(pkg.version, GEMINI_GUARD_PLUGIN_VERSION, 'plugin changed: re-read src/gemini-tool-result.ts against it, then move the pin');
    const src = readFileSync(new URL('dist/realtime/realtime_api.js', plugin), 'utf8');
    assert.match(src, /if \(this\.isNewGeneration\(response\)\) \{\s+this\.startNewGeneration\(\);/, 'the opening message is seen just before');
    assert.match(src, /\} else \{\s+this\.handleInputSpeechStarted\(\);\s+\}\s+this\.emit\("generation_created"/, 'startNewGeneration raises the event');
    assert.equal(src.match(/emit\("input_speech_started"/g)?.length, 1, 'one emitter');
    assert.equal(src.match(/this\.handleInputSpeechStarted\(\)/g)?.length, 3, 'three callers: two server interruptions, one new generation');
    ok('the plugin version and the private pieces are pinned');

    const whole = () => ({
      startNewGeneration() {},
      isNewGeneration: (_m?: unknown) => true,
      handleInputSpeechStarted() {},
      pendingToolCallIds: new Set<string>(),
    });
    const quiet = { log: () => {} };
    assert.equal(installGeminiToolResultGuard(whole(), quiet), true, 'control: a whole session is guarded');
    for (const piece of Object.keys(whole())) {
      const lines: string[] = [];
      const sess: Record<string, unknown> = { ...whole(), [piece]: undefined };
      const same = { ...sess };
      assert.equal(installGeminiToolResultGuard(sess, { log: (l) => lines.push(l) }), false, piece);
      assert.deepEqual(sess, same, `without ${piece}: the session is untouched`);
      assert.ok(lines.length === 1 && lines[0]!.includes(piece), 'one line, it names the missing piece');
    }
    for (const bad of [null, undefined, 1, Object.freeze(whole())]) assert.equal(installGeminiToolResultGuard(bad, quiet), false);

    // A piece that goes away later: the event goes through, nothing throws.
    let events = 0;
    const sess = { ...whole(), handleInputSpeechStarted: () => void events++ };
    sess.startNewGeneration = () => sess.handleInputSpeechStarted();
    installGeminiToolResultGuard(sess, quiet);
    sess.pendingToolCallIds.add('c1');
    sess.isNewGeneration({});
    sess.startNewGeneration();
    assert.equal(events, 0, 'control: held back while a tool runs');
    (sess as { pendingToolCallIds: unknown }).pendingToolCallIds = undefined;
    sess.startNewGeneration();
    assert.equal(events, 1);
    ok('a missing piece: the behaviour before the fix, with one log line');
  }

  // ── 6. The other engines ───────────────────────────────────────────────
  {
    for (const [name, Session] of [
      ['openai', openai.realtime.RealtimeSession],
      ['xai', xai.realtime.RealtimeSession],
      ['gpt-live', GPTLiveSession],
    ] as const) {
      // Even handed one of their sessions by mistake, the guard declines.
      const sess = Object.create((Session as { prototype: object }).prototype) as object;
      assert.equal(installGeminiToolResultGuard(sess, { log: () => {} }), false, name);
      assert.deepEqual(Object.keys(sess), [], name);
    }
    // An unguarded session (every other engine): the tool's own promise comes
    // back and nothing is sent, even when the call was aborted.
    const own = Promise.resolve('r');
    const tool = llm.tool({ description: 'mock', parameters: z.object({}), execute: () => own });
    const touched: string[] = [];
    const other = new Proxy({}, { get: (_t, k) => void touched.push(String(k)) });
    for (const session of [other, null]) {
      const { t } = withLateToolResults({ t: tool }, () => session);
      assert.deepEqual(Reflect.ownKeys(t), Reflect.ownKeys(tool), 'still an SDK tool, markers included');
      assert.equal(t.execute({}, { toolCallId: 'c', abortSignal: AbortSignal.abort() } as never), own);
      await sleep(5);
    }
    assert.deepEqual(touched, []);

    const agent = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
    assert.equal(agent.match(/installGeminiToolResultGuard\(/g)?.length, 1, 'installed once');
    const wrapper = agent.slice(agent.indexOf('withSessionHook(google.realtime.RealtimeModel'));
    assert.ok(wrapper.slice(0, 400).includes('installGeminiToolResultGuard(sess)'), 'inside the Gemini wrapper');
    assert.match(agent, /agentOptions\.tools = withLateToolResults\(agentOptions\.tools, \(\) => capturedRtSession\);\s+const agent = new TenantAgent\(agentOptions\)/, 'every tool of the call is wrapped');
    ok('other engines: tools and sessions untouched');
  }

  console.log(`ALL GEMINI-TOOL-RESULT TESTS PASSED (${groups})`);
  process.exit(0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
