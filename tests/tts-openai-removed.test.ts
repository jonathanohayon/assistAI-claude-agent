// The OpenAI text-to-speech driver is removed (every model it could call is
// shut down by OpenAI on 2027-01-06). With no ElevenLabs key the worker has
// no TTS engine, and each caller takes its existing fallback:
//   - speakVerbatim: the realtime model is asked to say the line;
//   - the client-agent holding line: skipped;
//   - TTS_ENGINE=openai: a warning, then the same path, never a crash;
//   - the refusal-audio script: refused before any key is read.
// Fake keys (presence only), fake session, fake TTS: no network, no provider.
// Run with:  npx tsx tests/tts-openai-removed.test.ts
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { run, NO_DEFAULT_SYNTHESIZER } from '../scripts/generate-refusal-audio.js';
import { stallLine } from '../src/agent-webhook.js';
import { makeHoldingLine } from '../src/holding-line.js';
import { makeSpeakVerbatim, verbatimInstructions, type VerbatimTts } from '../src/speak-verbatim.js';
import { getTtsEngine, resetTtsEngine, ttsEngineNames } from '../src/tts/index.js';

// No network, ever: a regression that builds a real driver (e.g. the OpenAI
// one put back) must fail here, not reach a provider with a fake key.
const fetchCalls: string[] = [];
globalThis.fetch = (async (input: unknown) => {
  fetchCalls.push(String(input instanceof Request ? input.url : input));
  throw new Error('network blocked in this test');
}) as typeof fetch;
process.on('exit', () => {
  if (fetchCalls.length) {
    console.error(`network attempted (blocked): ${fetchCalls.length} call(s)`);
    process.exitCode = 1;
  }
});

const KEYS = ['OPENAI_API_KEY', 'ELEVENLABS_API_KEY', 'TTS_ENGINE'] as const;

/** Runs `fn` with exactly `env` for the TTS keys, console.warn / log captured. */
function withEnv<T>(env: Partial<Record<(typeof KEYS)[number], string>>, fn: () => T): { value: T; warns: string[] } {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  const warns: string[] = [];
  const origWarn = console.warn;
  const origLog = console.log;
  console.warn = (...a: unknown[]) => void warns.push(a.join(' '));
  console.log = () => {};
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  resetTtsEngine();
  try {
    return { value: fn(), warns };
  } finally {
    console.warn = origWarn;
    console.log = origLog;
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetTtsEngine();
  }
}

/** A fake realtime session recording what is said and what the model is asked. */
function fakeSession() {
  const said: string[] = [];
  const replies: string[] = [];
  return {
    said,
    replies,
    session: {
      say: (text: string) => {
        said.push(text);
        return { waitForPlayout: async () => {} };
      },
      generateReply: async (o: { instructions: string }) => {
        replies.push(o.instructions);
      },
    },
  };
}

const LINE = 'Le tarif est de 120 shekels, code 4471.';

test('the driver file is gone and the only engine left is ElevenLabs', () => {
  assert.equal(existsSync(fileURLToPath(new URL('../src/tts/openai.ts', import.meta.url))), false);
  assert.deepEqual(ttsEngineNames(), ['elevenlabs']);
});

test('presence control: with an ElevenLabs key the engine is ElevenLabs', () => {
  const r = withEnv({ ELEVENLABS_API_KEY: 'test-eleven', OPENAI_API_KEY: 'test-openai' }, () => getTtsEngine()?.name);
  assert.equal(r.value, 'elevenlabs');
});

test('an OpenAI key alone no longer yields a TTS engine: null', () => {
  const r = withEnv({ OPENAI_API_KEY: 'test-openai' }, () => getTtsEngine());
  assert.equal(r.value, null);
  assert.deepEqual(r.warns, ['[tts] aucun moteur configuré']);
});

test('TTS_ENGINE=openai: a warning naming the removal, then null (no ElevenLabs key), never a throw', () => {
  const r = withEnv({ OPENAI_API_KEY: 'test-openai', TTS_ENGINE: 'openai' }, () => getTtsEngine());
  assert.equal(r.value, null);
  assert.equal(r.warns.length, 2, r.warns.join(' | '));
  assert.match(r.warns[0]!, /TTS_ENGINE=openai: this engine was removed/);
  assert.equal(r.warns[1], '[tts] aucun moteur configuré');
});

test('TTS_ENGINE=openai with an ElevenLabs key: the warning, then ElevenLabs', () => {
  const r = withEnv({ ELEVENLABS_API_KEY: 'test-eleven', TTS_ENGINE: 'openai' }, () => getTtsEngine()?.name);
  assert.equal(r.value, 'elevenlabs');
  assert.equal(r.warns.length, 1);
  assert.match(r.warns[0]!, /this engine was removed/);
});

test('speakVerbatim with no TTS engine (OpenAI key only, as agent.ts wires it): the realtime model says the line', async () => {
  for (const env of [{ OPENAI_API_KEY: 'test-openai' }, { OPENAI_API_KEY: 'test-openai', TTS_ENGINE: 'openai' }]) {
    const s = fakeSession();
    // agent.ts: makeSpeakVerbatim({ getTts: getTtsEngine, session, voice, language, speed }).
    // The engine is read synchronously when speak starts, inside the env.
    const speak = makeSpeakVerbatim({ getTts: getTtsEngine, session: s.session, voice: 'marin', language: 'fr', speed: 1 });
    const r = withEnv(env, () => speak(LINE));
    await r.value;
    assert.ok(r.warns.includes('[tts] aucun moteur configuré'), `${JSON.stringify(env)}: no engine`);
    assert.deepEqual(s.said, [], `${JSON.stringify(env)}: nothing played as pre-rendered audio`);
    assert.deepEqual(s.replies, [verbatimInstructions(LINE)], `${JSON.stringify(env)}: the model is asked once`);
    assert.ok(s.replies[0]!.endsWith(LINE), 'the exact text reaches the model');
  }
});

test('speakVerbatim: a null engine → the model; a working engine → session.say only; a failing engine → the model', async () => {
  // Null engine.
  {
    const s = fakeSession();
    await makeSpeakVerbatim({ getTts: () => null, session: s.session, voice: 'marin', language: 'he' })(LINE);
    assert.deepEqual(s.said, []);
    assert.deepEqual(s.replies, [verbatimInstructions(LINE)]);
  }
  // Presence control: a working engine speaks, the model is not asked.
  {
    const s = fakeSession();
    const calls: { text: string; voice: string; language?: string; speed?: number }[] = [];
    const tts: VerbatimTts = {
      speak: async (text, o) => {
        calls.push({ text, ...o });
        return new ReadableStream();
      },
    };
    await makeSpeakVerbatim({ getTts: () => tts, session: s.session, voice: 'marin', language: 'he', speed: 1.1, playoutTimeoutMs: 10 })(LINE);
    assert.deepEqual(calls, [{ text: LINE, voice: 'marin', language: 'he', speed: 1.1 }]);
    assert.deepEqual(s.said, [LINE]);
    assert.deepEqual(s.replies, []);
  }
  // A failing engine: one warning, then the model.
  {
    const s = fakeSession();
    const warns: string[] = [];
    const tts: VerbatimTts = {
      speak: async () => {
        throw new Error('mock tts down');
      },
    };
    await makeSpeakVerbatim({ getTts: () => tts, session: s.session, voice: 'marin', language: 'fr', warn: (l) => warns.push(l) })(LINE);
    assert.deepEqual(s.said, []);
    assert.deepEqual(s.replies, [verbatimInstructions(LINE)]);
    assert.equal(warns.length, 1);
    assert.equal(warns[0], '[tts] unknown error — repli sur le modèle');
  }
});

test('holding line on an all-TTS call with no TTS engine (getTts = getTtsEngine, OpenAI key only): skipped, nothing said', async () => {
  const said: string[] = [];
  const logs: string[] = [];
  const cancel = withEnv({ OPENAI_API_KEY: 'test-openai' }, () =>
    makeHoldingLine({
      callKind: 'all_tts',
      provider: 'openai',
      getTts: getTtsEngine,
      getLanguage: () => 'fr',
      voice: 'marin',
      say: (text) => said.push(text),
      isClosed: () => false,
      log: (l) => logs.push(l),
    })(),
  ).value;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cancel, null);
  assert.deepEqual(said, []);
  assert.deepEqual(logs, ['[client_agent] holding line skipped: no TTS engine']);
  // Presence control: the same call with an engine speaks the line.
  const said2: string[] = [];
  const cancel2 = makeHoldingLine({
    callKind: 'all_tts',
    provider: 'openai',
    getTts: () => ({ speak: async () => new ReadableStream() }),
    getLanguage: () => 'fr',
    voice: 'marin',
    say: (text) => said2.push(text),
    isClosed: () => false,
    log: () => {},
  })();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(typeof cancel2, 'function');
  assert.deepEqual(said2, [stallLine('fr')]);
});

test('the refusal-audio script without an injected synthesiser: refused (exit 2) before any argument or key is read', async () => {
  const err: string[] = [];
  const code = await run({ argv: ['--key-file', '/nonexistent/key'], env: {}, out: () => {}, err: (l) => err.push(l) });
  assert.equal(code, 2);
  assert.deepEqual(err, [`refused: ${NO_DEFAULT_SYNTHESIZER}`]);
});
