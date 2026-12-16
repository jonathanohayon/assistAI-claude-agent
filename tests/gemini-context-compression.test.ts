// Gemini Live: context window compression reaches the model's connect config,
// so a call can pass Google's 15-min cap. Mock data only, no network: the
// plugin's Live client is stubbed and only records the config it is given.
//   1. The options: geminiModelOptions = the previous inline options + ONLY
//      contextWindowCompression (Google's example: a sliding window).
//   2. Behaviour: the REAL google.realtime.RealtimeModel opens a session; the
//      config it passes to live.connect carries contextWindowCompression.
//      Presence control: without the option, the same sensor sees none.
//   3. The other engines are untouched: the Grok / GPT-Live builders never carry it.
import assert from 'node:assert/strict';

import { initializeLogger } from '@livekit/agents';
import * as google from '@livekit/agents-plugin-google';

import { GEMINI_CONTEXT_WINDOW_COMPRESSION, geminiModelOptions } from '../src/gemini-live.js';
import { gptLiveModelOptions } from '../src/gpt-live.js';
import { grokModelOptions } from '../src/grok-connection.js';
import { GEMINI_CONTEXT_COMPRESSION, geminiLiveOptions, grokOptions } from '../src/realtime-provider.js';
import { mapGemini, resolveVoiceProfile } from '../src/voice-profile.js';

initializeLogger({ pretty: false, level: 'fatal' });

let groups = 0;
const ok = (m: string) => {
  groups++;
  console.log(`  ok - ${m}`);
};

const ENV = { GOOGLE_API_KEY: 'test-key' };
const cfg = { voice: 'coral', primaryLanguage: 'fr' } as never;
const ctx = { model: 'gpt-realtime-2.1', speed: 1, primaryLanguage: 'fr', webhookMode: false };

// ── 1. The options ───────────────────────────────────────────────────────
// Voice v2: tamara-voice's value (one source), int64 counts as strings for @google/genai.
const WANT = {
  triggerTokens: String(GEMINI_CONTEXT_COMPRESSION.triggerTokens),
  slidingWindow: { targetTokens: String(GEMINI_CONTEXT_COMPRESSION.slidingWindow.targetTokens) },
};
assert.ok(Number(WANT.triggerTokens) > Number(WANT.slidingWindow.targetTokens), 'trigger above target');
assert.deepEqual(GEMINI_CONTEXT_WINDOW_COMPRESSION, WANT);
for (const bargeIn of [true, false]) {
  const mapped = mapGemini(resolveVoiceProfile({ bargeIn } as never), ctx);
  const base = geminiLiveOptions(cfg, ENV);
  const got = geminiModelOptions(base, mapped, 'Kore');
  const { contextWindowCompression: _pkg, ...baseRest } = base;
  // agent.ts before this change, inline.
  const before = {
    ...baseRest,
    language: mapped.language,
    realtimeInputConfig: {
      automaticActivityDetection: mapped.automaticActivityDetection,
      ...(mapped.activityHandling ? { activityHandling: mapped.activityHandling } : {}),
    },
    voice: 'Kore',
  };
  const { contextWindowCompression, ...rest } = got;
  assert.equal(JSON.stringify(rest), JSON.stringify(before), `bargeIn ${bargeIn}: everything else byte-identical`);
  assert.deepEqual(contextWindowCompression, WANT);
}
ok("options: the previous inline options, byte-identical, + tamara-voice's contextWindowCompression");

// ── 2. Behaviour: what the plugin sends to live.connect ──────────────────
async function connectConfig(options: Record<string, unknown>): Promise<Record<string, unknown>> {
  const model = new google.realtime.RealtimeModel(options as never);
  const sess = model.session() as unknown as {
    client: { live: { connect(p: { model: string; config: Record<string, unknown> }): Promise<unknown> } };
    on(e: string, f: () => void): void;
    close(): Promise<void>;
  };
  sess.on('error', () => {});
  const seen = new Promise<Record<string, unknown>>((resolve) => {
    // Replaced before the session's main task reaches connect (it awaits first).
    sess.client.live.connect = (p) => {
      resolve(p.config);
      return new Promise(() => {}); // never opens: no network
    };
  });
  const config = await Promise.race([seen, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('connect never called')), 5_000))]);
  void sess.close();
  return config;
}

const mapped = mapGemini(resolveVoiceProfile({} as never), ctx);
const withIt = await connectConfig(geminiModelOptions(geminiLiveOptions(cfg, ENV), mapped, 'Kore'));
assert.deepEqual(withIt.contextWindowCompression, WANT, 'the connect config carries the compression');
assert.equal((withIt.speechConfig as { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } }).voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');
// Presence control: the same sensor, the option removed → no compression in the config.
const { contextWindowCompression: _drop, ...without } = geminiModelOptions(geminiLiveOptions(cfg, ENV), mapped, 'Kore');
// (tamara-voice's geminiLiveOptions also carries it: the sensor needs it off both.)
const withoutIt = await connectConfig(without);
assert.equal(withoutIt.contextWindowCompression, undefined, 'presence control: without the option the config has none');
assert.ok(withoutIt.realtimeInputConfig, 'presence: the sensor reads the real config');
ok('behaviour: the real plugin passes contextWindowCompression to live.connect; none without the option');

// ── 3. Other engines untouched ───────────────────────────────────────────
const grok = grokModelOptions(grokOptions({ voice: 'eve' } as never, { XAI_API_KEY: 'test-key' }), {}, 'eve');
assert.ok(!('contextWindowCompression' in grok));
const live = gptLiveModelOptions({ voice: 'marin', instructions: 'Mock rules.' }, 'marin', { OPENAI_API_KEY: 'test-key' });
assert.ok(!('contextWindowCompression' in live));
ok('Grok / GPT-Live options never carry the Gemini compression');

console.log(`gemini-context-compression: all assertions passed (${groups} groups)`);
process.exit(0);
