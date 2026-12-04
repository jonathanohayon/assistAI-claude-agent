// A refused realtime provider plays a short pre-recorded message before the
// line closes, never silence (A2a). Mock audio only, no network.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  REFUSAL_AUDIO_DIR,
  REFUSAL_LANGUAGES,
  createRefusalMessage,
  loadRefusalAudio,
  refusalLanguage,
  type RefusalLanguage,
} from '../src/refusal-message.js';
import { encodeWav, parseWorkerWav } from '../src/wav.js';

type Call = { event: string; level: string; metadata: Record<string, unknown> };

/** A fake call: records what was loaded, played, hung up and logged, in order. */
function harness(opts: {
  primaryLanguage?: unknown;
  agentSpoke?: boolean;
  load?: (l: RefusalLanguage) => { pcm: Buffer; durationSec: number };
  play?: (pcm: Buffer) => Promise<void>;
}) {
  const steps: string[] = [];
  const calls: Call[] = [];
  const lines: string[] = [];
  const msg = createRefusalMessage({
    provider: 'xai',
    primaryLanguage: opts.primaryLanguage,
    hasAgentAudio: () => opts.agentSpoke === true,
    load:
      opts.load ??
      ((l) => {
        steps.push(`load:${l}`);
        return { pcm: Buffer.alloc(480), durationSec: 0.01 };
      }),
    play:
      opts.play ??
      (async (pcm) => {
        steps.push(`play:${pcm.length}`);
      }),
    hangup: async () => {
      steps.push('hangup');
    },
    remoteLog: (_source, event, _message, level, metadata) => {
      calls.push({ event, level, metadata });
    },
    log: (l) => lines.push(l),
  });
  return { msg, steps, calls, lines };
}

test('a refusal before any agent audio plays the language file, then deleteRoom (hangup)', async () => {
  const h = harness({ primaryLanguage: 'he' });
  assert.equal(await h.msg.onRefusal(), 'played');
  assert.deepEqual(h.steps, ['load:he', 'play:480', 'hangup']);
});

test('the event is emitted with provider, language and variant only', async () => {
  const h = harness({ primaryLanguage: 'en' });
  await h.msg.onRefusal();
  assert.deepEqual(h.calls, [
    {
      event: 'provider_refusal_message_played',
      level: 'info',
      metadata: { provider: 'xai', language: 'en', variant: 'neutral' },
    },
  ]);
});

test('a refusal after the agent already produced audio plays nothing', async () => {
  const h = harness({ primaryLanguage: 'fr', agentSpoke: true });
  assert.equal(await h.msg.onRefusal(), 'skipped_agent_spoke');
  assert.deepEqual(h.steps, []);
  assert.deepEqual(h.calls, []);
});

test('language: supported codes kept, unknown / missing / unsupported fall back to fr', async () => {
  assert.equal(refusalLanguage('he'), 'he');
  assert.equal(refusalLanguage('en'), 'en');
  assert.equal(refusalLanguage('fr'), 'fr');
  assert.equal(refusalLanguage('en-US'), 'en');
  assert.equal(refusalLanguage('de'), 'fr');
  assert.equal(refusalLanguage(''), 'fr');
  assert.equal(refusalLanguage(undefined), 'fr');
  assert.equal(refusalLanguage(42), 'fr');
  const h = harness({ primaryLanguage: 'ru' });
  await h.msg.onRefusal();
  assert.deepEqual(h.steps, ['load:fr', 'play:480', 'hangup']);
});

test('played at most once per call', async () => {
  const h = harness({ primaryLanguage: 'fr' });
  const [a, b] = await Promise.all([h.msg.onRefusal(), h.msg.onRefusal()]);
  assert.equal(await h.msg.onRefusal(), 'skipped_already');
  assert.deepEqual([a, b].sort(), ['played', 'skipped_already']);
  assert.equal(h.steps.filter((s) => s.startsWith('play')).length, 1);
  assert.equal(h.steps.filter((s) => s === 'hangup').length, 1);
  assert.equal(h.calls.length, 1);
});

test('a missing WAV: today ending (no play, no new hangup), one log line, no throw', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'refmsg-'));
  try {
    const h = harness({ primaryLanguage: 'fr', load: (l) => loadRefusalAudio(l, dir) });
    assert.equal(await h.msg.onRefusal(), 'failed');
    assert.deepEqual(h.steps, []);
    assert.deepEqual(h.calls, []);
    assert.equal(h.lines.length, 1);
    assert.match(h.lines[0]!, /^\[refusal\] message not played/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt or wrong-format WAV: today ending, logged, no throw', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'refmsg-'));
  try {
    const bad: Array<[string, Buffer]> = [
      ['garbage', Buffer.from('not a wav at all, just text padding to 44+ bytes.....')],
      ['16 kHz', encodeWav(Buffer.alloc(3200), 16_000)],
      ['stereo', (() => { const w = encodeWav(Buffer.alloc(4800)); w.writeUInt16LE(2, 22); return w; })()],
      ['8-bit', (() => { const w = encodeWav(Buffer.alloc(4800)); w.writeUInt16LE(8, 34); return w; })()],
      ['empty', encodeWav(Buffer.alloc(0))],
      ['truncated', encodeWav(Buffer.alloc(4800)).subarray(0, 100)],
    ];
    for (const [label, buf] of bad) {
      writeFileSync(join(dir, 'neutral.fr.wav'), buf);
      const h = harness({ primaryLanguage: 'fr', load: (l) => loadRefusalAudio(l, dir) });
      assert.equal(await h.msg.onRefusal(), 'failed', label);
      assert.deepEqual(h.steps, [], label);
      assert.equal(h.lines.length, 1, label);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a playout error: today ending, logged, no throw, no event', async () => {
  const h = harness({
    primaryLanguage: 'fr',
    play: async () => {
      throw new Error('publish failed');
    },
  });
  assert.equal(await h.msg.onRefusal(), 'failed');
  assert.deepEqual(h.calls, []);
  assert.ok(!h.steps.includes('hangup'));
  assert.match(h.lines[0]!, /publish failed/);
  await h.msg.playout(); // settled, never rejects
});

test('a hung playout is abandoned after the recording length + margin', async () => {
  const h = harness({
    primaryLanguage: 'fr',
    load: () => ({ pcm: Buffer.alloc(2), durationSec: -4.99 }), // bound = ~10 ms
    play: () => new Promise<void>(() => {}),
  });
  assert.equal(await h.msg.onRefusal(), 'failed');
  assert.match(h.lines[0]!, /playout timeout/);
});

test('another path hanging up waits for the playout in flight', async () => {
  let finish: () => void = () => {};
  const h = harness({
    primaryLanguage: 'fr',
    play: () => new Promise<void>((r) => { finish = r; }),
  });
  const p = h.msg.onRefusal();
  await new Promise((r) => setImmediate(r));
  let waited = false;
  const other = h.msg.playout().then(() => { waited = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(waited, false, 'the fatal-gate hangup must not delete the room mid-message');
  finish();
  await other;
  assert.equal(await p, 'played');
});

test('the committed recordings load: 24 kHz mono 16-bit, one per language', () => {
  for (const l of REFUSAL_LANGUAGES) {
    const a = loadRefusalAudio(l);
    assert.ok(a.durationSec > 0, l);
    const wav = parseWorkerWav(readFileSync(join(REFUSAL_AUDIO_DIR, `neutral.${l}.wav`)));
    assert.equal(wav.sampleRate, 24_000);
    assert.equal(wav.channels, 1);
    assert.equal(wav.bitsPerSample, 16);
  }
});

test('texts.json holds the three texts', () => {
  const t = JSON.parse(readFileSync(join(REFUSAL_AUDIO_DIR, 'texts.json'), 'utf8')) as { texts: Record<string, string> };
  for (const l of REFUSAL_LANGUAGES) assert.ok(t.texts[l] && t.texts[l].trim().length > 10, l);
  assert.doesNotMatch(t.texts['he']!, /תמרה/); // the brand is Latin "Tamara" in Hebrew too
});

test('agent.ts: refusal wired on the Error event, speaking tracked, hangup waits for the playout', () => {
  const src = readFileSync(join(import.meta.dirname, '..', 'agent.ts'), 'utf8');
  assert.match(src, /if \(reportProviderRefusal\(ev\)\) void refusalMessage\.onRefusal\(\);/);
  assert.match(src, /newState === 'speaking'\) agentProducedAudio = true;/);
  assert.match(src, /hangup: \(\) => closeSession\('provider_refused_message'\)/);
  // In closeSession, the wait is between session.close() and deleteRoom.
  const body = src.slice(src.indexOf('const closeSession = async'), src.indexOf('// ── Latency instrumentation'));
  const iWait = body.indexOf('await refusalMessage.playout();');
  assert.ok(iWait > body.indexOf('await session.close();') && iWait < body.indexOf('await deleteRoom('));
});
