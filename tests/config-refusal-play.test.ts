// A trial_exhausted refusal plays the neutral recorded message in the web's
// language, then hangs up; every other refusal hangs up without a word.
// Run with:  npx tsx tests/config-refusal-play.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The network is blocked BEFORE any module is imported: the only request that
// answers is the mocked config GET below; anything else is recorded and the
// test fails at the end.
const networkAttempts: string[] = [];
let configReply: { status: number; body: unknown } | null = null;
globalThis.fetch = (async (input: unknown) => {
  const url = String(input instanceof Request ? input.url : input);
  if (configReply && new URL(url).pathname === '/api/agent/config') {
    return new Response(JSON.stringify(configReply.body), {
      status: configReply.status,
      headers: { 'content-type': 'application/json' },
    });
  }
  networkAttempts.push(url);
  throw new Error(`network blocked in test: ${url}`);
}) as typeof fetch;
process.env['APP_URL'] = 'http://web.test';
process.env['INTERNAL_SECRET'] = 'mock';

const { ConfigRefusedError, REFUSAL_FALLBACK_LANGUAGE, refusalLanguageFromBody } = await import('../src/config-refusal.js');
const { fetchConfig } = await import('../src/config-fetcher.js');
const {
  handleConfigRefusal,
  playsRefusalMessage,
  refusalPlayTimeoutMs,
  REFUSAL_PLAY_CAP_MS,
} = await import('../src/config-refusal-play.js');
const { REFUSAL_AUDIO_DIR, allRefusalAudioFiles, loadRefusalAudioFile } = await import('../src/refusal-message.js');
type ConfigRefusal = import('../src/config-refusal.js').ConfigRefusal;
type RefusalLanguage = import('../src/refusal-message.js').RefusalLanguage;

// ── Language: from the body, validated, fallback Hebrew ─────────────────────
assert.equal(REFUSAL_FALLBACK_LANGUAGE, 'he', 'every number sold today is an Israeli line');
for (const lang of ['he', 'fr', 'en'] as const) {
  assert.equal(refusalLanguageFromBody({ error: 'trial_exhausted', language: lang }), lang, lang);
}
for (const [label, body] of [
  ['missing (older web)', { error: 'trial_exhausted' }],
  ['unsupported "de"', { error: 'trial_exhausted', language: 'de' }],
  ['garbage string', { error: 'trial_exhausted', language: 'xx-yy' }],
  ['number', { error: 'trial_exhausted', language: 42 }],
  ['null', { error: 'trial_exhausted', language: null }],
  ['body not an object', 'trial_exhausted'],
  ['no body', null],
] as const) {
  assert.equal(refusalLanguageFromBody(body), 'he', label);
}

// End to end through fetchConfig: the 403 body's language reaches the error.
const SIP = { kind: 'sip', calledNumber: '+97220000000', channel: 'pstn' } as const;
async function refusalOf(status: number, body: unknown) {
  configReply = { status, body };
  try {
    await fetchConfig(SIP);
  } catch (e) {
    return e;
  } finally {
    configReply = null;
  }
  assert.fail('fetchConfig should have refused');
}
for (const [body, expected] of [
  [{ error: 'trial_exhausted', language: 'fr' }, 'fr'],
  [{ error: 'trial_exhausted', language: 'en' }, 'en'],
  [{ error: 'trial_exhausted', language: 'he' }, 'he'],
  [{ error: 'trial_exhausted' }, 'he'],
  [{ error: 'trial_exhausted', language: 'de' }, 'he'],
] as const) {
  const e = await refusalOf(403, body);
  assert.ok(e instanceof ConfigRefusedError);
  assert.equal(e.reason, 'trial_exhausted');
  assert.equal(e.language, expected, JSON.stringify(body));
}
{
  const e = await refusalOf(404, { error: 'unknown_number' });
  assert.ok(e instanceof ConfigRefusedError);
  assert.equal(e.reason, 'unknown_number');
}

// ── Which refusals play ──────────────────────────────────────────────────────
assert.equal(playsRefusalMessage('trial_exhausted', false), true);
assert.equal(playsRefusalMessage('trial_exhausted', true), false, 'never on a call we placed');
assert.equal(playsRefusalMessage('unknown_number', false), false);
assert.equal(playsRefusalMessage('config_unavailable', true), false);

// ── Bounded: recording + margin, never above the cap ─────────────────────────
assert.equal(refusalPlayTimeoutMs(5.2), 5_200 + 2_000);
assert.equal(refusalPlayTimeoutMs(60), REFUSAL_PLAY_CAP_MS);
assert.ok(REFUSAL_PLAY_CAP_MS <= 10_000);
assert.equal(refusalPlayTimeoutMs(Number.NaN), 2_000);

// ── The handler ──────────────────────────────────────────────────────────────
type Run = {
  steps: string[];
  loaded: string[];
  played: Buffer[];
  logs: string[];
  events: Array<{ event: string; metadata: Record<string, unknown> }>;
  result: { messagePlayed: boolean };
};
async function run(opts: {
  reason: ConfigRefusal;
  language?: RefusalLanguage;
  outbound?: boolean;
  play?: (pcm: Buffer) => Promise<void>;
  load?: (file: string) => { pcm: Buffer; durationSec: number };
  hangup?: () => Promise<void>;
}): Promise<Run> {
  const r: Omit<Run, 'result'> = { steps: [], loaded: [], played: [], logs: [], events: [] };
  const load = opts.load ?? ((file: string) => loadRefusalAudioFile(file));
  const result = await handleConfigRefusal({
    reason: opts.reason,
    language: opts.language ?? 'he',
    outbound: opts.outbound ?? false,
    message: `Appel refusé (${opts.reason}) — SIP +97220000000`,
    metadata: { reason: opts.reason, origin: SIP },
    load: (file) => {
      r.loaded.push(file);
      return load(file);
    },
    play: async (pcm) => {
      r.steps.push('play');
      r.played.push(pcm);
      if (opts.play) await opts.play(pcm);
    },
    hangup: async () => {
      r.steps.push('hangup');
      if (opts.hangup) await opts.hangup();
    },
    remoteLog: (_source, event, _message, _level, metadata) => {
      r.steps.push(`event:${event}`);
      r.events.push({ event, metadata });
    },
    log: (line) => r.logs.push(line),
  });
  return { ...r, result };
}

// trial_exhausted plays the neutral recording of the web's language, then hangs up.
const ownerPcms = allRefusalAudioFiles()
  .filter((f) => f.startsWith('owner.'))
  .map((f) => loadRefusalAudioFile(f).pcm);
for (const lang of ['he', 'fr', 'en'] as const) {
  const r = await run({ reason: 'trial_exhausted', language: lang });
  assert.deepEqual(r.loaded, [`neutral.${lang}.wav`], `${lang}: the neutral file, never owner.*`);
  assert.equal(r.played.length, 1, `${lang}: played once`);
  const expected = readFileSync(`${REFUSAL_AUDIO_DIR}neutral.${lang}.wav`);
  assert.ok(expected.includes(r.played[0]!.subarray(0, 4096)), `${lang}: the bytes of neutral.${lang}.wav`);
  assert.ok(!ownerPcms.some((p) => p.equals(r.played[0]!)), `${lang}: not an owner recording`);
  assert.deepEqual(r.steps, ['play', 'event:call_refused', 'hangup'], `${lang}: play, then the event, then the hang-up`);
  assert.deepEqual(r.events[0]!.metadata, { reason: 'trial_exhausted', origin: SIP, message_played: true });
  assert.equal(r.result.messagePlayed, true);
  assert.deepEqual(r.logs, []);
}

// unknown_number / config_unavailable / outbound trial_exhausted: no word, hang up (today's behaviour).
for (const [reason, outbound] of [
  ['unknown_number', false],
  ['config_unavailable', true],
  ['trial_exhausted', true],
] as const) {
  const r = await run({ reason, outbound });
  assert.deepEqual(r.loaded, [], `${reason}: nothing loaded`);
  assert.deepEqual(r.steps, ['event:call_refused', 'hangup'], `${reason}: no play`);
  assert.equal(r.events[0]!.metadata['message_played'], false);
  assert.equal(r.events[0]!.metadata['reason'], reason);
}

// A playout error: still hangs up, logged once, message_played false.
{
  const r = await run({ reason: 'trial_exhausted', play: async () => { throw new Error('publish failed'); } });
  assert.deepEqual(r.steps, ['play', 'event:call_refused', 'hangup']);
  assert.equal(r.logs.length, 1);
  assert.match(r.logs[0]!, /message not played \(publish failed\)/);
  assert.equal(r.events[0]!.metadata['message_played'], false);
}
// A missing file: same.
{
  const r = await run({
    reason: 'trial_exhausted',
    load: () => { throw new Error('ENOENT'); },
  });
  assert.deepEqual(r.steps, ['event:call_refused', 'hangup']);
  assert.equal(r.logs.length, 1);
  assert.equal(r.events[0]!.metadata['message_played'], false);
}
// A stuck playout is abandoned at the timeout, then the line drops.
{
  const t0 = Date.now();
  const r = await run({
    reason: 'trial_exhausted',
    load: () => ({ pcm: Buffer.alloc(480), durationSec: 0.01 }),
    play: () => new Promise<void>(() => {}),
  });
  const took = Date.now() - t0;
  assert.ok(took >= 1_900 && took < 4_000, `abandoned near the timeout (${took} ms)`);
  assert.deepEqual(r.steps, ['play', 'event:call_refused', 'hangup']);
  assert.match(r.logs[0]!, /playout timeout/);
  assert.equal(r.events[0]!.metadata['message_played'], false);
}
// A hang-up that throws never escapes.
{
  const r = await run({ reason: 'unknown_number', hangup: async () => { throw new Error('room gone'); } });
  assert.equal(r.logs.length, 1);
  assert.match(r.logs[0]!, /hangup threw/);
}

// PIN: a refused call posts nothing but the call_refused event (no transcript,
// no recap, no minutes): no postCallEnd / postCampaignResult / postVoiceTestEnd,
// which all go through fetch — and fetch saw no request at all.
assert.deepEqual(networkAttempts, [], 'no network attempt (no /api/calls/end, no /api/agent/campaign-result)');

console.log('ALL CONFIG-REFUSAL-PLAY TESTS PASSED');
