// The payload's `realtimeProvider` reaches the engine choice, GPT-Live included
// (#671), and GPT-Live never leaves a dead line. Mock data only; no provider call:
// the network is closed BEFORE any driver is imported, and any attempt fails the test.
//   a. payload openai_live → config openai_live → engine openai_live → the REAL
//      GPTLiveModel, model gpt-live-1.1 (GPT_LIVE_MODEL unset), fr / en.
//      A Hebrew call → the worker's net: OpenAI, ONE provider_language_fallback.
//   b. The GPT-Live build THROWS (the real constructor, no key) → the first
//      session is the REAL OpenAI Realtime model on the failover's model, the
//      account's OpenAI voice, ONE gpt_live_build_failed.
//   c. Key absent: GPT-Live's key IS OPENAI_API_KEY. Unset → the worker has no
//      engine at all (resolveOpenAiKey throws: entry dies before the config is
//      read). Blank → provider_key_missing, the call starts on OpenAI.
//   d. Every other payload value → exactly today's choice (table).
// Run with:  npx tsx tests/engine-choice.test.ts
import assert from 'node:assert/strict';
import net from 'node:net';

// ── Network closed first ─────────────────────────────────────────────────
const networkAttempts: string[] = [];
net.Socket.prototype.connect = function blocked(...args: unknown[]) {
  networkAttempts.push(`socket ${JSON.stringify(args[0])?.slice(0, 80)}`);
  throw new Error('network attempt in a unit test');
} as never;
const WEB = 'http://web.test';
let payload: Record<string, unknown> = {};
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith(`${WEB}/api/agent/config?`)) {
    networkAttempts.push(`fetch ${url.slice(0, 80)}`);
    throw new Error('network attempt in a unit test');
  }
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
void realFetch;
process.on('exit', (code) => {
  if (networkAttempts.length && code === 0) {
    console.error('network attempts:', networkAttempts);
    process.exitCode = 1;
  }
});

process.env['INTERNAL_SECRET'] = 'mock';
process.env['APP_URL'] = WEB;
for (const k of ['OPENAI_API_KEY', 'XAI_API_KEY', 'GOOGLE_API_KEY', 'REALTIME_PROVIDER', 'GPT_LIVE_MODEL', 'GPT_LIVE_VOICE']) delete process.env[k];

const { initializeLogger } = await import('@livekit/agents');
const { GPTLiveModel } = await import('@livekit/agents/llm/openai_realtime/gpt_live_model');
const { RealtimeModel: OpenAIRealtimeModel } = await import('@livekit/agents/llm/openai_realtime/realtime_model');
const { resolveOpenaiModel } = await import('tamara-voice/catalogue');
const { DEFAULT_GPT_LIVE_MODEL } = await import('../src/realtime-provider.js');
const { fetchConfig } = await import('../src/config-fetcher.js');
const { buildFirstRealtimeModel, chooseRealtimeEngine, reportEngineChoice } = await import('../src/engine-choice.js');
const { gptLiveModelOptions } = await import('../src/gpt-live.js');
const { createFailoverOpenaiModel } = await import('../src/failover-openai-model.js');
const { fallbackProviderFor, fallbackVoiceFor } = await import('../src/provider-fallback.js');
const { resolveOpenAiKey } = await import('../src/openai-key.js');
const { chooseSessionVoice } = await import('../src/voice-resolution.js');
const { resolveVoiceProfile } = await import('../src/voice-profile.js');
type RealtimeProvider = import('../src/realtime-provider.js').RealtimeProvider;
type Model = InstanceType<typeof GPTLiveModel> | InstanceType<typeof OpenAIRealtimeModel>;

initializeLogger({ pretty: false, level: 'fatal' });

let groups = 0;
const ok = (m: string) => {
  groups++;
  console.log(`  ok - ${m}`);
};

const ORIGIN = { kind: 'web', userId: 'mock-user' };
async function configFor(p: Record<string, unknown>) {
  payload = { instructions: 'Mock business rules.', greetingInstructions: 'Bonjour, ici le salon Exemple.', ...p };
  return fetchConfig(ORIGIN as never);
}

type Ev = { event: string; level: string; metadata: Record<string, unknown> };
function recorder() {
  const events: Ev[] = [];
  const remoteLog = (_s: string, event: string, _m: string, level: 'info' | 'warn' | 'error', metadata: Record<string, unknown>) => {
    events.push({ event, level, metadata });
  };
  return { events, remoteLog, count: (e: string) => events.filter((x) => x.event === e).length };
}

/** agent.ts's chain, from the fetched config to the first session's model, with the REAL model classes. */
async function firstSession(p: Record<string, unknown>, env: Record<string, string | undefined>, webhookMode = false) {
  const cfg = await configFor(p);
  const log = recorder();
  const lines: string[] = [];
  const choice = chooseRealtimeEngine({ configProvider: cfg.realtimeProvider, env, webhookMode, primaryLanguage: cfg.primaryLanguage });
  reportEngineChoice(choice, log.remoteLog, (l) => lines.push(l));
  const profile = resolveVoiceProfile(cfg.voiceProfile);
  const sessionVoice = chooseSessionVoice(choice.provider, cfg, profile);
  const built: RealtimeProvider[] = [];
  const first = buildFirstRealtimeModel<Model>({
    provider: choice.provider,
    voice: sessionVoice.voice,
    // agent.ts: () => buildRealtimeModel(realtimeProvider, sessionVoice.voice), the two OpenAI branches.
    build: () => {
      const provider = choice.provider;
      const voice = sessionVoice.voice;
      built.push(provider);
      if (provider === 'openai_live') return new GPTLiveModel(gptLiveModelOptions(cfg, voice, env));
      if (provider === 'openai') return new OpenAIRealtimeModel({ apiKey: 'mock-key', model: cfg.model, voice });
      return { provider } as never; // other engines: not built here
    },
    failoverOpenaiModel: () =>
      createFailoverOpenaiModel({ storedModel: cfg.model, engineModelFor: () => cfg.model, remoteLog: log.remoteLog }).openaiModel(),
    openaiVoice: fallbackVoiceFor('openai', cfg.voice),
    buildOpenai: (voice, model) => new OpenAIRealtimeModel({ apiKey: 'mock-key', model, voice }),
    remoteLog: log.remoteLog,
  });
  return { cfg, choice, first, built, log, lines };
}

const KEYED = { OPENAI_API_KEY: 'mock-openai-key', XAI_API_KEY: 'mock-xai-key', GOOGLE_API_KEY: 'mock-google-key' };

// ── a. payload openai_live → GPT-Live, fr / en; Hebrew → the net ──────────
for (const lang of ['fr', 'en'] as const) {
  const r = await firstSession({ realtimeProvider: 'openai_live', primaryLanguage: lang, voice: 'marin' }, KEYED);
  assert.equal(r.cfg.realtimeProvider, 'openai_live', `${lang}: the config keeps openai_live`);
  assert.deepEqual(r.choice, { requested: 'openai_live', provider: 'openai_live', missingKey: null, liveHebrew: false });
  assert.deepEqual(r.built, ['openai_live']);
  assert.ok(r.first.model instanceof GPTLiveModel, `${lang}: the real GPTLiveModel`);
  assert.equal(r.first.model.model, 'gpt-live-1.1');
  assert.equal(DEFAULT_GPT_LIVE_MODEL, 'gpt-live-1.1');
  assert.equal(r.first.provider, 'openai_live');
  assert.equal(r.first.failedOver, null);
  assert.equal(r.log.events.length, 0, `${lang}: no fallback event`);
  assert.equal(r.lines.length, 0);
}
{
  const r = await firstSession({ realtimeProvider: 'openai_live', primaryLanguage: 'en' }, { ...KEYED, GPT_LIVE_MODEL: 'gpt-live-mock' });
  assert.equal(r.first.model.model, 'gpt-live-mock', 'GPT_LIVE_MODEL, when set, names the model');
}
{
  const r = await firstSession({ realtimeProvider: 'openai_live', primaryLanguage: 'he', voice: 'ash' }, KEYED);
  assert.equal(r.cfg.realtimeProvider, 'openai_live');
  assert.deepEqual(r.choice, { requested: 'openai_live', provider: 'openai', missingKey: null, liveHebrew: true });
  assert.deepEqual(r.built, ['openai'], 'Hebrew: GPT-Live is never built');
  assert.ok(r.first.model instanceof OpenAIRealtimeModel);
  assert.equal(r.first.voice, 'ash', "Hebrew: the account's OpenAI voice");
  assert.equal(r.log.count('provider_language_fallback'), 1);
  assert.deepEqual(r.log.events[0]!.metadata, { requested: 'openai_live', language: 'he' });
  assert.equal(r.log.events.length, 1);
}
ok('a. payload openai_live → GPT-Live (real model, gpt-live-1.1) in fr / en; he → OpenAI + ONE provider_language_fallback');

// ── b. the GPT-Live build throws → OpenAI Realtime answers ───────────────
// The voice: the ONE fallback rule (fallbackVoiceFor): the account's OpenAI voice, else marin.
for (const [accountVoice, expectedVoice] of [['coral', 'coral'], ['', 'marin'], ['Aoede', 'marin'], ['ara', 'marin']] as const) {
  // The real constructor throws without a key: gptLiveModelOptions reads the key from
  // `env` only, and this process has no OPENAI_API_KEY. withKeyFallback is given a key
  // (the call's env), so only the BUILD fails.
  const cfgEnvForChoice = KEYED;
  const cfg = await configFor({ realtimeProvider: 'openai_live', primaryLanguage: 'fr', voice: accountVoice });
  assert.throws(() => new GPTLiveModel(gptLiveModelOptions(cfg, 'brise', {})), /API key is required/);
  const choice = chooseRealtimeEngine({ configProvider: cfg.realtimeProvider, env: cfgEnvForChoice, webhookMode: false, primaryLanguage: cfg.primaryLanguage });
  assert.equal(choice.provider, 'openai_live');
  const log = recorder();
  const built: string[] = [];
  const first = buildFirstRealtimeModel<Model>({
    provider: choice.provider,
    voice: 'brise',
    build: () => {
      built.push(choice.provider);
      return new GPTLiveModel(gptLiveModelOptions(cfg, 'brise', {}));
    },
    failoverOpenaiModel: () =>
      createFailoverOpenaiModel({ storedModel: cfg.model, engineModelFor: () => cfg.model, remoteLog: log.remoteLog }).openaiModel(),
    openaiVoice: fallbackVoiceFor('openai', cfg.voice),
    buildOpenai: (voice, model) => new OpenAIRealtimeModel({ apiKey: 'mock-key', model, voice }),
    remoteLog: log.remoteLog,
  });
  const failoverModel = resolveOpenaiModel(cfg.model);
  assert.deepEqual(built, ['openai_live'], 'GPT-Live was attempted once');
  assert.ok(first.model instanceof OpenAIRealtimeModel, 'the session starts on the real OpenAI Realtime model');
  assert.equal(first.model.model, failoverModel, "on the failover's OpenAI model");
  assert.equal(first.provider, 'openai');
  assert.equal(first.voice, expectedVoice, `account voice ${JSON.stringify(accountVoice)} → ${expectedVoice}`);
  assert.equal((first.model as unknown as { _options: { voice: string } })._options.voice, expectedVoice, 'the OpenAI model speaks it');
  assert.deepEqual(first.failedOver, { openaiModel: failoverModel });
  assert.equal(log.count('gpt_live_build_failed'), 1, 'gpt_live_build_failed exactly once');
  assert.deepEqual(log.events.find((e) => e.event === 'gpt_live_build_failed'), { event: 'gpt_live_build_failed', level: 'error', metadata: { model: failoverModel } });
}
{
  // Any throw (bad options), not only a missing key; and another engine's throw is NOT swallowed.
  const log = recorder();
  const first = buildFirstRealtimeModel<string>({
    provider: 'openai_live',
    voice: 'marin',
    build: () => {
      throw new TypeError('mock bad options');
    },
    failoverOpenaiModel: () => 'mock-openai-model',
    openaiVoice: 'marin',
    buildOpenai: (voice, model) => `openai:${model}:${voice}`,
    remoteLog: log.remoteLog,
  });
  assert.equal(first.model, 'openai:mock-openai-model:marin');
  assert.equal(log.count('gpt_live_build_failed'), 1);
  for (const p of ['openai', 'gemini', 'xai'] as const) {
    const l2 = recorder();
    assert.throws(
      () =>
        buildFirstRealtimeModel<string>({
          provider: p,
          voice: 'v',
          build: () => {
            throw new Error(`mock ${p} failure`);
          },
          failoverOpenaiModel: () => 'x',
          openaiVoice: 'v',
          buildOpenai: () => 'never',
          remoteLog: l2.remoteLog,
        }),
      new RegExp(`mock ${p} failure`),
      `${p}: a build throw propagates, as before`,
    );
    assert.equal(l2.events.length, 0);
  }
}
ok('b. GPT-Live build throws → the real OpenAI Realtime model on the failover model, the account voice (unset → marin), ONE gpt_live_build_failed');

// ── c. key absent ─────────────────────────────────────────────────────────
{
  // Unset: no engine at all. resolveOpenAiKey is agent.ts's first line of entry()
  // (and of prewarm): it throws before any config is fetched.
  assert.throws(() => resolveOpenAiKey({}), /Missing environment variable: OPENAI_API_KEY/);
  // Had the choice been reached, it would have asked for OpenAI, which has the same key.
  const r = await firstSession({ realtimeProvider: 'openai_live', primaryLanguage: 'fr' }, {});
  assert.deepEqual(r.choice, { requested: 'openai_live', provider: 'openai', missingKey: 'OPENAI_API_KEY', liveHebrew: false });

  // Blank (whitespace): entry passes resolveOpenAiKey, the choice sees no key.
  const blank = { OPENAI_API_KEY: '   ' };
  assert.equal(resolveOpenAiKey(blank).key, '   ');
  const b = await firstSession({ realtimeProvider: 'openai_live', primaryLanguage: 'fr' }, blank);
  assert.deepEqual(b.choice, { requested: 'openai_live', provider: 'openai', missingKey: 'OPENAI_API_KEY', liveHebrew: false });
  assert.deepEqual(b.built, ['openai'], 'GPT-Live never attempted');
  assert.ok(b.first.model instanceof OpenAIRealtimeModel);
  assert.equal(b.log.count('provider_key_missing'), 1);
  assert.equal(b.log.count('gpt_live_build_failed'), 0);
  assert.deepEqual(b.log.events[0]!.metadata, { requested: 'openai_live', missingKey: 'OPENAI_API_KEY' });
  assert.equal(b.lines.length, 1);
  assert.ok(!b.lines[0]!.includes('   requested'), 'the key value is never printed');
  // That OpenAI session then has a blank key: when OpenAI refuses it, B's failover
  // goes to xAI only when xAI is configured; otherwise #68's refusal message + hangup.
  assert.equal(fallbackProviderFor('openai', { env: { ...blank, XAI_API_KEY: 'mock' } }), 'xai');
  assert.equal(fallbackProviderFor('openai', { env: blank }), null);
}
ok('c. key absent: unset → resolveOpenAiKey throws (no engine); blank → ONE provider_key_missing, OpenAI, GPT-Live never attempted');

// ── d. every other value → today's choice ────────────────────────────────
// Today's narrowing (src/config-fetcher.ts before this change), as the oracle.
const todayField = (raw: unknown) => (raw === 'gemini' || raw === 'xai' ? raw : 'openai');
const MISSING = Symbol('missing');
const rows: Array<[unknown, RealtimeProvider]> = [
  ['openai', 'openai'],
  ['gemini', 'gemini'],
  ['xai', 'xai'],
  [MISSING, 'openai'],
  [null, 'openai'],
  ['', 'openai'],
  ['garbage', 'openai'],
  ['GEMINI', 'openai'],
  [' xai', 'openai'],
  ['OPENAI_LIVE', 'openai'],
  ['openai-live', 'openai'],
  [42, 'openai'],
  [true, 'openai'],
  [{}, 'openai'],
];
for (const [raw, expected] of rows) {
  const label = raw === MISSING ? 'missing' : JSON.stringify(raw);
  const r = await firstSession(raw === MISSING ? { primaryLanguage: 'fr' } : { realtimeProvider: raw, primaryLanguage: 'fr' }, KEYED);
  assert.equal(r.cfg.realtimeProvider, todayField(raw === MISSING ? undefined : raw), `${label}: the config field as today`);
  assert.equal(r.choice.provider, expected, `${label}: the engine as today`);
  assert.equal(r.choice.missingKey, null);
  assert.equal(r.log.events.length, 0, `${label}: no event`);
}
// The only value that changes: openai_live (today → openai).
assert.equal(todayField('openai_live'), 'openai');
assert.equal((await configFor({ realtimeProvider: 'openai_live' })).realtimeProvider, 'openai_live');
// The env override and the external-brain mode still win over the payload.
assert.equal((await firstSession({ realtimeProvider: 'openai_live', primaryLanguage: 'fr' }, { ...KEYED, REALTIME_PROVIDER: 'xai' })).choice.provider, 'xai');
assert.equal((await firstSession({ realtimeProvider: 'xai', primaryLanguage: 'fr' }, { ...KEYED, REALTIME_PROVIDER: 'openai_live' })).choice.provider, 'openai_live');
assert.equal((await firstSession({ realtimeProvider: 'openai_live', primaryLanguage: 'fr' }, KEYED, true)).choice.provider, 'openai');
ok(`d. ${rows.length} other payload values → today's field and engine; env override + external-brain mode still win`);

assert.deepEqual(networkAttempts, [], 'no network attempt');
ok('no network attempt');
assert.equal(groups, 5);
console.log(`engine-choice: ${groups} groups passed`);
