import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { configLoadedLog } from '../src/config-loaded-log.js';
import type { RealtimeProvider } from '../src/realtime-provider.js';
import { chooseSessionVoice } from '../src/voice-resolution.js';

// Mock config: an OpenAI column voice, a Grok override (the case that misled).
const cfg = Object.freeze({ model: 'gpt-realtime-mock', voice: 'ballad', primaryLanguage: 'fr' });
const grokOverride = { voiceOverrides: { xai: 'leo' } };

// 1. The log labels the column value honestly: no bare `voice` key.
const log = configLoadedLog(cfg);
assert.deepEqual(log.metadata, { model: 'gpt-realtime-mock', columnVoice: 'ballad' });
assert.equal(Object.prototype.hasOwnProperty.call(log.metadata, 'voice'), false);
assert.match(log.message, /column voice ballad/);
assert.match(log.message, /\[voice\] line/);

// 2. The spoken voice is unchanged: chooseSessionVoice gives the same voice
//    (and the same [voice] line) with or without the config_loaded log built
//    first, and the frozen cfg proves the helper never writes to it.
const PROVIDERS: RealtimeProvider[] = ['openai', 'gemini', 'xai'];
const PROFILES = [{ voiceOverrides: {} }, grokOverride, { voiceOverrides: { gemini: 'Leda', openai: 'ash' } }];
for (const provider of PROVIDERS) {
  for (const profile of PROFILES) {
    const before = chooseSessionVoice(provider, cfg, profile, {});
    configLoadedLog(cfg);
    const after = chooseSessionVoice(provider, cfg, profile, {});
    assert.deepEqual(after, before, `${provider} ${JSON.stringify(profile)}`);
  }
}
// The misleading case: the column says ballad, Grok speaks the override.
const grok = chooseSessionVoice('xai', cfg, grokOverride, {});
assert.equal(grok.voice, 'leo');
assert.equal(grok.logLine, '[voice] provider=xai voice=leo source=override');
assert.equal(configLoadedLog(cfg).metadata.columnVoice, 'ballad');

// 3. Wiring: agent.ts keeps the event name, builds it from the helper, and the
//    realtime model still takes its voice from chooseSessionVoice.
const here = dirname(fileURLToPath(import.meta.url));
const agent = readFileSync(resolve(here, '..', 'agent.ts'), 'utf8');
assert.match(agent, /'config_loaded',\s*configLoaded\.message,\s*'info',\s*configLoaded\.metadata,/);
assert.doesNotMatch(agent, /voice: cfg\.voice \}/);
assert.match(agent, /const sessionVoice = chooseSessionVoice\(realtimeProvider, cfg, profile\);/);
assert.match(agent, /buildRealtimeModel\(realtimeProvider, sessionVoice\.voice\)/);

console.log('config-loaded-log: ok');
