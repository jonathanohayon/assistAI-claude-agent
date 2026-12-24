// The generation script's guards, with an injected fake TTS (no network).
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { AudioFrame } from '@livekit/rtc-node';

import { run, type Synthesize } from '../scripts/generate-refusal-audio.js';
import { ENDING_SENTENCES } from '../src/ending-sentences.js';
import { parseWorkerWav } from '../src/wav.js';

const FAKE_KEY = 'sk-proj-TESTONLY0123456789abcdefghijABCDEFGHIJ';

function setup(mode = 0o600) {
  const dir = mkdtempSync(join(tmpdir(), 'refgen-'));
  const keyFile = join(dir, 'key');
  writeFileSync(keyFile, `${FAKE_KEY}\n`);
  chmodSync(keyFile, mode);
  return { dir, keyFile, outDir: join(dir, 'out') };
}

/** Fake TTS: `seconds` of a non-zero tone per language, in 20 ms frames. */
function fakeTts(seconds: Record<string, number>, seen: string[] = []): Synthesize {
  return async (text, language, key) => {
    seen.push(`${language}:${key === FAKE_KEY ? 'key-ok' : 'key-WRONG'}:${text.length > 0}`);
    let left = Math.round(seconds[language]! * 24_000);
    return new ReadableStream<AudioFrame>({
      pull(c) {
        if (left <= 0) return c.close();
        const n = Math.min(480, left);
        left -= n;
        c.enqueue(new AudioFrame(new Int16Array(n).fill(1000), 24_000, 1, n));
      },
    });
  };
}

async function exec(argv: string[], env: Record<string, string | undefined> = {}, synthesize?: Synthesize) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run({
    argv,
    env,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...(synthesize ? { synthesize } : {}),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const neverCalled: Synthesize = async () => {
  throw new Error('TTS must not be called');
};

test('mode != 600 is refused', async () => {
  for (const mode of [0o644, 0o400, 0o640, 0o700]) {
    const s = setup(mode);
    try {
      const r = await exec(['--key-file', s.keyFile, '--out', s.outDir], {}, neverCalled);
      assert.equal(r.code, 2, mode.toString(8));
      assert.match(r.err, /mode 600/);
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  }
});

test('a missing key file is refused', async () => {
  const r = await exec(['--key-file', '/nonexistent/refgen/key'], {}, neverCalled);
  assert.equal(r.code, 2);
  assert.match(r.err, /does not exist/);
});

test('OPENAI_API_KEY in the environment is refused', async () => {
  const s = setup();
  try {
    const r = await exec(['--key-file', s.keyFile, '--out', s.outDir], { OPENAI_API_KEY: FAKE_KEY }, neverCalled);
    assert.equal(r.code, 2);
    assert.match(r.err, /--key-file/);
    assert.ok(!r.err.includes(FAKE_KEY) && !r.out.includes(FAKE_KEY));
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('an inline --key is refused (both spellings), and its value is never echoed', async () => {
  for (const argv of [['--key', FAKE_KEY], [`--key=${FAKE_KEY}`], ['--api-key', FAKE_KEY]]) {
    const r = await exec(argv, {}, neverCalled);
    assert.equal(r.code, 2, argv[0]);
    assert.match(r.err, /--key-file/);
    assert.ok(!r.err.includes(FAKE_KEY) && !r.out.includes(FAKE_KEY));
  }
});

test('a fake TTS: correct WAV headers, names, durations; stdout is only name + duration', async () => {
  const s = setup();
  const seen: string[] = [];
  try {
    const r = await exec(['--key-file', s.keyFile, '--out', s.outDir, '--only', 'neutral'], {}, fakeTts({ fr: 3.2, en: 2.5, he: 2.84 }, seen));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    assert.equal(r.out, 'neutral.fr.wav 3.20s\nneutral.en.wav 2.50s\nneutral.he.wav 2.84s');
    assert.deepEqual(seen, ['fr:key-ok:true', 'en:key-ok:true', 'he:key-ok:true']);
    assert.deepEqual(readdirSync(s.outDir).sort(), ['neutral.en.wav', 'neutral.fr.wav', 'neutral.he.wav']);
    const fr = parseWorkerWav(readFileSync(join(s.outDir, 'neutral.fr.wav')));
    assert.equal(fr.sampleRate, 24_000);
    assert.equal(fr.channels, 1);
    assert.equal(fr.bitsPerSample, 16);
    assert.equal(fr.durationSec.toFixed(2), '3.20');
    assert.equal(fr.pcm.readInt16LE(0), 1000);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('a TTS error that echoes the key never prints it', async () => {
  const s = setup();
  try {
    const leaky: Synthesize = async (_t, _l, key) => {
      throw new Error(`openai tts 401: Incorrect API key provided: ${key}`);
    };
    const r = await exec(['--key-file', s.keyFile, '--out', s.outDir], {}, leaky);
    assert.equal(r.code, 1);
    assert.match(r.err, /openai tts 401/);
    assert.ok(!r.err.includes(FAKE_KEY) && !r.out.includes(FAKE_KEY));
    assert.ok(!r.err.includes('TESTONLY0123456789'));
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('a TTS in the wrong format is rejected', async () => {
  const s = setup();
  try {
    const wrong: Synthesize = async () =>
      new ReadableStream<AudioFrame>({
        start(c) {
          c.enqueue(new AudioFrame(new Int16Array(320), 16_000, 1, 320));
          c.close();
        },
      });
    const r = await exec(['--key-file', s.keyFile, '--out', s.outDir], {}, wrong);
    assert.equal(r.code, 1);
    assert.match(r.err, /expected 24000 Hz mono/);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

// ── A2b: the 18 owner recordings ─────────────────────────────────────────
const OWNER_FILES = ['generic', 'credits'].flatMap((k) =>
  ['openai', 'xai', 'gemini'].flatMap((p) => ['fr', 'en', 'he'].map((l) => `owner.${k}.${p}.${l}.wav`)),
);

test('--only owner: the 18 owner files, each from its own texts.json entry', async () => {
  const s = setup();
  const texts: string[] = [];
  try {
    const tts: Synthesize = async (text, language, key) => {
      texts.push(`${language}|${text}`);
      return fakeTts({ fr: 2, en: 2, he: 2 })(text, language, key);
    };
    const r = await exec(['--key-file', s.keyFile, '--out', s.outDir, '--only', 'owner'], {}, tts);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(readdirSync(s.outDir).sort(), [...OWNER_FILES].sort());
    assert.deepEqual(r.out.split('\n').map((l) => l.split(' ')[0]), OWNER_FILES);
    const json = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'assets', 'refusal', 'texts.json'), 'utf8'));
    const expected = OWNER_FILES.map((f) => {
      const [, k, p, l] = f.split('.');
      return `${l}|${json.owner[k!][p!][l!]}`;
    });
    assert.deepEqual(texts, expected);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('no --only: all 24 (3 neutral, 18 owner, 3 midcall)', async () => {
  const s = setup();
  try {
    const r = await exec(['--key-file', s.keyFile, '--out', s.outDir], {}, fakeTts({ fr: 2, en: 2, he: 2 }));
    assert.equal(r.code, 0, r.err);
    const names = r.out.split('\n').map((l) => l.split(' ')[0]);
    assert.deepEqual(names, ['neutral.fr.wav', 'neutral.en.wav', 'neutral.he.wav', ...OWNER_FILES, 'midcall.fr.wav', 'midcall.en.wav', 'midcall.he.wav']);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('--only midcall: the 3 files, from the texts of src/ending-sentences.ts', async () => {
  const s = setup();
  const texts: string[] = [];
  try {
    const tts: Synthesize = async (text, language, key) => {
      texts.push(text);
      return fakeTts({ fr: 2, en: 2, he: 2 })(text, language, key);
    };
    const r = await exec(['--key-file', s.keyFile, '--out', s.outDir, '--only', 'midcall'], {}, tts);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(readdirSync(s.outDir).sort(), ['midcall.en.wav', 'midcall.fr.wav', 'midcall.he.wav']);
    const m = ENDING_SENTENCES.midcall;
    assert.deepEqual(texts, [m.fr, m.en, m.he]);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('a bad --only is refused before any TTS call', async () => {
  const s = setup();
  try {
    const r = await exec(['--key-file', s.keyFile, '--out', s.outDir, '--only', 'everything'], {}, neverCalled);
    assert.equal(r.code, 2);
    assert.match(r.err, /--only must be neutral, owner or midcall/);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('a missing owner text stops BEFORE the first TTS call (nothing paid for)', async () => {
  const s = setup();
  try {
    const textsFile = join(s.dir, 'texts.json');
    const json = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'assets', 'refusal', 'texts.json'), 'utf8'));
    delete json.owner.credits.gemini.he;
    writeFileSync(textsFile, JSON.stringify(json));
    const code = await run({
      argv: ['--key-file', s.keyFile, '--out', s.outDir],
      env: {},
      out: () => {},
      err: (l) => assert.match(l, /owner\.credits\.gemini\.he/),
      synthesize: neverCalled,
      textsFile,
    });
    assert.equal(code, 1);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});
