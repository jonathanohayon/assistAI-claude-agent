// A refused realtime provider plays a short pre-recorded message before the
// line closes, never silence (A2a). Mock audio only, no network.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { APIError, APIStatusError } from '@livekit/agents';

import { createProviderRefusalReporter } from '../src/provider-refusal.js';
import {
  REFUSAL_AUDIO_DIR,
  isSessionClosingProviderError,
  REFUSAL_LANGUAGES,
  createRefusalMessage,
  loadRefusalAudio,
  loadRefusalAudioFile,
  refusalLanguage,
} from '../src/refusal-message.js';
import { encodeWav, parseWorkerWav } from '../src/wav.js';

type Call = { event: string; level: string; metadata: Record<string, unknown> };

/** A fake call: records what was loaded, played, hung up and logged, in order. */
function harness(opts: {
  primaryLanguage?: unknown;
  agentSpoke?: boolean;
  load?: (file: string) => { pcm: Buffer; durationSec: number };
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
      ((file) => {
        steps.push(`load:${file}`);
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
  assert.deepEqual(h.steps, ['load:neutral.he.wav', 'play:480', 'hangup']);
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

test('the engine lost after the agent spoke: the midcall recording, then the hangup', async () => {
  const h = harness({ primaryLanguage: 'fr', agentSpoke: true });
  assert.equal(await h.msg.onRefusal(), 'played');
  assert.deepEqual(h.steps, ['load:midcall.fr.wav', 'play:480', 'hangup']);
  assert.deepEqual(h.calls[0]!.metadata, { provider: 'xai', language: 'fr', variant: 'midcall' });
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
  assert.deepEqual(h.steps, ['load:neutral.fr.wav', 'play:480', 'hangup']);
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

test('a missing WAV: no play, the line still closes, one log line, no throw', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'refmsg-'));
  try {
    const h = harness({ primaryLanguage: 'fr', load: (f) => loadRefusalAudioFile(f, dir) });
    assert.equal(await h.msg.onRefusal(), 'failed');
    assert.deepEqual(h.steps, ['hangup']);
    assert.deepEqual(h.calls, []);
    assert.equal(h.lines.length, 1);
    assert.match(h.lines[0]!, /^\[refusal\] message not played/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt or wrong-format WAV: the line still closes, logged, no throw', async () => {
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
      const h = harness({ primaryLanguage: 'fr', load: (f) => loadRefusalAudioFile(f, dir) });
      assert.equal(await h.msg.onRefusal(), 'failed', label);
      assert.deepEqual(h.steps, ['hangup'], label);
      assert.equal(h.lines.length, 1, label);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a playout error: the line still closes, logged, no throw, no event', async () => {
  const h = harness({
    primaryLanguage: 'fr',
    play: async () => {
      throw new Error('publish failed');
    },
  });
  assert.equal(await h.msg.onRefusal(), 'failed');
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.steps, ['load:neutral.fr.wav', 'hangup']);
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
  // B: the order lives in the failover (src/provider-fallback.ts), which the
  // Error listener calls; the message runs when no fallback is possible.
  assert.match(src, /session\.on\(voice\.AgentSessionEventTypes\.Error, \(ev\) => \{[^}]*?activeFailover\.onSessionError\(ev\);/);
  const fb = readFileSync(join(import.meta.dirname, '..', 'src', 'provider-fallback.ts'), 'utf8');
  assert.match(fb, /reporter\(ev\);\s*\n\s*message\.observe\(ev\);\s*\n\s*if \(!isSessionClosingProviderError\(ev\)\) return;/);
  assert.match(fb, /void message\.onRefusal\(\);/);
  assert.match(src, /newState === 'speaking'\) agentAudio\.speaking\(\);/);
  assert.match(src, /hangup: \(\) => closeSession\('provider_refused_message'\)/);
  // In closeSession, the wait is between session.close() and deleteRoom.
  const body = src.slice(src.indexOf('const closeSession = async'), src.indexOf('// ── Latency instrumentation'));
  const iWait = body.indexOf('await activeFailover.playout();');
  assert.ok(iWait > body.indexOf('await session.close();') && iWait < body.indexOf('await deleteRoom('));
});

// ── Trigger: only an UNRECOVERABLE error (the session is closing) ──────────
/** The AgentSession `error` event as the SDK builds it for a realtime model error. */
const sessionError = (error: unknown, recoverable: boolean) => ({
  type: 'error',
  source: {},
  createdAt: Date.now(),
  error: { type: 'realtime_model_error', timestamp: Date.now(), label: 'xai', error, recoverable },
});
const status = (code: number) => new APIStatusError({ message: `refused the connection: ${code}`, options: { statusCode: code } });

/** Mirrors agent.ts's Error listener: #67's log on every event, the message only when closing. */
function wiredCall(primaryLanguage = 'fr') {
  const h = harness({ primaryLanguage });
  const logged: string[] = [];
  const report = createProviderRefusalReporter({
    provider: 'xai',
    log: (l) => logged.push(l),
    remoteLog: (_s, event) => {
      logged.push(event);
    },
  });
  const pending: Array<Promise<unknown>> = [];
  const onError = (ev: unknown) => {
    report(ev);
    if (isSessionClosingProviderError(ev)) pending.push(h.msg.onRefusal());
  };
  return { h, logged, onError, settle: () => Promise.all(pending) };
}

test('a RECOVERABLE 429: logged by #67, but no message and no hangup (the call goes on)', async () => {
  const c = wiredCall();
  c.onError(sessionError(status(429), true));
  await c.settle();
  assert.ok(c.logged.includes('realtime_provider_refused'), '#67 still reports it');
  assert.deepEqual(c.h.steps, [], 'nothing played, no hangup');
  assert.deepEqual(c.h.calls, []);
});

test('an UNRECOVERABLE 429 / 403: the message, then the hangup', async () => {
  for (const code of [429, 403]) {
    const c = wiredCall('en');
    c.onError(sessionError(status(code), false));
    await c.settle();
    assert.deepEqual(c.h.steps, ['load:neutral.en.wav', 'play:480', 'hangup'], String(code));
    assert.equal(c.h.calls[0]?.event, 'provider_refusal_message_played');
  }
});

test('a recoverable 429 first, then the unrecoverable close: the message still plays once', async () => {
  const c = wiredCall();
  c.onError(sessionError(status(429), true)); // #67 fires (once) here
  c.onError(sessionError(new APIError('team blocked', { body: { code: 'team_blocked' }, retryable: false }), false));
  c.onError(sessionError(status(403), false));
  await c.settle();
  assert.deepEqual(c.h.steps, ['load:neutral.fr.wav', 'play:480', 'hangup']);
});

test('isSessionClosingProviderError: only an unrecoverable realtime model error', () => {
  assert.equal(isSessionClosingProviderError(sessionError(status(403), false)), true);
  assert.equal(isSessionClosingProviderError(sessionError(status(429), true)), false);
  assert.equal(isSessionClosingProviderError({ error: { type: 'tts_error', recoverable: false } }), false);
  assert.equal(isSessionClosingProviderError({ error: { type: 'realtime_model_error' } }), false);
  assert.equal(isSessionClosingProviderError(null), false);
  assert.equal(isSessionClosingProviderError('x'), false);
});
