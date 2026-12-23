// A provider failover to OpenAI runs tamara-voice's OpenAI model rule
// (resolveOpenaiModel): a stored legacy default moves to the offered latest
// model, an explicit id is kept. A call that STARTS on OpenAI is unchanged.
// The call is wired as agent.ts wires it (buildRealtimeModel / swapModel /
// engine.model / usage payload), with fake models and a fake session:
// no real xAI / OpenAI / Gemini call, mock data only.
// Run with:  npx tsx tests/failover-openai-model.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { APIError } from '@livekit/agents';
import { offeredModels } from 'tamara-voice/catalogue';

import { REALTIME_CONFIG } from '../config.js';
import { createFailoverOpenaiModel } from '../src/failover-openai-model.js';
import { openaiSessionOptions } from '../src/openai-session-options.js';
import { computeCallCostUsd } from '../src/pricing.js';
import { createProviderFailover, installCloseGate, type ProviderFailover } from '../src/provider-fallback.js';
import { createProviderRefusalReporter } from '../src/provider-refusal.js';
import { geminiLiveOptions, grokOptions, type RealtimeProvider } from '../src/realtime-provider.js';
import { createRefusalMessage } from '../src/refusal-message.js';
import { buildUsagePayload } from '../src/usage-report.js';
import { mapOpenAI, resolveVoiceProfile, type MapContext, type VoiceProfile } from '../src/voice-profile.js';

// Fake keys: presence only matters, never a real value.
const BOTH = { OPENAI_API_KEY: 'test-openai', XAI_API_KEY: 'test-xai' };
// The offered latest, read from the catalogue (never typed here).
const LATEST = offeredModels('openai')[0]!;
assert.ok(LATEST, 'the catalogue offers an OpenAI model');

// undefined is kept visible (a key set to undefined is not a missing key).
const ser = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (x === undefined ? '__undefined__' : x));

/**
 * ORACLE: the OpenAI session options exactly as agent.ts built them on main
 * (1ed2923), the object literal copied verbatim (comments dropped).
 */
function mainOpenaiOptions(cfg: { model: string }, voiceName: string, oaMapped: ReturnType<typeof mapOpenAI>, apiKey: string) {
  const reasoning = oaMapped.reasoning;
  return {
    apiKey,
    baseURL: REALTIME_CONFIG.apiBase,
    model: cfg.model,
    modalities: [...REALTIME_CONFIG.modalities],
    voice: voiceName,
    speed: oaMapped.speed,
    ...(oaMapped.noiseReduction ? { inputAudioNoiseReduction: oaMapped.noiseReduction } : {}),
    ...(reasoning ? { reasoning } : {}),
    inputAudioTranscription: {
      model: REALTIME_CONFIG.transcriptionModel,
      language: oaMapped.transcriptionLanguage as 'he' | 'fr' | 'en',
    },
    turnDetection: oaMapped.turnDetection as never,
    // Added since: the connect limits (src/start-deadline.ts), the first connection's own.
    connOptions: { maxRetry: 3, retryIntervalMs: 2_000, timeoutMs: 10_000 },
  };
}

type Cfg = { model: string; voice: string; speed: number; primaryLanguage: string; voiceProfile?: unknown };
type Built = { provider: RealtimeProvider; voice: string; options: Record<string, unknown> };
type Logged = { event: string; level: string; message: string; metadata: Record<string, unknown> };

const teamBlocked = () =>
  new APIError('xAI team blocked: out of credits', { body: { code: 'team_blocked', team_blocked: true }, retryable: false });

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

/**
 * One call wired as agent.ts wires it: the first model, the failover, the
 * engine record, then the end-of-call cost and usage payload.
 */
function call(opts: {
  cfg: Partial<Cfg> & { model: string };
  initial: RealtimeProvider;
  resolve?: (id: string | null | undefined) => string;
}) {
  const cfg: Cfg = { voice: 'marin', speed: 1, primaryLanguage: 'fr', ...opts.cfg };
  const env = BOTH;
  const logged: Logged[] = [];
  const lines: string[] = [];
  const remoteLog = (_s: string, event: string, message: string, level: 'info' | 'warn' | 'error', metadata: Record<string, unknown>) => {
    logged.push({ event, level, message, metadata });
  };
  let resolverCalls = 0;
  const resolve = opts.resolve
    ? (id: string | null | undefined) => {
        resolverCalls++;
        return opts.resolve!(id);
      }
    : undefined;

  // agent.ts: profile, mapCtx, engineModelFor, engine.
  const profile: VoiceProfile = resolveVoiceProfile(cfg.voiceProfile);
  const mapCtx: MapContext = { model: cfg.model, speed: cfg.speed, primaryLanguage: cfg.primaryLanguage, webhookMode: false };
  const engineModelFor = (p: RealtimeProvider): string =>
    p === 'gemini' ? geminiLiveOptions(cfg, env).model : p === 'xai' ? grokOptions(cfg, env).model : cfg.model;
  const engine: { provider: RealtimeProvider; model: string } = { provider: opts.initial, model: engineModelFor(opts.initial) };

  // agent.ts buildRealtimeModel: the OpenAI branch only matters here.
  const built: Built[] = [];
  const buildRealtimeModel = (rtProvider: RealtimeProvider, voiceName: string, openaiModel: string = cfg.model): Built => {
    const m: Built =
      rtProvider === 'openai'
        ? {
            provider: rtProvider,
            voice: voiceName,
            options: openaiSessionOptions({
              apiKey: 'test-openai',
              baseURL: REALTIME_CONFIG.apiBase,
              model: openaiModel,
              modalities: REALTIME_CONFIG.modalities,
              voice: voiceName,
              transcriptionModel: REALTIME_CONFIG.transcriptionModel,
              profile,
              mapCtx,
            }),
          }
        : { provider: rtProvider, voice: voiceName, options: {} };
    built.push(m);
    return m;
  };
  const first = buildRealtimeModel(opts.initial, cfg.voice);
  let current = first;

  const failoverModel = createFailoverOpenaiModel({
    storedModel: cfg.model,
    engineModelFor,
    remoteLog,
    log: (l) => lines.push(l),
    ...(resolve ? { resolve } : {}),
  });
  const session: Record<string, unknown> = { _onError: () => {} };
  let failover: ProviderFailover | null = null;
  const gateInstalled = installCloseGate(session, (e) => failover?.shouldDropError(e) ?? false);
  failover = createProviderFailover<Built>({
    initialProvider: opts.initial,
    initialModel: first,
    env,
    gateInstalled,
    hasAgentAudio: () => false,
    buildModel: (provider, voiceName) =>
      buildRealtimeModel(provider, voiceName, provider === 'openai' ? failoverModel.openaiModel() : undefined),
    swapModel: (model, provider) => {
      current = model;
      engine.provider = provider;
      engine.model = failoverModel.engineModel(provider);
    },
    makeRefusalMessage: (provider) =>
      createRefusalMessage({
        provider,
        primaryLanguage: 'fr',
        hasAgentAudio: () => false,
        load: () => ({ pcm: Buffer.alloc(480), durationSec: 0.01 }),
        play: async () => {},
        hangup: async () => {},
        remoteLog,
        log: (l) => lines.push(l),
      }),
    makeRefusalReporter: (provider) => createProviderRefusalReporter({ provider, remoteLog, log: (l) => lines.push(l) }),
    remoteLog,
    log: (l) => lines.push(l),
  });
  const f = failover;
  const refuse = () => {
    const inner = { type: 'realtime_model_error', timestamp: Date.now(), label: current.provider, error: teamBlocked(), recoverable: false };
    f.onSessionError({ type: 'error', error: inner, source: current, createdAt: Date.now() });
    (session['_onError'] as (e: unknown) => void)(inner);
  };
  // agent.ts end of call: cost from engine, usage payload, call_ended { engine }.
  const endOfCall = () => {
    const tokens = { inAudio: 1000, inText: 200, inCachedAudio: 0, inCachedText: 0, outAudio: 800, outText: 100 };
    const { costUsd, pricing } = computeCallCostUsd({ provider: engine.provider, model: engine.model, tokens, sessionSeconds: 60 });
    const usage = buildUsagePayload({
      callId: 'call-test',
      provider: engine.provider,
      model: engine.model,
      inputTokensTotal: 1200,
      cachedInputTokens: 0,
      outputTokens: 900,
      costUsd,
      durationSeconds: 60,
    });
    return { costUsd, pricing, usage, callEnded: { engine: { ...engine } } };
  };
  return {
    cfg,
    profile,
    mapCtx,
    built,
    first,
    current: () => current,
    engine,
    refuse,
    endOfCall,
    logged,
    lines,
    resolverCalls: () => resolverCalls,
    events: (name: string) => logged.filter((l) => l.event === name),
  };
}

const realResolverSpy = (id: string | null | undefined) => {
  // The production rule, counted.
  return createFailoverOpenaiModel({ storedModel: id, engineModelFor: () => '', remoteLog: () => {} }).openaiModel();
};

test('Grok call failing over with the legacy default "gpt-realtime-2": the OpenAI session runs the offered latest, and every record names it', async () => {
  assert.notEqual(LATEST, 'gpt-realtime-2', 'the latest is not the legacy default');
  const c = call({ cfg: { model: 'gpt-realtime-2' }, initial: 'xai' });
  c.refuse();
  await flush();
  const session = c.current();
  assert.equal(session.provider, 'openai');
  assert.equal(session.options['model'], LATEST);
  assert.equal(c.engine.provider, 'openai');
  assert.equal(c.engine.model, LATEST);
  const end = c.endOfCall();
  assert.equal(end.pricing, 'tokens');
  assert.equal(end.usage?.['model'], LATEST);
  assert.equal(end.usage?.['provider'], 'openai');
  assert.deepEqual(end.callEnded.engine, { provider: 'openai', model: LATEST });
  // The cost is the latest model's rate row.
  const tokens = { inAudio: 1000, inText: 200, inCachedAudio: 0, inCachedText: 0, outAudio: 800, outText: 100 };
  assert.equal(end.costUsd, computeCallCostUsd({ provider: 'openai', model: LATEST, tokens, sessionSeconds: 60 }).costUsd);
  // The failover session is the one a call STARTED on the latest model opens
  // (same reasoning default for that model), with the fallback voice.
  const started = call({ cfg: { model: LATEST, voice: session.voice }, initial: 'openai' });
  assert.equal(ser(session.options), ser(started.first.options));
  // No fallback line: the resolver did not fail.
  assert.equal(c.events('failover_openai_model_fallback').length, 0);
});

test('Gemini call failing over with the legacy default: the latest too', async () => {
  const c = call({ cfg: { model: 'gpt-realtime-2' }, initial: 'gemini' });
  c.refuse();
  await flush();
  assert.equal(c.current().options['model'], LATEST);
  assert.equal(c.engine.model, LATEST);
});

test('an explicit id ("gpt-realtime-mini") is kept on a failover', async () => {
  const c = call({ cfg: { model: 'gpt-realtime-mini' }, initial: 'xai' });
  c.refuse();
  await flush();
  assert.equal(c.current().options['model'], 'gpt-realtime-mini');
  assert.equal(c.engine.model, 'gpt-realtime-mini');
  assert.equal(c.endOfCall().usage?.['model'], 'gpt-realtime-mini');
});

test('a null / empty / whitespace stored model resolves to the latest', () => {
  for (const stored of [null, undefined, '', '   ']) {
    const m = createFailoverOpenaiModel({ storedModel: stored, engineModelFor: () => 'x', remoteLog: () => {} });
    assert.equal(m.openaiModel(), LATEST, `stored ${JSON.stringify(stored)}`);
    assert.equal(m.engineModel('openai'), LATEST);
  }
});

test('the resolver throwing: the failover runs today\'s value and ONE line is logged', async () => {
  const c = call({
    cfg: { model: 'gpt-realtime-2' },
    initial: 'xai',
    resolve: () => {
      throw new Error('injected');
    },
  });
  c.refuse();
  await flush();
  assert.equal(c.current().options['model'], 'gpt-realtime-2', "today's value");
  assert.equal(c.engine.model, 'gpt-realtime-2', 'the records name what ran');
  assert.equal(c.endOfCall().usage?.['model'], 'gpt-realtime-2');
  const ev = c.events('failover_openai_model_fallback');
  assert.equal(ev.length, 1, 'one remote log line');
  assert.equal(ev[0]!.level, 'warn');
  assert.equal(ev[0]!.metadata['model'], 'gpt-realtime-2');
  assert.equal(c.lines.filter((l) => l.includes('failover OpenAI model')).length, 1, 'one console line');
  assert.equal(c.resolverCalls(), 1, 'resolved once per call (session and records agree)');
  await flush();
  assert.equal(c.events('failover_openai_model_fallback').length, 1, 'still one after the records read it');
});

test('the resolver throwing with no stored model: the worker default (today\'s value)', () => {
  const lines: string[] = [];
  const m = createFailoverOpenaiModel({
    storedModel: null,
    engineModelFor: () => 'x',
    remoteLog: () => {},
    log: (l) => lines.push(l),
    resolve: () => {
      throw new Error('injected');
    },
  });
  assert.equal(m.openaiModel(), REALTIME_CONFIG.model);
  assert.equal(m.openaiModel(), REALTIME_CONFIG.model);
  assert.equal(lines.length, 1);
});

test('a throwing logger never fails the failover', () => {
  const m = createFailoverOpenaiModel({
    storedModel: 'gpt-realtime-2',
    engineModelFor: () => 'x',
    remoteLog: () => {
      throw new Error('log down');
    },
    log: () => {
      throw new Error('console down');
    },
    resolve: () => {
      throw new Error('injected');
    },
  });
  assert.equal(m.openaiModel(), 'gpt-realtime-2');
});

test('a normal Grok call (no failover): unchanged, the resolver never runs', async () => {
  const c = call({ cfg: { model: 'gpt-realtime-2' }, initial: 'xai', resolve: realResolverSpy });
  await flush();
  assert.equal(c.engine.provider, 'xai');
  assert.equal(c.engine.model, grokOptions(c.cfg, BOTH).model);
  assert.equal(c.built.length, 1);
  assert.equal(c.resolverCalls(), 0);
  assert.equal(c.endOfCall().pricing, 'per_minute');
});

test('an OpenAI call failing over to Grok: the Grok record as today, the resolver never runs', async () => {
  const c = call({ cfg: { model: 'gpt-realtime-2' }, initial: 'openai', resolve: realResolverSpy });
  c.refuse();
  await flush();
  assert.equal(c.engine.provider, 'xai');
  assert.equal(c.engine.model, grokOptions(c.cfg, BOTH).model);
  assert.equal(c.resolverCalls(), 0);
});

test('a normal OpenAI call: session options byte-for-byte as on main, the stored model kept (legacy default included)', () => {
  const profiles: unknown[] = [
    undefined,
    { openaiReasoning: 'medium' },
    { openaiReasoning: 'none' },
    { openaiNoiseReduction: 'far_field' },
    { openaiTurnMode: 'semantic_vad', openaiEagerness: 'high' },
    { bargeIn: false, turnSensitivity: 5, pace: 'fast' },
    { languageHint: 'he' },
  ];
  const models = ['gpt-realtime-2', 'gpt-realtime-2.1', 'gpt-realtime-mini', 'gpt-realtime-2.1-mini', LATEST];
  let n = 0;
  for (const voiceProfile of profiles) {
    for (const model of models) {
      for (const primaryLanguage of ['fr', 'he', 'en']) {
        for (const speed of [1, 0.8, 1.3]) {
          const c = call({ cfg: { model, primaryLanguage, speed, voiceProfile, voice: 'cedar' }, initial: 'openai', resolve: realResolverSpy });
          const oracle = mainOpenaiOptions(c.cfg, 'cedar', mapOpenAI(c.profile, c.mapCtx), 'test-openai');
          assert.equal(ser(c.first.options), ser(oracle), `${model} ${primaryLanguage} ${speed} ${JSON.stringify(voiceProfile)}`);
          assert.equal(c.first.options['model'], model, 'the stored model, never resolved');
          assert.equal(c.engine.model, model);
          assert.equal(c.resolverCalls(), 0);
          n++;
        }
      }
    }
  }
  assert.equal(n, profiles.length * models.length * 9);
});
