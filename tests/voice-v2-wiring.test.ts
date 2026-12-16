// Voice v2 (tamara-voice 0.6.0) through the worker: the call context the
// worker builds (slow tools, the voice's gender), the holding sentence, the
// pacing sentences, the default prompt byte-identical. Mock data only.
// Run with:  npx tsx tests/voice-v2-wiring.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { holdingPhrase } from 'tamara-voice/engine';

import { stallLine } from '../src/agent-webhook.js';
import { openaiVoiceGender } from '../src/realtime-provider.js';
import type { RealtimeProvider } from '../src/realtime-provider.js';
import { DEFAULT_VOICE_PROFILE, PROMPT_LANGUAGE, mapOpenAI, profileInstructions, resolveVoiceProfile } from '../src/voice-profile.js';
import type { MapContext } from '../src/voice-profile.js';

const ENGINES: RealtimeProvider[] = ['openai', 'gemini', 'xai', 'openai_live'];
const ctx = (o: Partial<MapContext> = {}): MapContext => ({ model: 'gpt-realtime-2.1', speed: 1, primaryLanguage: 'fr', webhookMode: false, ...o });

// ── The holding phrase = the worker's existing holding line (one wording) ──
for (const lang of ['fr', 'en', 'he']) assert.equal(holdingPhrase(lang, 'f'), stallLine(lang), lang);
assert.equal(holdingPhrase('he', 'm'), 'רגע אחד, אני בודק.');

// ── Default profile, no slow tools: no block on any engine (today's prompt) ──
for (const e of ENGINES) {
  assert.equal(profileInstructions(DEFAULT_VOICE_PROFILE, e, ctx()), '', e);
  assert.equal(profileInstructions(DEFAULT_VOICE_PROFILE, e, ctx({ slowTools: false, voiceGender: 'm' })), '', `${e}: explicit false`);
}
assert.equal(mapOpenAI(DEFAULT_VOICE_PROFILE, ctx()).speed, 1, 'default OpenAI speed unchanged');

// ── Slow tools: the holding line, in the call language and the voice's gender ──
for (const e of ENGINES) {
  const fr = profileInstructions(DEFAULT_VOICE_PROFILE, e, ctx({ slowTools: true }));
  assert.ok(fr.includes('« Un instant, je vérifie. »'), `${e}: holding line`);
  assert.ok(fr.includes('never twice in a row'), `${e}: once per lookup`);
}
assert.ok(profileInstructions(DEFAULT_VOICE_PROFILE, 'openai_live', ctx({ slowTools: true })).includes('Delegation policy'));
const heM = profileInstructions(DEFAULT_VOICE_PROFILE, 'openai', ctx({ slowTools: true, primaryLanguage: 'he', voiceGender: 'm' }));
assert.ok(heM.includes('אני בודק.'), 'Hebrew, male voice');
const heF = profileInstructions(DEFAULT_VOICE_PROFILE, 'openai', ctx({ slowTools: true, primaryLanguage: 'he', voiceGender: 'f' }));
assert.ok(heF.includes('אני בודקת.'), 'Hebrew, female voice');
assert.equal(openaiVoiceGender('cedar'), 'm');
assert.equal(openaiVoiceGender('marin'), 'f');

// ── Pacing: GPT-Live gets the French sentence on a French call; Grok none; middle stop none ──
const slow = resolveVoiceProfile({ pace: 'slow' });
assert.ok(profileInstructions(slow, 'openai_live', ctx()).includes("Parle un peu plus lentement qu'une conversation normale"));
assert.equal(profileInstructions(slow, 'xai', ctx()), '', 'Grok: native speed, no sentence');
for (const e of ENGINES) assert.equal(profileInstructions(resolveVoiceProfile({ pace: 'normal' }), e, ctx()), '', `${e}: stop 2 sends nothing`);

// ── agent.ts builds the context from the call (source guard) ──
const agent = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
assert.equal(agent.match(/slowTools: cfg\.features\.calendar !== false \|\| cfg\.ordersEnabled === true,/g)?.length, 1);
assert.equal(agent.match(/voiceGender: servedVoiceGender\(provider, servedVoiceName, cfg\.voice\)\.gender,/g)?.length, 1, 'the served voice gives the gender');
assert.equal(agent.match(/instructions: sessionInstructionsWith\(realtimeProvider, servedVoice\),/g)?.length, 1);
assert.equal(agent.match(/promptLanguage: PROMPT_LANGUAGE,/g)?.length, 1);
// The same conditions register the slow tools (presence control of the guard's source).
assert.ok(agent.includes("...(cfg.features.calendar !== false\n            ? [\n                'list_available_dates',"));
assert.ok(agent.includes("...(cfg.ordersEnabled ? ['record_order'] : []),"));

// ── The lock rule in the PROMPT's language (VP Q10): our prompts are French (= the web's PROMPT_LANGUAGE) ──
assert.equal(PROMPT_LANGUAGE, 'fr');
// A French account on an English call: French wording, the English call named.
const lockedEn = resolveVoiceProfile({ languageLock: true, languageHint: 'en' });
const frPrompt = profileInstructions(lockedEn, 'openai', ctx({ primaryLanguage: 'fr', promptLanguage: PROMPT_LANGUAGE }));
assert.ok(frPrompt.includes("Langue : parle uniquement en anglais pendant tout l'appel"), 'French wording, the English call named');
assert.ok(!frPrompt.includes('Language: speak only'), 'not the English wording');
// A Hebrew account: ALSO in French, naming « hébreu ».
const lockedHe = resolveVoiceProfile({ languageLock: true });
const hePrompt = profileInstructions(lockedHe, 'openai', ctx({ primaryLanguage: 'he', promptLanguage: PROMPT_LANGUAGE }));
assert.ok(hePrompt.includes("Langue : parle uniquement en hébreu pendant tout l'appel"), 'French wording, Hebrew named');
assert.ok(!hePrompt.includes('שפה:'), 'not the Hebrew wording');
// Presence control: without promptLanguage (the call language), the same calls get the English / Hebrew wording.
assert.ok(profileInstructions(lockedEn, 'openai', ctx({ primaryLanguage: 'fr' })).includes('Language: speak only English'));
assert.ok(profileInstructions(lockedHe, 'openai', ctx({ primaryLanguage: 'he' })).includes('שפה:'));

console.log('ALL VOICE V2 WIRING TESTS PASSED');
