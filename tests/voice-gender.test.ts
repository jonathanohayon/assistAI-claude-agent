// The SERVED voice's gender (the Hebrew holding phrase), from tamara-voice's
// data only; the account voice's gender when the package has none.
// Mock data only. Run with:  npx tsx tests/voice-gender.test.ts
import assert from 'node:assert/strict';

import { knownVoiceGender, servedVoiceGender } from '../src/voice-gender.js';
import { resolveSessionVoice } from '../src/voice-resolution.js';
import { DEFAULT_VOICE_PROFILE, profileInstructions } from '../src/voice-profile.js';

// ── Known served voices ──
assert.equal(knownVoiceGender('openai', 'cedar'), 'm');
assert.equal(knownVoiceGender('openai', 'ash'), 'm');
assert.equal(knownVoiceGender('openai', 'marin'), 'f');
assert.equal(knownVoiceGender('openai', 'coral'), 'f');
assert.equal(knownVoiceGender('openai_live', 'sillage'), 'm');
assert.equal(knownVoiceGender('openai_live', 'brise'), 'f');
assert.equal(knownVoiceGender('openai_live', 'cedar'), 'm');
assert.equal(knownVoiceGender('xai', 'rex'), 'm');
assert.equal(knownVoiceGender('xai', 'Rex'), 'm');
assert.equal(knownVoiceGender('xai', 'eve'), 'f');
assert.equal(knownVoiceGender('xai', 'ara'), 'f');
assert.equal(knownVoiceGender('gemini', 'Charon'), 'm');
assert.equal(knownVoiceGender('gemini', 'Achird'), 'm');
assert.equal(knownVoiceGender('gemini', 'Kore'), 'f');
// No package data → null (the caller falls back to the account voice).
for (const [p, v] of [['xai', 'leo'], ['gemini', 'Puck'], ['openai_live', 'stone'], ['openai', 'custom-voice'], ['openai', '']] as const) {
  assert.equal(knownVoiceGender(p, v), null, `${p} ${v}`);
}

// ── The served voice wins over the account voice ──
assert.deepEqual(servedVoiceGender('xai', 'rex', 'marin'), { gender: 'm', source: 'served' });
assert.deepEqual(servedVoiceGender('openai_live', 'brise', 'cedar'), { gender: 'f', source: 'served' });
// Unknown served voice: the account voice's gender, said by `source`.
assert.deepEqual(servedVoiceGender('xai', 'leo', 'cedar'), { gender: 'm', source: 'account' });
assert.deepEqual(servedVoiceGender('xai', 'leo', 'marin'), { gender: 'f', source: 'account' });

// ── End to end: a Grok admin override `rex` on a female account → the male Hebrew holding phrase ──
const served = resolveSessionVoice('xai', { voice: 'marin', primaryLanguage: 'he' }, { voiceOverrides: { xai: 'rex' } }, {});
assert.deepEqual(served, { voice: 'rex', source: 'override' });
const ctx = { model: 'm', speed: 1, primaryLanguage: 'he', webhookMode: false, slowTools: true };
const male = profileInstructions(DEFAULT_VOICE_PROFILE, 'xai', { ...ctx, voiceGender: servedVoiceGender('xai', served.voice, 'marin').gender });
assert.ok(male.includes('רגע אחד, אני בודק.'), 'male holding phrase');
// Presence control: the account voice alone (no override) gives the female phrase.
const noOverride = resolveSessionVoice('xai', { voice: 'marin', primaryLanguage: 'he' }, { voiceOverrides: {} }, {});
const female = profileInstructions(DEFAULT_VOICE_PROFILE, 'xai', { ...ctx, voiceGender: servedVoiceGender('xai', noOverride.voice, 'marin').gender });
assert.ok(female.includes('רגע אחד, אני בודקת.'), 'female holding phrase');

console.log('ALL VOICE GENDER TESTS PASSED');
