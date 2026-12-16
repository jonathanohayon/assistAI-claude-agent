// Grok native fields (voice v2): pronunciations → xAI `replace`, key terms +
// call language → `audio.input.transcription`, re-sent after reconnect.
// Mock data only. Run with:  npx tsx tests/grok-native.test.ts
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';

import * as xai from '@livekit/agents-plugin-xai';

import {
  XAI_REPLACE_MAX_ENTRIES,
  baseLanguage,
  callLanguage,
  grokNative,
  grokTranscriptionOption,
  installGrokReplace,
  promptProfileFor,
} from '../src/grok-native.js';
import { DEFAULT_VOICE_PROFILE, mapOpenAI, profileInstructions, resolveVoiceProfile } from '../src/voice-profile.js';

const P = (term: string, sayAs: string) => ({ term, sayAs });

// ── callLanguage = tamara-voice's own call language (mapOpenAI.transcriptionLanguage) ──
for (const languageHint of ['auto', 'fr', 'en', 'he']) {
  for (const primaryLanguage of ['fr', 'en', 'he', '', null, undefined, 'fr-FR']) {
    const p = resolveVoiceProfile({ languageHint });
    const want = mapOpenAI(p, { model: 'm', speed: 1, primaryLanguage, webhookMode: false }).transcriptionLanguage;
    assert.equal(callLanguage(p.languageHint, primaryLanguage), want, `${languageHint}/${String(primaryLanguage)}`);
  }
}
assert.equal(baseLanguage('fr-FR'), 'fr');
assert.equal(baseLanguage(undefined), '');

// ── Default profile: only the language hint (a new field on every Grok call, intended) ──
const def = grokNative(DEFAULT_VOICE_PROFILE, 'fr');
assert.deepEqual(def, { transcription: { language_hint: 'fr' }, promptPronunciations: [] });
assert.equal('replace' in def, false);
assert.deepEqual(grokTranscriptionOption(def), { inputAudioTranscription: { language_hint: 'fr' } });
assert.deepEqual(grokNative(DEFAULT_VOICE_PROFILE, 'en').transcription, { language_hint: 'en' });
assert.deepEqual(grokNative(DEFAULT_VOICE_PROFILE, 'fr-FR').transcription, { language_hint: 'fr' });
// Hebrew (not supported by xAI) and unknown languages: no hint, and with nothing
// else the option is left out (the plugin's default transcription stays).
for (const lang of ['he', 'es', '']) {
  const g = grokNative(DEFAULT_VOICE_PROFILE, lang);
  assert.deepEqual(g.transcription, {}, lang);
  assert.deepEqual(grokTranscriptionOption(g), {}, lang);
}

// ── Key terms: native, the prompt line stays ──
const kt = grokNative({ keyTerms: ['Ashdod', '  ', ' Tamara ', 'x'.repeat(51), 'y'.repeat(50)], pronunciations: [] }, 'he');
assert.deepEqual(kt.transcription, { keyterms: ['Ashdod', 'Tamara', 'y'.repeat(50)] });
const many = grokNative({ keyTerms: Array.from({ length: 150 }, (_, i) => `t${i}`), pronunciations: [] }, 'fr');
assert.equal(many.transcription.keyterms?.length, 100);
assert.equal(many.transcription.language_hint, 'fr');

// ── Pronunciations: the key filter ──
const pr = grokNative(
  {
    keyTerms: [],
    pronunciations: [
      P('Tamara', 'ta-ma-RA'), // accepted
      P('אשדוד', 'Ashdod'), // Hebrew letters: accepted
      P("O'Neil Street 12", 'oh neel'), // apostrophe, digits, spaces: accepted
      P('Saint-Malo', 'sin malo'), // hyphen: rejected → prompt line
      P('Dr.', 'docteur'), // punctuation: rejected
      P('tamara', 'again'), // same key, other case: rejected (xAI is case-insensitive)
      P('   ', 'blank'), // empty key: rejected
      P('Empty', '  '), // empty spoken form: rejected
      P('k'.repeat(101), 'long key'), // key > 100: rejected
      P('Value', 'v'.repeat(129)), // value > 128: rejected
      P(' Padded ', 'pad'), // trimmed key accepted
    ],
  },
  'fr',
);
assert.deepEqual(pr.replace, { Tamara: 'ta-ma-RA', אשדוד: 'Ashdod', "O'Neil Street 12": 'oh neel', Padded: 'pad' });
assert.deepEqual(
  pr.promptPronunciations.map((x) => x.term),
  ['Saint-Malo', 'Dr.', 'tamara', '   ', 'Empty', 'k'.repeat(101), 'Value'],
);
// At most 200 native entries; the rest stay prompt lines.
const big = grokNative({ keyTerms: [], pronunciations: Array.from({ length: 205 }, (_, i) => P(`w${i}`, `s${i}`)) }, 'fr');
assert.equal(Object.keys(big.replace ?? {}).length, XAI_REPLACE_MAX_ENTRIES);
assert.equal(big.promptPronunciations.length, 5);

// ── The prompt: on Grok only the rejected entries; every other engine byte-identical ──
const profile = resolveVoiceProfile({ pronunciations: [P('Tamara', 'ta-ma-RA'), P('Saint-Malo', 'sin malo')] });
const g = grokNative(profile, 'fr');
const ctx = { model: 'm', speed: 1, primaryLanguage: 'fr', webhookMode: false };
const xaiBlock = profileInstructions(promptProfileFor(profile, 'xai', g), 'xai', ctx);
assert.ok(xaiBlock.includes('"Saint-Malo" is pronounced "sin malo"'), 'presence control: the rejected entry stays');
assert.ok(!xaiBlock.includes('Tamara'), 'the accepted entry left the Grok prompt');
for (const provider of ['openai', 'gemini', 'openai_live'] as const) {
  assert.equal(promptProfileFor(profile, provider, g), profile, `${provider}: same object`);
  assert.equal(profileInstructions(promptProfileFor(profile, provider, g), provider, ctx), profileInstructions(profile, provider, ctx));
  assert.ok(profileInstructions(promptProfileFor(profile, provider, g), provider, ctx).includes('"Tamara" is pronounced'));
}
// All accepted → no pronunciation block on Grok; default profile → empty block, as before.
const allOk = resolveVoiceProfile({ pronunciations: [P('Tamara', 'ta-ma-RA')] });
assert.ok(!profileInstructions(promptProfileFor(allOk, 'xai', grokNative(allOk, 'fr')), 'xai', ctx).includes('Pronunciation'));
assert.equal(profileInstructions(promptProfileFor(DEFAULT_VOICE_PROFILE, 'xai', def), 'xai', ctx), '');

// ── The session hook: `replace` at start and after every reconnect ──
class FakeSession extends EventEmitter {
  sent: unknown[] = [];
  sendEvent(ev: unknown) {
    this.sent.push(ev);
  }
}
const s1 = new FakeSession();
installGrokReplace(s1 as never, { Tamara: 'ta-ma-RA' });
const upd = { type: 'session.update', session: { replace: { Tamara: 'ta-ma-RA' } } };
assert.deepEqual(s1.sent, [upd]);
s1.emit('session_reconnected', {});
s1.emit('session_reconnected', {});
assert.deepEqual(s1.sent, [upd, upd, upd]);
// No map → nothing sent, no listener.
const s2 = new FakeSession();
installGrokReplace(s2 as never, undefined);
s2.emit('session_reconnected', {});
assert.deepEqual(s2.sent, []);
assert.equal(s2.listenerCount('session_reconnected'), 0);
// A throwing send never escapes (a pronunciation must not end a call).
const s3 = new FakeSession();
s3.sendEvent = () => {
  throw new Error('closed');
};
assert.doesNotThrow(() => installGrokReplace(s3 as never, { a: 'b' }));
assert.doesNotThrow(() => s3.emit('session_reconnected', {}));

// ── The option reaches the real xAI plugin (1.12) as its transcription object ──
type Opts = { _options: { inputAudioTranscription: unknown } };
const withHint = new xai.realtime.RealtimeModel({ apiKey: 'test-key', ...grokTranscriptionOption(kt) }) as unknown as Opts;
assert.deepEqual(withHint._options.inputAudioTranscription, { keyterms: ['Ashdod', 'Tamara', 'y'.repeat(50)] });
const without = new xai.realtime.RealtimeModel({ apiKey: 'test-key', ...grokTranscriptionOption(grokNative(DEFAULT_VOICE_PROFILE, 'he')) }) as unknown as Opts;
assert.deepEqual(without._options.inputAudioTranscription, { model: 'gpt-4o-mini-transcribe' }, 'nothing to send: the plugin default stays');

// ── agent.ts wiring (source guard: agent.ts cannot run in a unit test) ──
const agent = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
assert.equal(agent.match(/installGrokReplace\(sess as never, grokNativeFields\.replace\)/g)?.length, 1, 'replace hook');
assert.equal(agent.match(/\.\.\.grokTranscriptionOption\(grokNativeFields\),/g)?.length, 1, 'transcription option on the Grok model');
assert.equal(agent.match(/promptProfileFor\(profile, realtimeProvider, grokNativeFields\)/g)?.length, 1, 'Grok prompt filter');
assert.equal(agent.match(/instructions: sessionInstructionsWith\(profile\),/g)?.length, 1, 'the fallback keeps every pronunciation line');

console.log('ALL GROK NATIVE TESTS PASSED');
