import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { RealtimeProvider } from '../src/realtime-provider.js';
import {
  chooseSessionVoice,
  legacySessionVoice,
  logSessionVoice,
  resolveSessionVoice,
  voiceLogLine,
} from '../src/voice-resolution.js';

const PROVIDERS: RealtimeProvider[] = ['openai', 'gemini', 'xai'];
const OPENAI_VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'onyx', 'nova', 'sage', 'shimmer', 'verse', 'marin', 'cedar'];
// Edge inputs: engine-native names, casing, padding, empty, unknown.
const EXTRA_VOICES = ['Kore', 'Puck', 'eve', 'Rex', ' marin ', 'MARIN', '', 'unknown-voice'];
const OVERRIDE_CASES: Array<Record<string, string>> = [
  {},
  { openai: 'ash', gemini: 'Zephyr', xai: 'ara' },
  { gemini: 'Leda' },
  { xai: 'leo' },
  { openai: 'sage' },
];
const ENV_CASES: Array<Record<string, string | undefined>> = [
  {},
  { GEMINI_VOICE: 'Puck', GROK_VOICE: 'sal' },
  { GEMINI_VOICE: '  ', GROK_VOICE: '' },
];

// Equivalence: the resolved voice is byte-identical to the old inline expressions, for every input.
let checked = 0;
for (const provider of PROVIDERS) {
  for (const voice of [...OPENAI_VOICES, ...EXTRA_VOICES]) {
    for (const voiceOverrides of OVERRIDE_CASES) {
      for (const env of ENV_CASES) {
        const cfg = { voice, primaryLanguage: 'fr' };
        const profile = { voiceOverrides };
        const got = resolveSessionVoice(provider, cfg, profile, env);
        const want = legacySessionVoice(provider, cfg, profile, env);
        assert.equal(got.voice, want, `${provider} ${JSON.stringify({ voice, voiceOverrides, env })}`);
        assert.equal(chooseSessionVoice(provider, cfg, profile, env).voice, want);
        checked++;
      }
    }
  }
}
assert.ok(checked >= 3 * 21 * 5 * 3);

// The legacy oracle matches the literal old agent.ts expressions on known values.
assert.equal(legacySessionVoice('openai', { voice: 'marin' }, { voiceOverrides: {} }, {}), 'marin');
assert.equal(legacySessionVoice('gemini', { voice: 'marin' }, { voiceOverrides: {} }, {}), 'Sulafat');
assert.equal(legacySessionVoice('xai', { voice: 'cedar' }, { voiceOverrides: {} }, {}), 'rex');

// Sources: each branch is labelled.
const none = { voiceOverrides: {} };
assert.deepEqual(resolveSessionVoice('openai', { voice: 'marin' }, none, {}), { voice: 'marin', source: 'column' });
assert.deepEqual(resolveSessionVoice('openai', { voice: 'marin' }, { voiceOverrides: { openai: 'ash' } }, {}), { voice: 'ash', source: 'override' });
assert.deepEqual(resolveSessionVoice('xai', { voice: 'marin' }, { voiceOverrides: { xai: 'ara' } }, {}), { voice: 'ara', source: 'override' });
assert.deepEqual(resolveSessionVoice('xai', { voice: 'marin' }, none, {}), { voice: 'eve', source: 'mapped' });
assert.deepEqual(resolveSessionVoice('xai', { voice: 'ash' }, none, {}), { voice: 'rex', source: 'gender_fallback' });
assert.deepEqual(resolveSessionVoice('xai', { voice: 'nova' }, none, {}), { voice: 'eve', source: 'gender_fallback' });
assert.deepEqual(resolveSessionVoice('xai', { voice: 'Rex' }, none, {}), { voice: 'rex', source: 'native' });
assert.deepEqual(resolveSessionVoice('xai', { voice: 'marin' }, none, { GROK_VOICE: 'sal' }), { voice: 'sal', source: 'env' });
assert.deepEqual(resolveSessionVoice('gemini', { voice: 'marin' }, { voiceOverrides: { gemini: 'Leda' } }, {}), { voice: 'Leda', source: 'override' });
assert.deepEqual(resolveSessionVoice('gemini', { voice: 'cedar' }, none, {}), { voice: 'Achird', source: 'mapped' });
assert.deepEqual(resolveSessionVoice('gemini', { voice: 'echo' }, none, {}), { voice: 'Charon', source: 'gender_fallback' });
assert.deepEqual(resolveSessionVoice('gemini', { voice: 'shimmer' }, none, {}), { voice: 'Kore', source: 'gender_fallback' });
assert.deepEqual(resolveSessionVoice('gemini', { voice: 'Kore' }, none, { GEMINI_VOICE: 'Puck' }), { voice: 'Kore', source: 'native' });
assert.deepEqual(resolveSessionVoice('gemini', { voice: 'marin' }, none, { GEMINI_VOICE: 'Puck' }), { voice: 'Puck', source: 'env' });
// A blank env var is ignored, as in the options builders.
assert.equal(resolveSessionVoice('gemini', { voice: 'marin' }, none, { GEMINI_VOICE: '  ' }).source, 'mapped');

// Log line: pinned format, voice names only (no call id, number or tenant).
const LINE = /^\[voice\] provider=(openai|gemini|xai) voice=[A-Za-z0-9._?-]{1,40} source=(override|native|env|mapped|gender_fallback|column)$/;
for (const provider of PROVIDERS) {
  for (const voice of OPENAI_VOICES) {
    const line = chooseSessionVoice(provider, { voice }, none, {}).logLine;
    assert.match(line, LINE);
  }
}
assert.equal(voiceLogLine('xai', { voice: 'ara', source: 'override' }), '[voice] provider=xai voice=ara source=override');
assert.equal(voiceLogLine('xai', { voice: 'eve', source: 'mapped' }), '[voice] provider=xai voice=eve source=mapped');
// A strange override cannot break the line onto two lines.
assert.match(voiceLogLine('openai', { voice: 'a b\nc', source: 'override' }), LINE);

// Fail-open: a throwing resolution keeps today's voice and still yields a line.
const boom = () => {
  throw new Error('injected');
};
for (const provider of PROVIDERS) {
  const cfg = { voice: 'marin' };
  const profile = { voiceOverrides: { xai: 'ara' } };
  const r = chooseSessionVoice(provider, cfg, profile, {}, boom);
  assert.equal(r.voice, legacySessionVoice(provider, cfg, profile, {}));
  assert.equal(r.logLine, `[voice] provider=${provider} source=unresolved`);
}
// A throwing logger never propagates.
assert.doesNotThrow(() =>
  logSessionVoice('[voice] provider=openai voice=marin source=column', () => {
    throw new Error('injected');
  }),
);
const seen: string[] = [];
logSessionVoice('[voice] provider=openai voice=marin source=column', (l) => seen.push(l));
assert.deepEqual(seen, ['[voice] provider=openai voice=marin source=column']);

// Source guard: agent.ts speaks the resolved voice on all three engines and logs it after the provider log.
const here = dirname(fileURLToPath(import.meta.url));
const agent = readFileSync(resolve(here, '../agent.ts'), 'utf8');
// B: one builder for the three engines; the first session gets the resolved voice.
// OpenAI inline; Gemini and Grok through their builders (src/gemini-live.ts, src/grok-connection.ts),
// whose voice argument is checked behaviourally in their own tests.
assert.equal(agent.match(/voice: voiceName,/g)?.length, 1);
assert.equal(agent.match(/geminiModelOptions\(geminiLiveOptions\(cfg, process\.env\), geminiMapped, voiceName, cfg\.callLanguages\)/g)?.length, 1);
assert.equal(agent.match(/grokModelOptions\(grokOptions\(cfg, process\.env\), grokMapped, voiceName\)/g)?.length, 1);
assert.equal(agent.match(/buildRealtimeModel\(realtimeProvider, sessionVoice\.voice\)/g)?.length, 1);
assert.ok(!/profile\.voiceOverrides\.(openai|gemini|xai)/.test(agent), 'no inline voice override left in agent.ts');
const providerLog = agent.indexOf("'realtime_provider',");
const voiceLog = agent.indexOf('logSessionVoice(sessionVoice.logLine);');
assert.ok(providerLog > 0 && voiceLog > providerLog, 'voice line comes right after the provider log');

console.log(`voice-resolution: OK (${checked} equivalence cases)`);
