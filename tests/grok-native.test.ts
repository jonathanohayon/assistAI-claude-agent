// Grok native fields (voice v2, tamara-voice 0.6.0): the PACKAGE's grokNative
// decides the content; the worker wires it: `replace` at start + after every
// reconnect, `inputAudioTranscription` (keyterms + language_hint), the native
// `speed`. Mock data only. Run with:  npx tsx tests/grok-native.test.ts
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';

import * as xai from '@livekit/agents-plugin-xai';

import {
  baseLanguage,
  callLanguage,
  grokSpeedOption,
  grokTranscriptionOption,
  installGrokReplace,
} from '../src/grok-native.js';
import { DEFAULT_VOICE_PROFILE, grokNative, mapGrok, mapOpenAI, profileInstructions, resolveVoiceProfile } from '../src/voice-profile.js';

const P = (term: string, sayAs: string) => ({ term, sayAs });
const ctx = (primaryLanguage: string | null | undefined = 'fr') => ({ model: 'm', speed: 1, primaryLanguage, webhookMode: false });

// ── callLanguage = tamara-voice's own call language (mapOpenAI.transcriptionLanguage) ──
for (const languageHint of ['auto', 'fr', 'en', 'he']) {
  for (const primaryLanguage of ['fr', 'en', 'he', '', null, undefined, 'fr-FR']) {
    const p = resolveVoiceProfile({ languageHint });
    assert.equal(callLanguage(p.languageHint, primaryLanguage), mapOpenAI(p, ctx(primaryLanguage)).transcriptionLanguage);
  }
}
assert.equal(baseLanguage('fr-FR'), 'fr');
assert.equal(baseLanguage(undefined), '');

// ── The transcription option ──
const def = grokNative(DEFAULT_VOICE_PROFILE, ctx('fr'));
assert.deepEqual(def.transcription, { language_hint: 'fr' });
assert.equal('replace' in def, false);
assert.deepEqual(grokTranscriptionOption(def), { inputAudioTranscription: { language_hint: 'fr' } });
const he = grokNative(DEFAULT_VOICE_PROFILE, ctx('he'));
assert.deepEqual(he.transcription, {}, 'no Hebrew hint');
assert.deepEqual(grokTranscriptionOption(he), {}, 'nothing to send: the option is left out');
const kt = grokNative(resolveVoiceProfile({ keyTerms: ['Ashdod', 'x'.repeat(51)] }), ctx('he'));
assert.deepEqual(grokTranscriptionOption(kt), { inputAudioTranscription: { keyterms: ['Ashdod'] } });

// ── It reaches the real xAI plugin (1.12), with the native speed ──
type Opts = { _options: { inputAudioTranscription: unknown; speed?: number } };
const built = (extra: Record<string, unknown>) => new xai.realtime.RealtimeModel({ apiKey: 'test-key', ...extra }) as unknown as Opts;
assert.deepEqual(built(grokTranscriptionOption(kt))._options.inputAudioTranscription, { keyterms: ['Ashdod'] });
assert.deepEqual(built(grokTranscriptionOption(he))._options.inputAudioTranscription, { model: 'gpt-4o-mini-transcribe' }, 'plugin default kept');
for (const [pace, speed] of [['very_slow', 0.85], ['slow', 0.93], ['fast', 1.15], ['very_fast', 1.35]] as const) {
  const m = mapGrok(resolveVoiceProfile({ pace }), ctx());
  assert.equal(m.speed, speed, pace);
  assert.equal(built(grokSpeedOption(m.speed) as never)._options.speed, speed, `${pace}: reaches the plugin`);
}
// The middle stop: no speed from tamara-voice 0.6.0 → no option → the plugin sends none (xAI's default 1.0).
assert.equal(mapGrok(resolveVoiceProfile({ pace: 'normal' }), ctx()).speed, undefined);
assert.deepEqual(grokSpeedOption(undefined), {});
assert.equal(built(grokSpeedOption(undefined) as never)._options.speed, undefined, 'default Grok call: no speed field');

// ── replace + prompt lines: every pronunciation is said one way or the other ──
const prof = resolveVoiceProfile({ pronunciations: [P('Tamara', 'ta-ma-RA'), P('Saint-Malo', 'sin malo'), P('אשדוד', 'Ashdod')] });
const g = grokNative(prof, ctx());
assert.deepEqual(g.replace, { Tamara: 'ta-ma-RA', אשדוד: 'Ashdod' });
const xaiBlock = profileInstructions(prof, 'xai', ctx());
assert.ok(xaiBlock.includes('"Saint-Malo" is pronounced "sin malo"'), 'presence control: the rejected entry stays a prompt line');
assert.ok(!xaiBlock.includes('"Tamara" is pronounced'), 'the replaced entry left the Grok prompt');
for (const x of prof.pronunciations) {
  const native = g.replace?.[x.term] === x.sayAs;
  const prompted = xaiBlock.includes(`"${x.term}" is pronounced "${x.sayAs}"`);
  assert.ok(native !== prompted, `${x.term}: exactly one channel`);
}
for (const provider of ['openai', 'gemini', 'openai_live'] as const) {
  assert.ok(profileInstructions(prof, provider, ctx()).includes('"Tamara" is pronounced'), `${provider} keeps every line`);
}

// ── The session hook: `replace` at start and after every reconnect ──
class FakeSession extends EventEmitter {
  sent: unknown[] = [];
  sendEvent(ev: unknown) {
    this.sent.push(ev);
  }
}
const s1 = new FakeSession();
installGrokReplace(s1 as never, g.replace);
const upd = { type: 'session.update', session: { replace: g.replace } };
assert.deepEqual(s1.sent, [upd]);
s1.emit('session_reconnected', {});
s1.emit('session_reconnected', {});
assert.deepEqual(s1.sent, [upd, upd, upd]);
const s2 = new FakeSession();
installGrokReplace(s2 as never, def.replace);
s2.emit('session_reconnected', {});
assert.deepEqual(s2.sent, []);
assert.equal(s2.listenerCount('session_reconnected'), 0);
const s3 = new FakeSession();
s3.sendEvent = () => {
  throw new Error('closed');
};
assert.doesNotThrow(() => installGrokReplace(s3 as never, { a: 'b' }));
assert.doesNotThrow(() => s3.emit('session_reconnected', {}));

// ── agent.ts wiring (source guard: agent.ts cannot run in a unit test) ──
const agent = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
assert.equal(agent.match(/installGrokReplace\(sess as never, grokNativeFields\.replace\)/g)?.length, 1, 'replace hook');
assert.equal(agent.match(/const grokNativeFields = grokNative\(profile, mapCtx\);/g)?.length, 1, 'the package decides');
assert.equal(agent.match(/\.\.\.grokTranscriptionOption\(grokNativeFields\),/g)?.length, 1, 'transcription option on the Grok model');
assert.equal(agent.match(/\.\.\.grokSpeedOption\(grokMapped\.speed\),/g)?.length, 1, 'native speed on the Grok model');
// The fallback's block is built for the fallback engine (Grok → OpenAI gets its pronunciations back as lines).
// The failover's voice: the one rule for both fallbacks (src/provider-fallback.ts fallbackVoiceFor).
// Back on the first engine: the voice that call started with.
assert.equal(agent.match(/instructions:\s+sessionInstructionsWith\(provider, back \? servedVoice : fallbackVoiceFor\(provider, cfg\.voice\)\)/g)?.length, 1);

console.log('ALL GROK NATIVE TESTS PASSED');
