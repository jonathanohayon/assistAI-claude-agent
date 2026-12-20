// The pre-rendered opener (OpenAI TTS in the tenant's OpenAI voice) plays only
// on a call served by OpenAI. Fake session, mock PCM: no real LiveKit / OpenAI
// / xAI / Gemini call.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  runPrerenderedOpenerStep,
  shouldPlayPrerenderedOpener,
  type PrerenderedOpener,
} from '../src/opener-gate.js';

const OPENER: PrerenderedOpener = {
  pcm: Buffer.alloc(960),
  sampleRate: 24000,
  text: 'Hello, test business speaking.',
};

type Recorded = { said: string[]; audioToggles: boolean[]; errors: unknown[] };

function harness(opts: {
  provider: string;
  clientAgentVoice?: boolean;
  opener?: PrerenderedOpener | null;
  superseded?: boolean;
  sayThrows?: boolean;
}) {
  const rec: Recorded = { said: [], audioToggles: [], errors: [] };
  const deps = {
    provider: () => opts.provider,
    clientAgentVoice: opts.clientAgentVoice ?? false,
    openerPromise: Promise.resolve(opts.opener === undefined ? OPENER : opts.opener),
    superseded: () => opts.superseded ?? false,
    session: {
      input: { setAudioEnabled: (on: boolean) => void rec.audioToggles.push(on) },
      say: (text: string, _o: { audio: string; addToChatCtx: boolean }) => {
        if (opts.sayThrows) throw new Error('playout failed');
        rec.said.push(text);
        return { waitForPlayout: async () => undefined };
      },
    },
    toAudio: (pcm: Buffer, rate: number) => `audio:${pcm.length}@${rate}`,
    onPlayError: (e: unknown) => void rec.errors.push(e),
    playoutGuardMs: 10,
  };
  return { rec, run: () => runPrerenderedOpenerStep(deps) };
}

// Probe first: the sensor (rec.said / the returned greeting source) must see a
// played opener, or every "not played" assertion below proves nothing.
test('probe: an OpenAI-served call with an opener PLAYS it', async () => {
  const { rec, run } = harness({ provider: 'openai' });
  assert.equal(await run(), 'prerendered');
  assert.deepEqual(rec.said, [OPENER.text]);
  assert.deepEqual(rec.audioToggles, [false, true]);
});

for (const provider of ['xai', 'gemini', 'newvendor']) {
  test(`a ${provider}-served call with an opener available does NOT play it; greetingSource stays 'model'`, async () => {
    const { rec, run } = harness({ provider });
    assert.equal(await run(), 'model');
    assert.deepEqual(rec.said, []);
    assert.deepEqual(rec.audioToggles, []);
  });
}

test('client-agent voice on an OpenAI call does NOT play the opener', async () => {
  const { rec, run } = harness({ provider: 'openai', clientAgentVoice: true });
  assert.equal(await run(), 'model');
  assert.deepEqual(rec.said, []);
});

test('the decision reads the provider serving the call NOW (failover to xai before onEnter)', async () => {
  // The call started on OpenAI; the failover switched it before onEnter.
  let served = 'openai';
  const said: string[] = [];
  served = 'xai';
  const result = await runPrerenderedOpenerStep({
    provider: () => served,
    clientAgentVoice: false,
    openerPromise: Promise.resolve(OPENER),
    superseded: () => false,
    session: {
      input: { setAudioEnabled: () => undefined },
      say: (text: string) => {
        said.push(text);
        return { waitForPlayout: async () => undefined };
      },
    },
    toAudio: () => 'audio',
    onPlayError: () => undefined,
    playoutGuardMs: 10,
  });
  assert.equal(result, 'model');
  assert.deepEqual(said, []);
});

test('an OpenAI call with no opener (204) falls to the model greeting', async () => {
  const { rec, run } = harness({ provider: 'openai', opener: null });
  assert.equal(await run(), 'model');
  assert.deepEqual(rec.said, []);
});

test('a superseded agent greets nobody, whatever the engine', async () => {
  for (const provider of ['openai', 'xai']) {
    const { rec, run } = harness({ provider, superseded: true });
    assert.equal(await run(), 'superseded');
    assert.deepEqual(rec.said, []);
  }
});

test('a playout error falls back to the model greeting and re-enables input', async () => {
  const { rec, run } = harness({ provider: 'openai', sayThrows: true });
  assert.equal(await run(), 'model');
  assert.equal(rec.errors.length, 1);
  assert.deepEqual(rec.audioToggles, [false, true]);
});

test('shouldPlayPrerenderedOpener: allow-list of one', () => {
  assert.equal(shouldPlayPrerenderedOpener('openai', false), true);
  assert.equal(shouldPlayPrerenderedOpener('openai', true), false);
  for (const p of ['xai', 'gemini', 'newvendor', '', 'OpenAI']) {
    assert.equal(shouldPlayPrerenderedOpener(p, false), false, p);
  }
});
