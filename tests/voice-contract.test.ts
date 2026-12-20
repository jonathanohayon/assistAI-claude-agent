// Rollout step 1 of tamara-voice v0.4.0: the worker READS a stored v2 voice
// (`voiceConfig`: style / language / presetSpeed / presetTone) instead of
// falling back to the default voice, and nothing a caller hears changes:
// the call is still built from the web's resolved voiceProfile + speed.
// Mock data only; every HTTP call is a stubbed fetch.
// Run with:  npx tsx tests/voice-contract.test.ts
import assert from 'node:assert/strict';

import { DEFAULT_VOICE, DEFAULT_VOICE_V2, parseVoiceV2 } from 'tamara-voice';
import { callStyle } from 'tamara-voice/engine';
import type { VoiceV2 } from 'tamara-voice';

process.env['INTERNAL_SECRET'] = 'mock';
process.env['APP_URL'] = 'http://web.test';

const { readStoredVoice } = await import('../src/voice-contract.js');
const { fetchConfig } = await import('../src/config-fetcher.js');
const { mapGemini, mapGrok, mapOpenAI, mapSession, profileInstructions, resolveVoiceProfile } = await import(
  '../src/voice-profile.js'
);
const { geminiLiveOptions, grokOptions, resolveRealtimeProvider } = await import('../src/realtime-provider.js');
const { chooseSessionVoice } = await import('../src/voice-resolution.js');

const ENGINES = ['openai', 'gemini', 'xai'] as const;

// ── Mock voices ──
// v2 with all three sliders off the middle stop and a preferred language.
const V2_SLIDERS = { ...DEFAULT_VOICE_V2, style: { speed: 3, warmth: 3, emotion: 1 }, language: { preferred: 'he' } };
// v2 with the two v0.4.0 read-only markers (a dropped preset's kept speed and tone).
const V2_MARKERS = { ...DEFAULT_VOICE_V2, presetSpeed: 'dynamic', presetTone: 'calm', language: { preferred: 'en' } };
const V2_VOICES = { sliders: V2_SLIDERS, markers: V2_MARKERS };
// v1 voices: the default and one with a preset + pace.
const V1_DEFAULT = DEFAULT_VOICE;
const V1_STYLED = { ...DEFAULT_VOICE, style: 'dynamic', pace: 'fast' };

// ── 1. A v2 voice is READ, on every engine (not the default-voice fallback) ──
for (const [name, raw] of Object.entries(V2_VOICES)) {
  for (const engine of ENGINES) {
    const stored = { ...raw, engine };
    const r = readStoredVoice(stored);
    assert.equal(r.version, 2, `${name} ${engine}: read as v2`);
    assert.ok(r.voice, `${name} ${engine}: a voice, not the fallback`);
    assert.notDeepEqual(r.voice, DEFAULT_VOICE_V2, `${name} ${engine}: not the default voice`);
    assert.equal(r.voice!.engine, engine, `${name} ${engine}: engine kept`);
    assert.deepEqual(r.voice!.language, raw.language, `${name} ${engine}: language kept`);
    // The module's own call-side reader agrees (version 2, not the unreadable 0).
    assert.equal(callStyle(stored, engine).version, 2, `${name} ${engine}: callStyle reads it`);
  }
}
{
  const s = readStoredVoice(V2_SLIDERS).voice as VoiceV2;
  assert.deepEqual(s.style, { speed: 3, warmth: 3, emotion: 1 }, 'style stops kept');
  const m = readStoredVoice(V2_MARKERS).voice as VoiceV2;
  assert.equal(m.presetSpeed, 'dynamic', 'presetSpeed kept');
  assert.equal(m.presetTone, 'calm', 'presetTone kept');
}

// ── 2. A v1 voice reads as v1 (version 1), unchanged ──
for (const v1 of [V1_DEFAULT, V1_STYLED]) {
  const r = readStoredVoice(v1);
  assert.equal(r.version, 1, 'v1 → version 1');
  assert.deepEqual(r.voice, (parseVoiceV2(v1) as { ok: true; value: VoiceV2 }).value, 'v1 read through the module');
}

// ── 3. Unreadable / absent → today's default (version 0), never a throw ──
const UNREADABLE: unknown[] = [
  undefined,
  null,
  '',
  'voice',
  42,
  [],
  {},
  { ...DEFAULT_VOICE_V2, unknownKey: true },
  { ...DEFAULT_VOICE_V2, style: { speed: 7 } },
  { ...DEFAULT_VOICE_V2, language: { preferred: 'xx' } },
  { ...DEFAULT_VOICE_V2, presetSpeed: 'professional' },
  { ...DEFAULT_VOICE_V2, version: 3 },
  { ...DEFAULT_VOICE, unknownKey: 1 },
];
for (const raw of UNREADABLE) {
  assert.deepEqual(readStoredVoice(raw), { version: 0, voice: null }, `${JSON.stringify(raw)?.slice(0, 60)}: fail-open`);
}

// ── 4. Throw injection: a throw inside the module's reader never escapes ──
{
  const throwing = (() => {
    throw new Error('injected');
  }) as typeof parseVoiceV2;
  for (const raw of [V2_SLIDERS, V2_MARKERS, V1_STYLED, undefined, {}]) {
    assert.deepEqual(readStoredVoice(raw, throwing), { version: 0, voice: null }, 'throw → version 0');
  }
}

// ── 5. fetchConfig passes voiceConfig through; absent → no key (today's config) ──
let payload: Record<string, unknown> = {};
globalThis.fetch = (async (url: string) => {
  const path = new URL(url).pathname;
  if (path.startsWith('/api/vox')) return new Response('{}', { status: 404 });
  if (path === '/api/events') return new Response('{"ok":true}', { status: 200 });
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const BASE = {
  instructions: 'Mock tenant prompt.',
  agentName: 'Mock',
  voice: 'marin',
  speed: 1,
  voiceProfile: { turnSensitivity: 4, pace: 'fast', speakingStyle: 'Mock style.', fillers: false },
};
const ORIGIN = { kind: 'sip', calledNumber: '+15550000000', channel: 'pstn' } as const;
const load = async (voiceConfig?: unknown) => {
  payload = voiceConfig === undefined ? { ...BASE } : { ...BASE, voiceConfig };
  return fetchConfig(ORIGIN as never);
};
const today = await load();
assert.equal('voiceConfig' in today, false, 'absent → no key');
for (const vc of [V1_DEFAULT, V1_STYLED, V2_SLIDERS, V2_MARKERS, { junk: true }]) {
  const cfg = await load(vc);
  assert.deepEqual(cfg.voiceConfig, vc, 'voiceConfig passed through as served');
  const { voiceConfig: _vc, ...rest } = cfg;
  assert.deepEqual(rest, today, 'nothing else in the config changes');
}

// ── 6. What a caller hears is identical with any voiceConfig (v1 or v2): not applied ──
// Every call-building function reads the same inputs; voiceConfig is not one of
// them, so prompt lines, engine options and the session voice equal those of
// the config without it, on every engine.
const ENV = {} as Record<string, string | undefined>;
const callBytes = (cfg: Awaited<ReturnType<typeof load>>) => {
  const profile = resolveVoiceProfile(cfg.voiceProfile);
  const ctx = { model: cfg.model, speed: cfg.speed, primaryLanguage: cfg.primaryLanguage, webhookMode: false };
  return JSON.stringify(
    ENGINES.map((e) => ({
      instructions: profileInstructions(profile, e, ctx),
      openai: mapOpenAI(profile, ctx),
      gemini: { ...mapGemini(profile, ctx), live: geminiLiveOptions(cfg, ENV) },
      xai: { ...mapGrok(profile, ctx), live: grokOptions(cfg, ENV) },
      session: mapSession(profile),
      voice: chooseSessionVoice(e, cfg, profile, ENV),
    })),
  );
};
const todayBytes = callBytes(today);
for (const vc of [V1_DEFAULT, V1_STYLED, V2_SLIDERS, V2_MARKERS]) {
  assert.equal(callBytes(await load(vc)), todayBytes, 'call bytes identical with voiceConfig');
}

// ── 7. The resolved voiceProfile reader is per field: v2 keys in it are ignored, never a fallback ──
{
  const resolved = { turnSensitivity: 2, pace: 'slow', speakingStyle: 'Mock.', languageLock: true, keyTerms: ['Mock'] };
  const withV2Keys = {
    ...resolved,
    style: { speed: 3, warmth: 1 },
    language: { preferred: 'he' },
    presetSpeed: 'dynamic',
    presetTone: 'calm',
    sampleStyle: 'warm',
    version: 2,
  };
  assert.deepEqual(resolveVoiceProfile(withV2Keys), resolveVoiceProfile(resolved), 'v2 keys do not reset the profile');
  assert.equal(resolveVoiceProfile(withV2Keys).turnSensitivity, 2, 'not the default profile');
}

// ── 8. The worker's engine is always resolved: never "auto" ──
// tamara-voice/ui-core (the only API with an "auto" rule) is not imported by
// the worker; the engine every call-side function gets comes from
// resolveRealtimeProvider, which never yields "auto".
for (const configured of ['openai', 'gemini', 'xai', 'auto', undefined, '', 'zz'] as const) {
  for (const envValue of [undefined, 'auto', 'gemini', 'xai', 'openai', 'zz']) {
    const p = resolveRealtimeProvider(configured as never, { REALTIME_PROVIDER: envValue });
    assert.ok((ENGINES as readonly string[]).includes(p), `${String(configured)}/${String(envValue)} → ${p}`);
  }
}

console.log('ALL VOICE CONTRACT TESTS PASSED');
