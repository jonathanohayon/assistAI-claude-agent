// Golden fixture of the engine options: every mapping function of
// src/voice-profile.ts and src/realtime-provider.ts over a broad mock input
// set, as one sha256 per case. Captured on main BEFORE the voice code moved
// to the tamara-voice module (fixtures/engine-options-main.json): the move
// must keep every case byte-identical. Mock data only.
// Run with:  npx tsx tests/engine-options.test.ts
// Re-capture (only on main, never to make a change pass):
//   CAPTURE_ENGINE_OPTIONS_FIXTURE=1 npx tsx tests/engine-options.test.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

import {
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_GEMINI_MALE_VOICE,
  DEFAULT_GEMINI_VOICE,
  DEFAULT_GROK_VOICE_MODEL,
  GEMINI_VOICES,
  GROK_VOICES,
  OPENAI_TO_GEMINI_VOICE,
  OPENAI_TO_GROK_VOICE,
  geminiLiveOptions,
  grokOptions,
  openaiReasoning,
  providerLanguageWarning,
  resolveRealtimeProvider,
  withKeyFallback,
} from '../src/realtime-provider.js';
import type { RealtimeProvider } from '../src/realtime-provider.js';
import {
  DEFAULT_VOICE_PROFILE,
  mapGemini,
  mapGrok,
  mapOpenAI,
  mapSession,
  profileInstructions,
  resolveVoiceProfile,
} from '../src/voice-profile.js';
import { SPEAKING_STYLE_MAX, geminiLiveOptions as tvGeminiLiveOptions } from 'tamara-voice/engine';
import { DEFAULT_GEMINI_LIVE_MODEL as TV_DEFAULT_GEMINI_LIVE_MODEL } from 'tamara-voice/catalogue';

type Env = Record<string, string | undefined>;

const FIXTURE = new URL('./fixtures/engine-options-main.json', import.meta.url);

// undefined is kept visible (a key set to undefined is not a missing key).
const ser = (v: unknown) =>
  JSON.stringify({ v }, (_k, x: unknown) => (x === undefined ? '__undefined__' : x instanceof Set ? [...x] : x));
const sha = (v: unknown) => createHash('sha256').update(ser(v)).digest('hex');

const PROVIDERS: RealtimeProvider[] = ['openai', 'gemini', 'xai'];
const LANGS: Array<string | null | undefined> = ['fr', 'en', 'he', 'es', 'zz', null, '', undefined];
const langKey = (l: string | null | undefined) => (l === undefined ? 'undef' : l === null ? 'null' : l === '' ? 'empty' : l);
const MODELS = ['gpt-realtime-2', 'gpt-realtime-2.1', 'gpt-realtime-2.1-mini', 'gpt-4o-realtime-preview'];
const SPEEDS = [1, 0.4, 0.9, 1.1, 1.4, 1.6];
const WEBHOOK = [false, true];

function contexts() {
  const out: Array<{ model: string; speed: number; primaryLanguage: string | null | undefined; webhookMode: boolean }> = [];
  for (const model of MODELS) {
    for (const speed of SPEEDS) {
      for (const primaryLanguage of LANGS) {
        for (const webhookMode of WEBHOOK) out.push({ model, speed, primaryLanguage, webhookMode });
      }
    }
  }
  return out;
}
const CTX = contexts();

// Voice v2: the worker's Gemini default model is gemini-4-live
// (src/realtime-provider.ts). computeCases runs twice: with the worker's
// Gemini options (the run of record) and with tamara-voice v0.5.0's own
// (the legacy view, which must equal main's fixture as before).
type GeminiImpl = { options: typeof geminiLiveOptions; defaultModel: string };
const WORKER_GEMINI: GeminiImpl = { options: geminiLiveOptions, defaultModel: DEFAULT_GEMINI_LIVE_MODEL };
const LEGACY_GEMINI: GeminiImpl = { options: tvGeminiLiveOptions, defaultModel: TV_DEFAULT_GEMINI_LIVE_MODEL };

function computeCases(gemini: GeminiImpl = WORKER_GEMINI): Record<string, string> {
  const cases: Record<string, string> = {};

  // ── Catalogue constants ──
  cases['const|DEFAULT_VOICE_PROFILE'] = sha(DEFAULT_VOICE_PROFILE);
  cases['const|gemini'] = sha({
    DEFAULT_GEMINI_LIVE_MODEL: gemini.defaultModel,
    DEFAULT_GEMINI_VOICE,
    DEFAULT_GEMINI_MALE_VOICE,
    GEMINI_VOICES: [...GEMINI_VOICES],
    OPENAI_TO_GEMINI_VOICE,
  });
  cases['const|grok'] = sha({ DEFAULT_GROK_VOICE_MODEL, GROK_VOICES: [...GROK_VOICES], OPENAI_TO_GROK_VOICE });

  // ── resolveVoiceProfile: raw shapes, invalid and edge values ──
  const many = Array.from({ length: 60 }, (_, i) => `term${i}`);
  const raws: Record<string, unknown> = {
    undefined: undefined,
    null: null,
    string: 'x',
    number: 3,
    array: [1, 2],
    empty: {},
    default: { ...DEFAULT_VOICE_PROFILE },
    sensLow: { turnSensitivity: 0 },
    sensHigh: { turnSensitivity: 6 },
    sensFloat: { turnSensitivity: 2.5 },
    sensString: { turnSensitivity: '4' },
    bargeString: { bargeIn: 'false' },
    bargeFalse: { bargeIn: false },
    keyTerms: { keyTerms: ['  ', 'Tamara', 3, '', 'Ashdod'] },
    keyTermsMany: { keyTerms: many },
    langHint: { languageHint: 'he' },
    langHintBad: { languageHint: 'es' },
    overrides: { voiceOverrides: { openai: ' cedar ', gemini: 'Leda', xai: '  ', other: 'x' } },
    overridesBad: { voiceOverrides: 'marin' },
    minInterruption: { minInterruptionMs: 0 },
    minInterruptionHigh: { minInterruptionMs: 2001 },
    idle: { idleHangupSec: 9 },
    idleOk: { idleHangupSec: 120 },
    maxDur: { maxDurationMin: 61 },
    maxDurOk: { maxDurationMin: 1 },
    paceBad: { pace: 'very_slow' },
    pron: { pronunciations: [{ term: 'Tamara', sayAs: 'ta-MA-ra' }, { term: 1, sayAs: 'x' }, null, { term: 'a' }] },
    pronMany: { pronunciations: many.map((t) => ({ term: t, sayAs: t.toUpperCase() })) },
    fillersBad: { fillers: 0 },
    style: { speakingStyle: 'x'.repeat(400) },
    styleBad: { speakingStyle: 12 },
    lock: { languageLock: true },
    turnModeBad: { openaiTurnMode: 'vad' },
    eagernessBad: { openaiEagerness: 'max' },
    noiseBad: { openaiNoiseReduction: 'on' },
    reasoningBad: { openaiReasoning: 'xhigh' },
    grokBad: { grokReasoning: 'low' },
  };
  for (const [name, raw] of Object.entries(raws)) cases[`resolve|${name}`] = sha(resolveVoiceProfile(raw));

  // ── Engine maps: sensitivity × barge-in × pace × turn mode × eagerness,
  //    each case hashing noise × reasoning × grok reasoning × every context ──
  for (const turnSensitivity of [1, 2, 3, 4, 5, 0, 7]) {
    for (const bargeIn of [true, false]) {
      for (const pace of ['slow', 'normal', 'fast'] as const) {
        for (const openaiTurnMode of ['server_vad', 'semantic_vad'] as const) {
          for (const openaiEagerness of ['auto', 'low', 'medium', 'high'] as const) {
            for (const minInterruptionMs of [500, 200]) {
              const outs: unknown[] = [];
              for (const openaiNoiseReduction of ['off', 'near_field', 'far_field'] as const) {
                for (const openaiReasoning of ['default', 'none', 'low', 'medium', 'high'] as const) {
                  for (const grokReasoning of ['high', 'none'] as const) {
                    const p = {
                      ...DEFAULT_VOICE_PROFILE,
                      turnSensitivity,
                      bargeIn,
                      pace,
                      openaiTurnMode,
                      openaiEagerness,
                      minInterruptionMs,
                      openaiNoiseReduction,
                      openaiReasoning,
                      grokReasoning,
                    };
                    outs.push(mapSession(p));
                    for (const ctx of CTX) outs.push(mapOpenAI(p, ctx), mapGemini(p, ctx), mapGrok(p, ctx));
                  }
                }
              }
              const key = `map|s${turnSensitivity}|${bargeIn ? 'barge' : 'nobarge'}|${pace}|${openaiTurnMode}|${openaiEagerness}|mi${minInterruptionMs}`;
              cases[key] = sha(outs);
            }
          }
        }
      }
    }
  }

  // ── Instruction lines: language hint × lock × fillers × pace × style × terms ──
  for (const languageHint of ['auto', 'fr', 'he', 'en'] as const) {
    for (const languageLock of [false, true]) {
      for (const fillers of [true, false]) {
        for (const pace of ['slow', 'normal', 'fast'] as const) {
          for (const speakingStyle of ['', '   ', '  warm, concise  ']) {
            for (const terms of ['none', 'some'] as const) {
              const p = {
                ...DEFAULT_VOICE_PROFILE,
                languageHint,
                languageLock,
                fillers,
                pace,
                speakingStyle,
                keyTerms: terms === 'some' ? ['Tamara', 'Ashdod'] : [],
                pronunciations: terms === 'some' ? [{ term: 'Tamara', sayAs: 'ta-MA-ra' }] : [],
              };
              const outs: unknown[] = [];
              for (const provider of PROVIDERS) {
                for (const ctx of CTX) {
                  outs.push(profileInstructions(p, provider, ctx));
                  outs.push(mapOpenAI(p, ctx).transcriptionLanguage, mapGemini(p, ctx).language);
                }
              }
              const key = `instr|${languageHint}|${languageLock ? 'lock' : 'free'}|${fillers ? 'fill' : 'nofill'}|${pace}|style${speakingStyle.length}|${terms}`;
              cases[key] = sha(outs);
            }
          }
        }
      }
    }
  }

  // ── resolveRealtimeProvider: tenant setting × REALTIME_PROVIDER ──
  const providerCfgs: Array<string | null | undefined> = [undefined, null, '', 'openai', 'gemini', 'xai', ' XAI ', 'Gemini', 'gemni'];
  const providerEnvs: Array<string | undefined> = [undefined, '', '  ', 'openai', ' Gemini ', 'xai', 'gemni'];
  for (const c of providerCfgs) {
    for (const e of providerEnvs) {
      const env: Env = e === undefined ? {} : { REALTIME_PROVIDER: e };
      cases[`provider|${langKey(c)}|${langKey(e)}`] = sha(resolveRealtimeProvider(c, env));
    }
  }

  // ── withKeyFallback: provider × key env ──
  const keyEnvs: Record<string, Env> = {
    none: {},
    blank: { OPENAI_API_KEY: ' ', GOOGLE_API_KEY: '  ', XAI_API_KEY: '' },
    google: { GOOGLE_API_KEY: 'g' },
    xai: { XAI_API_KEY: ' x ' },
    both: { GOOGLE_API_KEY: 'g', XAI_API_KEY: 'x' },
  };
  for (const provider of PROVIDERS) {
    for (const [name, env] of Object.entries(keyEnvs)) cases[`keyFallback|${provider}|${name}`] = sha(withKeyFallback(provider, env));
  }

  // ── openaiReasoning ──
  for (const model of [...MODELS, '', 'GPT-REALTIME-2.1']) cases[`openaiReasoning|${model}`] = sha(openaiReasoning(model));

  // ── providerLanguageWarning ──
  for (const provider of PROVIDERS) {
    for (const l of LANGS) cases[`langWarning|${provider}|${langKey(l)}`] = sha(providerLanguageWarning(provider, l));
  }

  // ── geminiLiveOptions / grokOptions: voice × language × env ──
  const voices: Array<string | null | undefined> = [
    undefined, null, '', '  ', 'marin', 'cedar', 'coral', 'echo', 'ash', 'shimmer', 'sage',
    'Aoede', 'aoede', ' Kore ', 'Charon', 'eve', 'Rex', ' leo ', 'unknown',
  ];
  const geminiEnvs: Record<string, Env> = {
    none: {},
    voice: { GEMINI_VOICE: ' Leda ' },
    voiceBlank: { GEMINI_VOICE: '  ' },
    model: { GEMINI_LIVE_MODEL: 'gemini-3.1-flash-live-preview' },
    modelBlank: { GEMINI_LIVE_MODEL: '  ' },
    key: { GOOGLE_API_KEY: ' k ' },
    keyBlank: { GOOGLE_API_KEY: '  ' },
    all: { GEMINI_VOICE: 'Puck', GEMINI_LIVE_MODEL: 'm', GOOGLE_API_KEY: 'k', GROK_VOICE: 'ara' },
  };
  const grokEnvs: Record<string, Env> = {
    none: {},
    voice: { GROK_VOICE: ' sal ' },
    voiceBlank: { GROK_VOICE: '  ' },
    model: { GROK_VOICE_MODEL: 'grok-voice-latest' },
    modelBlank: { GROK_VOICE_MODEL: '  ' },
    key: { XAI_API_KEY: ' k ' },
    keyBlank: { XAI_API_KEY: '  ' },
    all: { GROK_VOICE: 'ara', GROK_VOICE_MODEL: 'm', XAI_API_KEY: 'k', GEMINI_VOICE: 'Puck' },
  };
  for (const voice of voices) {
    for (const [name, env] of Object.entries(geminiEnvs)) {
      const outs = LANGS.map((primaryLanguage) => gemini.options({ voice, primaryLanguage }, env));
      outs.push(gemini.options({ voice }, env));
      cases[`gemini|${langKey(voice)}|${name}`] = sha(outs);
    }
    for (const [name, env] of Object.entries(grokEnvs)) {
      const cfgHe = { voice, primaryLanguage: 'he' };
      cases[`grok|${langKey(voice)}|${name}`] = sha([grokOptions({ voice }, env), grokOptions(cfgHe, env)]);
    }
  }
  cases['gemini|noVoiceKey|none'] = sha(gemini.options({}, {}));
  cases['grok|noVoiceKey|none'] = sha(grokOptions({}, {}));

  return cases;
}

const cases = computeCases(LEGACY_GEMINI);
const workerCases = computeCases(WORKER_GEMINI);

if (process.env['CAPTURE_ENGINE_OPTIONS_FIXTURE'] === '1') {
  writeFileSync(FIXTURE, `${JSON.stringify({ cases }, null, 1)}\n`);
  console.log(`captured ${Object.keys(cases).length} cases`);
} else {
  const fixtureText = readFileSync(FIXTURE, 'utf8');
  const main = JSON.parse(fixtureText) as { cases: Record<string, string> };

  // tamara-voice v0.4.1 keeps a served speakingStyle up to SPEAKING_STYLE_MAX
  // (678) instead of cutting it at 300. The ONLY case of this golden that
  // changed is the one whose raw speakingStyle is longer than 300; its main
  // (v0.4.0) hash is kept here, and the fixture differs from main's file on
  // that key alone.
  const CHANGED_BY_V041: Record<string, { mainHash: string; raw: { speakingStyle: string } }> = {
    'resolve|style': {
      mainHash: '12d76a20ff81c18f47099c027556894ae587d7db0189daed10b63b240289d89c',
      raw: { speakingStyle: 'x'.repeat(400) },
    },
  };
  const MAIN_FIXTURE_SHA256 = 'fe2f2fd7943166062a48b3eedcddc74fca5b9f2b9dcae2439f2dcb94261891fd';
  for (const [key, { mainHash, raw }] of Object.entries(CHANGED_BY_V041)) {
    assert.ok(raw.speakingStyle.length > 300 && raw.speakingStyle.length <= SPEAKING_STYLE_MAX, `${key}: style in 301..678`);
    assert.notEqual(cases[key], mainHash, `${key}: differs from main`);
    // The whole difference is the 300 cut: cutting the input at 300 gives main's hash back.
    assert.equal(sha(resolveVoiceProfile({ ...raw, speakingStyle: raw.speakingStyle.slice(0, 300) })), mainHash, `${key}: only the cut changed`);
    assert.equal(resolveVoiceProfile(raw).speakingStyle, raw.speakingStyle, `${key}: kept whole`);
  }
  // Put main's hashes back: the result is main's fixture file, byte for byte,
  // so every other case is unchanged from main.
  const restored = { cases: { ...main.cases } };
  for (const [key, { mainHash }] of Object.entries(CHANGED_BY_V041)) restored.cases[key] = mainHash;
  const restoredText = `${JSON.stringify(restored, null, 1)}\n`;
  assert.equal(restoredText.length, fixtureText.length, 'fixture differs from main only by the listed hashes');
  assert.equal(createHash('sha256').update(restoredText).digest('hex'), MAIN_FIXTURE_SHA256, 'fixture = main except the listed cases');

  assert.deepEqual(Object.keys(cases).sort(), Object.keys(main.cases).sort(), 'same case set as main');
  for (const [key, hash] of Object.entries(main.cases)) assert.equal(cases[key], hash, `${key} differs from main`);
  assert.ok(Object.keys(main.cases).length > 1000, 'broad case set');
  // Gemini 4 Live: the worker's cases differ from the legacy view ONLY on
  // the Gemini model, and only where no GEMINI_LIVE_MODEL env is set.
  const geminiChanged = Object.keys(cases).filter((k) => workerCases[k] !== cases[k]).sort();
  const expectGeminiChanged = Object.keys(cases)
    .filter((k) => k === 'const|gemini' || (k.startsWith('gemini|') && !/\|(model|all)$/.test(k)))
    .sort();
  assert.deepEqual(geminiChanged, expectGeminiChanged, 'Gemini 4 Live changes exactly the Gemini default-model cases');
  assert.equal(DEFAULT_GEMINI_LIVE_MODEL, 'gemini-4-live');
  for (const voice of [undefined, 'marin', 'Kore']) {
    for (const env of [{}, { GEMINI_LIVE_MODEL: '  ' }, { GEMINI_VOICE: 'Puck', GOOGLE_API_KEY: 'k' }] as Env[]) {
      for (const primaryLanguage of LANGS) {
        const w = geminiLiveOptions({ voice, primaryLanguage }, env);
        const l = tvGeminiLiveOptions({ voice, primaryLanguage }, env);
        assert.equal(w.model, 'gemini-4-live');
        assert.equal(l.model, TV_DEFAULT_GEMINI_LIVE_MODEL);
        assert.equal(ser({ ...w, model: 'x' }), ser({ ...l, model: 'x' }), 'only the model differs');
      }
    }
  }
  // The env still wins (presence control: the override reaches the options).
  assert.equal(geminiLiveOptions({}, { GEMINI_LIVE_MODEL: ' gemini-3.8-live ' }).model, 'gemini-3.8-live');
  const unchanged = Object.keys(main.cases).length - Object.keys(CHANGED_BY_V041).length;
  console.log(`GEMINI 4 LIVE: ${geminiChanged.length} Gemini default-model cases changed, nothing else`);
  console.log(`ALL ENGINE-OPTIONS TESTS PASSED (${unchanged} cases byte-identical to main, ${Object.keys(CHANGED_BY_V041).length} changed by v0.4.1)`);
}
