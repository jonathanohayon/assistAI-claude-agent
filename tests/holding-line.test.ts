// The client-agent holding line is spoken only in the call's own voice
// (src/holding-line.ts). Fake TTS engine and fake session: no network, no
// real provider.
import assert from 'node:assert/strict';

import { stallLine } from '../src/agent-webhook.js';
import { holdingLineMode, makeHoldingLine, type HoldingLineCallKind } from '../src/holding-line.js';
import { makeClientAgentTools } from '../tools/client-agent.js';

const hook = { url: 'https://agent.example.test/hook', secret: 'test-secret' };
const flush = () => new Promise((r) => setTimeout(r, 20));

function rig(callKind: HoldingLineCallKind, provider: string, language = 'he') {
  const ttsCalls: { text: string; voice: string; language?: string }[] = [];
  const said: string[] = [];
  const logs: string[] = [];
  const fakeAudio = new ReadableStream();
  const startStall = makeHoldingLine({
    callKind,
    provider,
    getTts: () => ({
      speak: async (text, o) => {
        ttsCalls.push({ text, voice: o.voice, language: o.language });
        return fakeAudio as never;
      },
    }),
    getLanguage: () => language,
    voice: 'mock-voice',
    say: (text) => said.push(text),
    isClosed: () => false,
    log: (l) => logs.push(l),
  });
  return { startStall, ttsCalls, said, logs };
}

// ── 1. the pure decision
assert.equal(holdingLineMode('all_tts', 'openai'), 'tts');
for (const p of ['openai', 'xai', 'gemini', 'some-future-engine', '']) {
  assert.equal(holdingLineMode('realtime', p), 'skip', `realtime ${p || '(empty)'}: never the separate TTS`);
}

// ── 2. PROBE: in an all-TTS call the sensor sees the TTS speak (the TTS is the call's voice)
{
  const r = rig('all_tts', 'openai');
  const cancel = r.startStall();
  await flush();
  assert.equal(typeof cancel, 'function');
  assert.deepEqual(r.ttsCalls, [{ text: stallLine('he'), voice: 'mock-voice', language: 'he' }], 'probe: TTS speak recorded');
  assert.deepEqual(r.said, [stallLine('he')], 'probe: the line is played');
}

// ── 3. realtime calls (and an unknown future provider): the TTS never speaks, nothing is said
for (const provider of ['openai', 'xai', 'gemini', 'some-future-engine']) {
  const r = rig('realtime', provider);
  const cancel = r.startStall();
  await flush();
  assert.equal(cancel, null, `${provider}: no holding line`);
  assert.deepEqual(r.ttsCalls, [], `${provider}: the separate TTS is never called`);
  assert.deepEqual(r.said, [], `${provider}: nothing is spoken`);
  assert.equal(r.logs.length, 1);
  assert.match(r.logs[0]!, /holding line skipped: realtime call/);
}

// ── 4. the tool still completes, and returns its result, after the stall timer fires
for (const callKind of ['realtime', 'all_tts'] as const) {
  const r = rig(callKind, 'xai', 'fr');
  let stallCalls = 0;
  const tool = makeClientAgentTools({
    webhook: hook,
    getCallId: () => 'f39f8112641da664',
    getLanguage: () => 'fr',
    getCallerSaid: () => 'mock caller words',
    getHistory: () => [],
    startStall: () => {
      stallCalls += 1;
      return r.startStall();
    },
    ask: async () => {
      await new Promise((res) => setTimeout(res, 1700)); // past the 1.5 s stall timer
      return { answer: 'Mock answer 42.', elapsedMs: 1700 };
    },
  }).ask_client_agent as unknown as { execute: (a: unknown, o: unknown) => Promise<string> };
  const log = console.log;
  console.log = () => {};
  const out = await tool.execute({ question: 'q' }, {});
  console.log = log;
  assert.equal(stallCalls, 1, `${callKind}: the stall timer fired`);
  assert.match(out, /Mock answer 42\./, `${callKind}: the tool result is returned`);
  assert.equal(r.ttsCalls.length, callKind === 'all_tts' ? 1 : 0, `${callKind}: TTS only on an all-TTS call`);
}

console.log('ALL HOLDING-LINE TESTS PASSED');
