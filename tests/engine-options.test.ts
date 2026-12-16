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
  grokNative,
  mapGemini,
  mapGrok,
  mapOpenAI,
  mapSession,
  profileInstructions,
  resolveVoiceProfile,
} from '../src/voice-profile.js';
import { SPEAKING_STYLE_MAX, LEGACY_VAD_BY_LEVEL, PACE_FACTOR, clampSpeed, speedFor, paceStop } from 'tamara-voice/engine';
import { PREVIOUS_GEMINI_LIVE_MODEL } from 'tamara-voice/catalogue';
import type { VoiceProfile, MapContext } from '../src/voice-profile.js';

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

// ── Voice v2 (tamara-voice 0.6.0): the EXACT list of changed fields ──
// computeCases runs twice. 'v060' = the installed package as the worker calls
// it. 'v050' = the same outputs with ONLY the listed v2 fields put back to
// their v0.5.0 values (the reverse of each documented change), and the
// v0.5.0 instruction block (legacyProfileInstructions, verbatim). The 'v050'
// view must equal main's fixture byte for byte, so nothing else changed.
// The changed fields:
//  - mapOpenAI: turnDetection.prefix_padding_ms (300 at every level, VP Q1) and
//    speed (the stop's band speed, clamped into [0.9, 1.1]);
//  - mapGemini: automaticActivityDetection.silenceDurationMs (GEMINI_VAD_BY_LEVEL);
//  - mapGrok: speed (native, stops 0 / 1 / 3 / 4 only);
//  - geminiLiveOptions: model (gemini-4-live unless GEMINI_LIVE_MODEL is set),
//    the default silence (600), contextWindowCompression (new);
//  - DEFAULT_GEMINI_LIVE_MODEL;
//  - resolveVoiceProfile: pace accepts the 5 stops (very_slow / very_fast);
//  - profileInstructions: the pace line, the lock line(s), and on Grok the
//    pronunciations grokNative sends as `replace` (checked line by line below).
type View = 'v060' | 'v050';
const OLD_PACES = ['slow', 'normal', 'fast'];
const legacyLevel = (p: VoiceProfile) => LEGACY_VAD_BY_LEVEL[p.turnSensitivity] ?? LEGACY_VAD_BY_LEVEL[3]!;
function oaView(view: View, p: VoiceProfile, ctx: MapContext) {
  const o = mapOpenAI(p, ctx);
  if (view === 'v060') return o;
  const td = { ...o.turnDetection };
  if (td['type'] === 'server_vad') td['prefix_padding_ms'] = legacyLevel(p).prefixMs;
  const pace = (OLD_PACES.includes(p.pace) ? p.pace : 'normal') as keyof typeof PACE_FACTOR;
  return { ...o, turnDetection: td, speed: clampSpeed(ctx.speed * PACE_FACTOR[pace]) };
}
function gemView(view: View, p: VoiceProfile, ctx: MapContext) {
  const g = mapGemini(p, ctx);
  if (view === 'v060') return g;
  return { ...g, automaticActivityDetection: { ...g.automaticActivityDetection, silenceDurationMs: legacyLevel(p).silenceMs } };
}
function grokView(view: View, p: VoiceProfile, ctx: MapContext) {
  const g = mapGrok(p, ctx);
  if (view === 'v060') return g;
  const { speed: _speed, ...rest } = g;
  return rest;
}
function glView(view: View, cfg: Parameters<typeof geminiLiveOptions>[0], env: Env) {
  const o = geminiLiveOptions(cfg, env);
  if (view === 'v060') return o;
  const { contextWindowCompression: _c, ...rest } = o;
  return {
    ...rest,
    model: env['GEMINI_LIVE_MODEL']?.trim() ? o.model : PREVIOUS_GEMINI_LIVE_MODEL,
    realtimeInputConfig: {
      automaticActivityDetection: { ...o.realtimeInputConfig.automaticActivityDetection, silenceDurationMs: 350 },
    },
  };
}
function resolveView(view: View, raw: unknown) {
  const r = resolveVoiceProfile(raw);
  return view === 'v060' || OLD_PACES.includes(r.pace) ? r : { ...r, pace: 'normal' };
}
/** tamara-voice v0.5.0's profileInstructions, verbatim (the oracle; the 'v050' view proves it). */
const LEGACY_LANG_NAME: Record<string, string> = { fr: 'French', he: 'Hebrew', en: 'English' };
const legacyLanguage = (p: VoiceProfile, ctx: MapContext) => (p.languageHint !== 'auto' ? p.languageHint : ctx.primaryLanguage || 'fr');
function legacyProfileInstructions(p: VoiceProfile, provider: RealtimeProvider, ctx: MapContext): string {
  const lines: string[] = [];
  if (provider !== 'openai' && p.pace !== 'normal') {
    lines.push(p.pace === 'slow' ? '- Speak slowly and clearly.' : '- Speak at a brisk, efficient pace.');
  }
  if (!p.fillers) lines.push('- Never use filler phrases ("let me check", "one moment"): answer directly.');
  if (p.speakingStyle.trim()) lines.push(`- Style: ${p.speakingStyle.trim()}`);
  if (p.languageLock) {
    const l = legacyLanguage(p, ctx);
    lines.push(`- Always answer in ${LEGACY_LANG_NAME[l] ?? l}, even if the caller switches language.`);
  }
  if (p.keyTerms.length) lines.push(`- Key terms (recognise and spell exactly): ${p.keyTerms.join(', ')}`);
  if (p.pronunciations.length) {
    lines.push('- Pronunciation:');
    for (const x of p.pronunciations) lines.push(`  - "${x.term}" is pronounced "${x.sayAs}"`);
  }
  return lines.length ? `### Voice profile\n${lines.join('\n')}` : '';
}
const instrView = (view: View, p: VoiceProfile, provider: RealtimeProvider, ctx: MapContext) =>
  view === 'v060' ? profileInstructions(p, provider, ctx) : legacyProfileInstructions(p, provider, ctx);

/** The lines a v2 block may change (pace, lock, Grok's replaced pronunciations), removed from both blocks. */
function stripV2(block: string, p: VoiceProfile, provider: RealtimeProvider, ctx: MapContext, which: 'new' | 'old'): string[] {
  const lines = block ? block.split('\n').slice(1) : [];
  const pace = speedFor(provider, paceStop(p.pace), legacyLanguage(p, ctx)).sentence;
  const out: string[] = [];
  let inLock = false;
  for (const l of lines) {
    if (which === 'old') {
      if (l === '- Speak slowly and clearly.' || l === '- Speak at a brisk, efficient pace.') continue;
      if (l.startsWith('- Always answer in ')) continue;
    } else {
      // A call language outside fr / en / he keeps v0.5.0's lock line (removed on both sides).
      if (l.startsWith('- Always answer in ')) continue;
      if (pace && l === `- ${pace}`) continue;
      if (/^- (Langue :|Language:|שפה:)/.test(l)) {
        inLock = true;
        continue;
      }
      if (inLock && l.startsWith('  - ') && !l.includes(' is pronounced ')) continue;
      inLock = false;
      if (l.startsWith('- RESPOND IN ')) continue;
    }
    out.push(l);
  }
  // Pronunciations: compare as a set of entries (Grok sends some as `replace`).
  return out.filter((l) => !l.includes(' is pronounced ') && l !== '- Pronunciation:');
}

function computeCases(view: View = 'v060'): Record<string, string> {
  const cases: Record<string, string> = {};

  // ── Catalogue constants ──
  cases['const|DEFAULT_VOICE_PROFILE'] = sha(DEFAULT_VOICE_PROFILE);
  cases['const|gemini'] = sha({
    DEFAULT_GEMINI_LIVE_MODEL: view === 'v060' ? DEFAULT_GEMINI_LIVE_MODEL : PREVIOUS_GEMINI_LIVE_MODEL,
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
  for (const [name, raw] of Object.entries(raws)) cases[`resolve|${name}`] = sha(resolveView(view, raw));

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
                    for (const ctx of CTX) outs.push(oaView(view, p, ctx), gemView(view, p, ctx), grokView(view, p, ctx));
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
                  outs.push(instrView(view, p, provider, ctx));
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
      const outs: unknown[] = LANGS.map((primaryLanguage) => glView(view, { voice, primaryLanguage }, env));
      outs.push(glView(view, { voice }, env));
      cases[`gemini|${langKey(voice)}|${name}`] = sha(outs);
    }
    for (const [name, env] of Object.entries(grokEnvs)) {
      const cfgHe = { voice, primaryLanguage: 'he' };
      cases[`grok|${langKey(voice)}|${name}`] = sha([grokOptions({ voice }, env), grokOptions(cfgHe, env)]);
    }
  }
  cases['gemini|noVoiceKey|none'] = sha(glView(view, {}, {}));
  cases['grok|noVoiceKey|none'] = sha(grokOptions({}, {}));

  return cases;
}

const cases = computeCases('v050');
const v060 = computeCases('v060');
// The v0.6.0 outputs, pinned (a later package bump shows here first).
const FIXTURE_V060 = new URL('./fixtures/engine-options-v060.json', import.meta.url);
if (process.env['CAPTURE_ENGINE_OPTIONS_V060'] === '1') {
  writeFileSync(FIXTURE_V060, `${JSON.stringify({ cases: v060 }, null, 1)}\n`);
  console.log(`captured ${Object.keys(v060).length} v0.6.0 cases`);
}
const pinnedV060 = JSON.parse(readFileSync(FIXTURE_V060, 'utf8')) as { cases: Record<string, string> };
assert.deepEqual(v060, pinnedV060.cases, 'v0.6.0 outputs = the pinned fixture');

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
  // ── v0.6.0: which cases changed (only through the fields listed above) ──
  const changed = Object.keys(v060).filter((k) => v060[k] !== cases[k]).sort();
  const family = (k: string) => k.split('|')[0]!;
  const byFamily: Record<string, number> = {};
  for (const k of changed) byFamily[family(k)] = (byFamily[family(k)] ?? 0) + 1;
  const total = (f: string) => Object.keys(v060).filter((k) => family(k) === f).length;
  // Families that never change: providers, key fallback, reasoning, language warnings, Grok options.
  for (const f of ['provider', 'keyFallback', 'openaiReasoning', 'langWarning', 'grok']) {
    assert.equal(byFamily[f] ?? 0, 0, `${f}: unchanged`);
    assert.ok(total(f) > 0, `${f}: presence control, the family exists`);
  }
  assert.deepEqual(changed.filter((k) => family(k) === 'resolve'), ['resolve|paceBad'], 'resolve: only the 5-stop pace');
  assert.deepEqual(changed.filter((k) => family(k) === 'const'), ['const|gemini'], 'const: only the Gemini model');
  assert.equal(byFamily['gemini'], total('gemini'), 'every Gemini options case (silence 600, compression)');
  assert.equal(byFamily['map'], total('map'), 'every engine-map case (OpenAI prefix + band, Gemini silence)');
  // Instruction cases: changed exactly when the pace is off the middle, the lock is on, or Grok has a pronunciation.
  const instrChanged = new Set(changed.filter((k) => family(k) === 'instr'));
  for (const k of Object.keys(v060).filter((x) => family(x) === 'instr')) {
    const [, , lock, , pace, , terms] = k.split('|');
    const expect = pace !== 'normal' || lock === 'lock' || terms === 'some';
    assert.equal(instrChanged.has(k), expect, `${k}: changed iff pace / lock / pronunciation`);
  }
  // And line by line: the v0.6.0 block minus its pace / lock lines = the v0.5.0 block minus its own,
  // and every pronunciation is in the prompt or (Grok) in `replace`.
  let lineChecks = 0;
  for (const languageHint of ['auto', 'fr', 'he', 'en'] as const) {
    for (const languageLock of [false, true]) {
      for (const pace of ['slow', 'normal', 'fast'] as const) {
        for (const terms of ['none', 'some'] as const) {
          const p = {
            ...DEFAULT_VOICE_PROFILE, languageHint, languageLock, pace, fillers: false, speakingStyle: 'warm',
            keyTerms: terms === 'some' ? ['Tamara', 'Ashdod'] : [],
            pronunciations: terms === 'some' ? [{ term: 'Tamara', sayAs: 'ta-MA-ra' }] : [],
          };
          for (const provider of PROVIDERS) {
            for (const ctx of CTX) {
              const nb = profileInstructions(p, provider, ctx);
              const ob = legacyProfileInstructions(p, provider, ctx);
              assert.deepEqual(stripV2(nb, p, provider, ctx, 'new'), stripV2(ob, p, provider, ctx, 'old'), `${provider} ${languageHint} ${pace}`);
              for (const x of p.pronunciations) {
                const inPrompt = nb.includes(`"${x.term}" is pronounced "${x.sayAs}"`);
                const native = grokNative(p, ctx).replace?.[x.term] === x.sayAs;
                assert.ok(provider === 'xai' ? inPrompt !== native : inPrompt, `${provider}: ${x.term} said once`);
              }
              lineChecks++;
            }
          }
        }
      }
    }
  }
  const unchanged = Object.keys(main.cases).length - Object.keys(CHANGED_BY_V041).length;
  console.log(`v0.6.0 changed cases by family: ${JSON.stringify(byFamily)}; ${lineChecks} line-by-line instruction checks`);
  console.log(`ALL ENGINE-OPTIONS TESTS PASSED (${unchanged} cases byte-identical to main in the v0.5.0 view, ${Object.keys(CHANGED_BY_V041).length} changed by v0.4.1)`);
}
