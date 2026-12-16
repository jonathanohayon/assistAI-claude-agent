// GPT-Live on a French call speaks OpenAI's French GPT-Live voices (voice v2):
// brise (female) / sillage (male) by the account voice's gender. English and
// every other engine: byte-identical. Mock data only.
// Run with:  npx tsx tests/gpt-live-french-voice.test.ts
import assert from 'node:assert/strict';

import { GPT_LIVE_VOICE_BY_LANGUAGE, gptLiveOptions, openaiVoiceGender } from '../src/realtime-provider.js';
import type { RealtimeProvider } from '../src/realtime-provider.js';
import {
  chooseSessionVoice,
  legacySessionVoice,
  resolveSessionVoice,
  voiceLogLine,
} from '../src/voice-resolution.js';

const none = { voiceOverrides: {} };
const fr = (voice: string, extra: Record<string, unknown> = {}) => ({ voice, primaryLanguage: 'fr', ...extra });

// The table and the gender rule are tamara-voice's (0.6.0), the one source.
assert.deepEqual(GPT_LIVE_VOICE_BY_LANGUAGE, { fr: { f: 'brise', m: 'sillage' } });

// ── French: by gender ──
assert.deepEqual(resolveSessionVoice('openai_live', fr('marin'), none, {}), { voice: 'brise', source: 'language' });
assert.deepEqual(resolveSessionVoice('openai_live', fr('cedar'), none, {}), { voice: 'sillage', source: 'language' });
assert.deepEqual(resolveSessionVoice('openai_live', fr('ash'), none, {}), { voice: 'sillage', source: 'language' });
assert.deepEqual(resolveSessionVoice('openai_live', fr('coral'), none, {}), { voice: 'brise', source: 'language' });
assert.deepEqual(resolveSessionVoice('openai_live', fr(' Echo '), none, {}), { voice: 'sillage', source: 'language' });
assert.deepEqual(resolveSessionVoice('openai_live', fr(''), none, {}), { voice: 'brise', source: 'language' });
for (const v of ['ballad', 'verse', 'alloy', 'echo', 'fable', 'onyx', 'ash', 'cedar']) assert.equal(openaiVoiceGender(v), 'm', v);
for (const v of ['marin', 'coral', 'sage', 'shimmer', 'nova', '']) assert.equal(openaiVoiceGender(v), 'f', v);
// An empty primary language is a French call (tamara-voice's call language), as is fr-FR.
assert.equal(resolveSessionVoice('openai_live', { voice: 'cedar', primaryLanguage: '' }, none, {}).voice, 'sillage');
assert.equal(resolveSessionVoice('openai_live', { voice: 'cedar' }, none, {}).voice, 'sillage');
assert.equal(resolveSessionVoice('openai_live', { voice: 'cedar', primaryLanguage: 'fr-FR' }, none, {}).voice, 'sillage');
// The admin languageHint names the call language too.
assert.equal(resolveSessionVoice('openai_live', { voice: 'cedar', primaryLanguage: 'en' }, { voiceOverrides: {}, languageHint: 'fr' }, {}).voice, 'sillage');
assert.equal(resolveSessionVoice('openai_live', { voice: 'cedar', primaryLanguage: 'fr' }, { voiceOverrides: {}, languageHint: 'en' }, {}).voice, 'cedar');
assert.equal(resolveSessionVoice('openai_live', { voice: 'marin', primaryLanguage: 'fr' }, { voiceOverrides: {}, languageHint: 'en' }, {}).voice, 'marin', 'a fr account on an en call: no French voice');

// ── Precedence: override > account brise / sillage > env > language ──
assert.deepEqual(resolveSessionVoice('openai_live', fr('marin'), { voiceOverrides: { openai_live: 'cedar' } }, {}), { voice: 'cedar', source: 'override' });
assert.deepEqual(resolveSessionVoice('openai_live', fr('Sillage'), none, { GPT_LIVE_VOICE: 'marin' }), { voice: 'sillage', source: 'native' });
assert.deepEqual(resolveSessionVoice('openai_live', fr('brise'), none, {}), { voice: 'brise', source: 'native' });
assert.deepEqual(resolveSessionVoice('openai_live', fr('marin'), none, { GPT_LIVE_VOICE: 'vesper' }), { voice: 'vesper', source: 'env' });
assert.deepEqual(resolveSessionVoice('openai_live', fr('marin'), none, { GPT_LIVE_VOICE: '  ' }), { voice: 'brise', source: 'language' });

// ── English: today's chain, byte-identical for every input ──
const VOICES = ['marin', 'cedar', 'ash', 'coral', 'echo', 'sage', 'brise', 'sillage', 'vesper', ' MARIN ', '', 'unknown'];
const ENVS: Array<Record<string, string | undefined>> = [{}, { GPT_LIVE_VOICE: 'vesper' }, { GPT_LIVE_VOICE: '  ' }];
const OVERRIDES: Array<Record<string, string>> = [{}, { openai_live: 'stone' }];
let n = 0;
for (const voice of VOICES) {
  for (const env of ENVS) {
    for (const voiceOverrides of OVERRIDES) {
      for (const cfg of [{ voice, primaryLanguage: 'en' }, { voice, primaryLanguage: 'he' }]) {
        const got = resolveSessionVoice('openai_live', cfg, { voiceOverrides }, env);
        assert.equal(got.voice, legacySessionVoice('openai_live', cfg, { voiceOverrides }, env), JSON.stringify({ cfg, env, voiceOverrides }));
        assert.notEqual(got.source, 'language');
        n++;
      }
    }
  }
}
assert.equal(n, VOICES.length * ENVS.length * OVERRIDES.length * 2);
// Presence control for the equivalence: on a French call the same oracle DOES differ.
assert.notEqual(resolveSessionVoice('openai_live', fr('marin'), none, {}).voice, legacySessionVoice('openai_live', { voice: 'marin', primaryLanguage: 'en' }, none, {}));
assert.equal(gptLiveOptions({ voice: 'marin' }, {}).voice, 'marin');
// The worker's voice IS the package's for a French call (one source).
for (const voice of VOICES) for (const env of ENVS) {
  assert.equal(resolveSessionVoice('openai_live', fr(voice), none, env).voice, gptLiveOptions({ voice, primaryLanguage: 'fr' }, env).voice, voice);
}

// ── Every other engine: unchanged on a French call ──
for (const provider of ['openai', 'gemini', 'xai'] as RealtimeProvider[]) {
  for (const voice of VOICES) {
    for (const env of ENVS) {
      assert.equal(resolveSessionVoice(provider, fr(voice), none, env).voice, legacySessionVoice(provider, fr(voice), none, env));
      assert.notEqual(resolveSessionVoice(provider, fr(voice), none, env).source, 'language');
    }
  }
}

// ── The log line names the new source ──
assert.equal(chooseSessionVoice('openai_live', fr('cedar'), none, {}).logLine, '[voice] provider=openai_live voice=sillage source=language');
assert.equal(voiceLogLine('openai_live', { voice: 'brise', source: 'language' }), '[voice] provider=openai_live voice=brise source=language');

console.log('ALL GPT-LIVE FRENCH VOICE TESTS PASSED');
