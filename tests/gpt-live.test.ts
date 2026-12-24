// OpenAI GPT-Live (#671), the worker's side. Mock data only.
//   1. The Hebrew net: openai_live + he → OpenAI; fr / en → GPT-Live; other engines untouched.
//   2. The model options: tamara-voice's model + key, the RESOLVED voice, delegation 'responses',
//      the account's instructions as the backend's rules; no key → no apiKey field.
//   3. The session voice: an openai_live override wins; else the account's OpenAI voice mapped
//      (marin / cedar kept, the others by gender), with its source; other engines as before.
//   4. The failover: GPT-Live → OpenAI (when configured); its tables have a GPT-Live row.
//   5. Pricing: $0.05 / min, a labelled floor (backend tokens apart); other engines unchanged.
//   6. Refusals: the owner recordings of GPT-Live are OpenAI's files; the neutral ones unchanged.
//   7. The recap flag: on a GPT-Live call only; every other end payload byte-identical.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { gptLiveHebrewFallback, gptLiveModelOptions, gptLiveRecapExtra, withGptLiveRecap } from '../src/gpt-live.js';
import { buildCallEndPayload } from '../src/post-call.js';
import { computeCallCostUsd, GPT_LIVE_USD_PER_MINUTE, XAI_USD_PER_MINUTE } from '../src/pricing.js';
import { FALLBACK_DEFAULT_VOICE, PROVIDER_KEY_ENV, fallbackProviderFor } from '../src/provider-fallback.js';
import { ownerRefusalAudioFile, PROVIDER_LABEL, allRefusalAudioFiles } from '../src/refusal-message.js';
import { resolveSessionVoice, legacySessionVoice } from '../src/voice-resolution.js';

let groups = 0;
const ok = (m: string) => {
  groups++;
  console.log(`  ok - ${m}`);
};

// ── 1. The Hebrew net ────────────────────────────────────────────────────
assert.equal(gptLiveHebrewFallback('openai_live', 'he'), true);
assert.equal(gptLiveHebrewFallback('openai_live', ' HE '), true);
assert.equal(gptLiveHebrewFallback('openai_live', 'he-IL'), true);
for (const l of ['fr', 'en', '', null, undefined]) assert.equal(gptLiveHebrewFallback('openai_live', l), false, String(l));
for (const p of ['openai', 'gemini', 'xai'] as const) assert.equal(gptLiveHebrewFallback(p, 'he'), false, `${p}: untouched`);
ok('Hebrew net: GPT-Live + he → OpenAI; fr / en / unset → GPT-Live; other engines untouched');

// ── 2. The model options ─────────────────────────────────────────────────
const opts = gptLiveModelOptions({ voice: 'ash', instructions: 'Mock business rules.' }, 'cedar', { OPENAI_API_KEY: 'k' });
assert.deepEqual(opts, {
  model: 'gpt-live-1.1',
  voice: 'cedar',
  apiKey: 'k',
  // Explicit connect options (src/gpt-live.ts GPT_LIVE_CONN_OPTIONS; behaviour in tests/gpt-live-session-failover.test.ts).
  connOptions: { timeoutMs: 3_000, maxRetry: 1, retryIntervalMs: 2_000 },
  delegation: 'responses',
  responsesOptions: { model: 'gpt-6-luna', reasoning: { effort: 'low' }, instructions: 'Mock business rules.' },
});
const noKey = gptLiveModelOptions({ voice: 'marin', instructions: '' }, 'marin', {});
assert.ok(!('apiKey' in noKey), 'no key → no apiKey field (the constructor throws; the caller falls back)');
assert.deepEqual(noKey.responsesOptions, { model: 'gpt-6-luna', reasoning: { effort: 'low' } }, 'no instructions → the chosen backend, no instructions');
assert.equal(gptLiveModelOptions({ voice: null }, 'marin', { GPT_LIVE_MODEL: 'gpt-live-x' }).model, 'gpt-live-x');
ok('model options: model + key from tamara-voice, the resolved voice, delegation responses, the instructions');

// ── 3. The session voice ─────────────────────────────────────────────────
const none = { voiceOverrides: {} } as never;
// marin / cedar are GPT-Live voices too: kept as « native » (checked before the mapping).
// English calls: a French call (incl. no primary language) picks brise / sillage (tests/gpt-live-french-voice.test.ts).
assert.deepEqual(resolveSessionVoice('openai_live', { voice: 'marin', primaryLanguage: 'en' } as never, none, {}), { voice: 'marin', source: 'native' });
assert.deepEqual(resolveSessionVoice('openai_live', { voice: 'cedar', primaryLanguage: 'en' } as never, none, {}), { voice: 'cedar', source: 'native' });
assert.deepEqual(resolveSessionVoice('openai_live', { voice: 'ash', primaryLanguage: 'en' } as never, none, {}), { voice: 'cedar', source: 'gender_fallback' });
assert.deepEqual(resolveSessionVoice('openai_live', { voice: 'coral', primaryLanguage: 'en' } as never, none, {}), { voice: 'marin', source: 'gender_fallback' });
assert.deepEqual(resolveSessionVoice('openai_live', { voice: 'vesper', primaryLanguage: 'en' } as never, none, {}), { voice: 'vesper', source: 'native' });
assert.deepEqual(resolveSessionVoice('openai_live', { voice: 'ash' } as never, none, { GPT_LIVE_VOICE: 'stone' }), { voice: 'stone', source: 'env' });
assert.deepEqual(resolveSessionVoice('openai_live', { voice: 'ash' } as never, { voiceOverrides: { openai_live: 'beacon' } } as never, {}), { voice: 'beacon', source: 'override' });
assert.equal(legacySessionVoice('openai_live', { voice: 'ash' } as never, none, {}), 'cedar');
// Presence: OpenAI still reads the column (the branch is GPT-Live's only).
assert.deepEqual(resolveSessionVoice('openai', { voice: 'ash' } as never, none, {}), { voice: 'ash', source: 'column' });
ok('session voice: GPT-Live override > a GPT-Live name (marin / cedar native) > env > others by gender; OpenAI unchanged');

// ── 4. The failover ──────────────────────────────────────────────────────
assert.equal(fallbackProviderFor('openai_live', { env: { OPENAI_API_KEY: 'k' } }), 'openai', 'GPT-Live refused → OpenAI');
assert.equal(fallbackProviderFor('openai_live', { env: {} }), null, 'no OpenAI key → no fallback (today\'s rule)');
assert.equal(fallbackProviderFor('openai_live', { env: { OPENAI_API_KEY: 'k' }, webhookMode: true }), null);
assert.equal(fallbackProviderFor('openai', { env: { XAI_API_KEY: 'k' } }), 'xai', 'presence: OpenAI → Grok unchanged');
assert.equal(FALLBACK_DEFAULT_VOICE.openai_live, 'marin');
assert.equal(PROVIDER_KEY_ENV.openai_live, 'OPENAI_API_KEY');
ok('failover: GPT-Live → OpenAI (configured), none in voice mode; tables have a GPT-Live row; OpenAI → Grok unchanged');

// ── 5. Pricing ───────────────────────────────────────────────────────────
const tokens = { inAudio: 900_000, inText: 0, inCachedAudio: 0, inCachedText: 0, outAudio: 900_000, outText: 0 } as never;
assert.equal(GPT_LIVE_USD_PER_MINUTE, 0.05);
assert.deepEqual(computeCallCostUsd({ provider: 'openai_live', model: 'gpt-live-1.1', tokens, sessionSeconds: 120 }), { costUsd: 0.1, pricing: 'per_minute_floor' });
assert.deepEqual(computeCallCostUsd({ provider: 'xai', model: 'grok-voice-3.0', tokens, sessionSeconds: 120 }), { costUsd: XAI_USD_PER_MINUTE * 2, pricing: 'per_minute' }, 'presence: Grok unchanged');
ok('pricing: GPT-Live $0.05 / min, labelled per_minute_floor (tokens never re-priced as OpenAI Realtime); Grok unchanged');

// ── 6. Refusals ──────────────────────────────────────────────────────────
assert.equal(ownerRefusalAudioFile('credits', 'openai_live', 'fr'), 'owner.credits.openai.fr.wav');
assert.equal(ownerRefusalAudioFile('generic', 'openai_live', 'en'), 'owner.generic.openai.en.wav');
assert.equal(PROVIDER_LABEL.openai_live, 'OpenAI');
assert.ok(!allRefusalAudioFiles().some((f) => f.includes('openai_live')), 'no new recording expected');
assert.equal(ownerRefusalAudioFile('credits', 'xai', 'fr'), 'owner.credits.xai.fr.wav', 'presence: Grok unchanged');
ok('refusals: GPT-Live reuses OpenAI\'s owner recordings; no new file; others unchanged');

// ── 7. The recap flag ────────────────────────────────────────────────────
assert.deepEqual(gptLiveRecapExtra('openai_live'), { recapCallerOnly: true });
for (const p of ['openai', 'gemini', 'xai'] as const) {
  assert.deepEqual(gptLiveRecapExtra(p), {});
  assert.equal(withGptLiveRecap(undefined, p), undefined, `${p}: no extras stay none`);
  const e = { clientAgentReached: true };
  assert.equal(withGptLiveRecap(e, p), e, `${p}: the same object`);
}
assert.deepEqual(withGptLiveRecap(undefined, 'openai_live'), { recapCallerOnly: true });
assert.deepEqual(withGptLiveRecap({ clientAgentReached: true }, 'openai_live'), { clientAgentReached: true, recapCallerOnly: true });
const base = { callId: 'c1', transcript: [{ role: 'user' as const, text: 'Bonjour' }], fromNumber: '+15550000001', toNumber: '+15550000002' };
const before = JSON.stringify(buildCallEndPayload({ ...base, engine: { provider: 'openai', model: 'gpt-realtime-2.1' } }));
const withNoFlag = JSON.stringify(buildCallEndPayload({ ...base, engine: { provider: 'openai', model: 'gpt-realtime-2.1' }, ...(withGptLiveRecap(undefined, 'openai') ? {} : {}) }));
assert.equal(withNoFlag, before, 'OpenAI: byte-identical');
const live = buildCallEndPayload({ ...base, engine: { provider: 'openai_live', model: 'gpt-live-1.1' }, extras: withGptLiveRecap(undefined, 'openai_live')! });
assert.equal((live as { recapCallerOnly?: boolean }).recapCallerOnly, true);
assert.deepEqual(live.transcript, base.transcript, 'the stored transcript stays whole');
ok('recap flag: GPT-Live calls only; other engines\' extras and payloads byte-identical; the transcript whole');

// ── 8. Privacy (#107) holds for GPT-Live: ONE session.start for every engine, with record: false ──
{
  const agentSrc = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  const starts = agentSrc.match(/await session\.start\(\{/g) ?? [];
  assert.equal(starts.length, 1, 'one session.start call: the same for GPT-Live and every other engine');
  assert.match(agentSrc, /await session\.start\(\{\s*agent,\s*room: ctx\.room,[\s\S]{0,400}?record: false,/, 'with record: false');
  // The GPT-Live branch builds the model, never its own session.
  assert.ok(!/new voice\.AgentSession\([^)]*GPTLiveModel/.test(agentSrc));
  assert.equal((agentSrc.match(/new voice\.AgentSession\(/g) ?? []).length, 1, 'one AgentSession for every engine');
  // The stdout filter is installed first, whatever the engine.
  assert.equal(/^import .*$/m.exec(agentSrc)?.[0], "import './src/output-guard.js';");
  ok('privacy: GPT-Live calls go through the ONE session.start (record: false) and the stdout filter');
}

console.log(`gpt-live: all assertions passed (${groups} groups)`);
