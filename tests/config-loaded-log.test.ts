import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { configLoadedLog } from '../src/config-loaded-log.js';
import {
  geminiLiveOptions,
  grokOptions,
  resolveRealtimeProvider,
  type RealtimeProvider,
} from '../src/realtime-provider.js';
import { chooseSessionVoice } from '../src/voice-resolution.js';

// Mock config: an OpenAI column model and voice, a Grok override (the case that misled).
const cfg = Object.freeze({ model: 'gpt-realtime-mock', voice: 'ballad', primaryLanguage: 'fr' });
const grokOverride = { voiceOverrides: { xai: 'leo' } };
const ENV = {};

// Same expression as agent.ts engineModelFor (the model the engine runs on this call).
const engineModelFor = (c: typeof cfg, p: RealtimeProvider): string =>
  p === 'gemini' ? geminiLiveOptions(c, ENV).model : p === 'xai' ? grokOptions(c, ENV).model : c.model;

// What the session is built with: provider, model, voice and the [voice] line.
const session = (provider: RealtimeProvider, profile: { voiceOverrides: Record<string, string> }) => {
  const p = resolveRealtimeProvider(provider, ENV);
  const v = chooseSessionVoice(p, cfg, profile, ENV);
  return { provider: p, model: engineModelFor(cfg, p), voice: v.voice, logLine: v.logLine };
};

// 1. The log labels the column values honestly: no bare `model` / `voice` key.
const log = configLoadedLog(cfg);
assert.deepEqual(log.metadata, { columnModel: 'gpt-realtime-mock', columnVoice: 'ballad' });
assert.equal(Object.prototype.hasOwnProperty.call(log.metadata, 'voice'), false);
assert.equal(Object.prototype.hasOwnProperty.call(log.metadata, 'model'), false);
assert.equal(
  log.message,
  'Config loaded: column model gpt-realtime-mock / column voice ballad (served engine + voice: see the [voice] line)',
);

// 2. The session is unchanged: provider, model, voice and [voice] line are the
//    same with or without the config_loaded log built first, and the frozen
//    cfg proves the helper never writes to it.
const PROVIDERS: RealtimeProvider[] = ['openai', 'gemini', 'xai'];
const PROFILES = [{ voiceOverrides: {} }, grokOverride, { voiceOverrides: { gemini: 'Leda', openai: 'ash' } }];
for (const provider of PROVIDERS) {
  for (const profile of PROFILES) {
    const before = session(provider, profile);
    configLoadedLog(cfg);
    const after = session(provider, profile);
    assert.deepEqual(after, before, `${provider} ${JSON.stringify(profile)}`);
    assert.equal(after.provider, provider);
  }
}

// The misleading case: the columns say an OpenAI model + ballad, the call is
// served by Grok on its own model with the override voice.
const grok = session('xai', grokOverride);
assert.equal(grok.provider, 'xai');
assert.equal(grok.model, grokOptions(cfg, ENV).model);
assert.notEqual(grok.model, cfg.model);
assert.equal(grok.voice, 'leo');
assert.equal(grok.logLine, '[voice] provider=xai voice=leo source=override');
assert.deepEqual(configLoadedLog(cfg).metadata, { columnModel: 'gpt-realtime-mock', columnVoice: 'ballad' });

// 3. Wiring: agent.ts keeps the event name, builds it from the helper, and the
//    realtime model still takes its voice from chooseSessionVoice and its
//    model from engineModelFor.
const here = dirname(fileURLToPath(import.meta.url));
const agent = readFileSync(resolve(here, '..', 'agent.ts'), 'utf8');
assert.match(agent, /'config_loaded',\s*configLoaded\.message,\s*'info',\s*configLoaded\.metadata,/);
assert.doesNotMatch(agent, /voice: cfg\.voice \}/);
assert.match(agent, /const sessionVoice = chooseSessionVoice\(realtimeProvider, cfg, profile\);/);
assert.match(agent, /buildRealtimeModel\(realtimeProvider, sessionVoice\.voice\)/);
assert.match(agent, /model: engineModelFor\(realtimeProvider\),/);

console.log('config-loaded-log: ok');
