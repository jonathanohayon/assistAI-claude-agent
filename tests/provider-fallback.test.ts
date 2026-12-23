// B: one automatic fallback to the other realtime provider when the first
// refuses before the agent has spoken. Injected model factory and fake
// session: no real xAI / OpenAI / Gemini call, mock data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { APIError, APIStatusError } from '@livekit/agents';

import { createProviderRefusalReporter } from '../src/provider-refusal.js';
import {
  FALLBACK_DEFAULT_VOICE,
  createProviderFailover,
  fallbackAgentOptions,
  fallbackProviderFor,
  installCloseGate,
  type ProviderFailover,
} from '../src/provider-fallback.js';
import type { RealtimeProvider } from '../src/realtime-provider.js';
import { createRefusalMessage } from '../src/refusal-message.js';

// Fake keys: presence only matters, never a real value.
const BOTH = { OPENAI_API_KEY: 'test-openai', XAI_API_KEY: 'test-xai' };

type Logged = { event: string; level: string; message: string; metadata: Record<string, unknown> };
type FakeModel = { provider: RealtimeProvider; voice: string };

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

const teamBlocked = () =>
  new APIError('xAI team blocked: out of credits', { body: { code: 'team_blocked', team_blocked: true }, retryable: false });
const status = (code: number) => new APIStatusError({ message: `refused the connection: ${code}`, options: { statusCode: code } });

/** A fake call: the SDK's order is the `error` event, then session._onError (which closes the session). */
function call(opts: {
  initial?: RealtimeProvider;
  env?: Record<string, string | undefined>;
  agentSpoke?: boolean;
  buildThrows?: boolean;
  noGate?: boolean;
  webhookMode?: boolean;
}) {
  const initial = opts.initial ?? 'xai';
  const steps: string[] = [];
  const logged: Logged[] = [];
  const lines: string[] = [];
  const built: FakeModel[] = [];
  let spoke = opts.agentSpoke === true;
  const initialModel: FakeModel = { provider: initial, voice: 'account-voice' };
  let currentModel: FakeModel = initialModel;
  const remoteLog = (_s: string, event: string, message: string, level: 'info' | 'warn' | 'error', metadata: Record<string, unknown>) => {
    logged.push({ event, level, message, metadata });
  };
  const session: Record<string, unknown> = opts.noGate
    ? {}
    : {
        _onError: (e: { recoverable?: boolean }) => {
          // The real SDK ignores a recoverable error and closes on the others.
          if (e.recoverable === false) steps.push('sdk_close');
        },
      };
  let failover: ProviderFailover | null = null;
  const gateInstalled = installCloseGate(session, (e) => failover?.shouldDropError(e) ?? false);
  failover = createProviderFailover<FakeModel>({
    initialProvider: initial,
    initialModel,
    env: opts.env ?? BOTH,
    webhookMode: opts.webhookMode === true,
    gateInstalled,
    hasAgentAudio: () => spoke,
    buildModel: (provider, voice) => {
      if (opts.buildThrows) throw new Error('constructor failed');
      const m = { provider, voice };
      built.push(m);
      return m;
    },
    swapModel: (model, provider) => {
      currentModel = model;
      // session.updateAgent(): the new agent's onEnter runs the normal opener.
      steps.push(`swap:${provider}`, `opener:${provider}`);
    },
    makeRefusalMessage: (provider) =>
      createRefusalMessage({
        provider,
        primaryLanguage: 'fr',
        hasAgentAudio: () => spoke,
        load: (file) => {
          steps.push(`load:${file}`);
          return { pcm: Buffer.alloc(480), durationSec: 0.01 };
        },
        play: async () => {
          steps.push('play');
        },
        hangup: async () => {
          steps.push('hangup');
        },
        remoteLog,
        log: (l) => lines.push(l),
      }),
    makeRefusalReporter: (provider) => createProviderRefusalReporter({ provider, remoteLog, log: (l) => lines.push(l) }),
    remoteLog,
    log: (l) => lines.push(l),
  });
  const f = failover;
  /** The SDK path of one realtime model error. */
  const refuse = (error: unknown, recoverable: boolean, source: FakeModel = currentModel) => {
    const inner = { type: 'realtime_model_error', timestamp: Date.now(), label: source.provider, error, recoverable };
    f.onSessionError({ type: 'error', error: inner, source, createdAt: Date.now() });
    (session['_onError'] as ((e: unknown) => void) | undefined)?.(inner);
  };
  return {
    f,
    steps,
    logged,
    lines,
    built,
    refuse,
    initialModel,
    gateInstalled,
    speak: () => {
      spoke = true;
    },
    events: (name: string) => logged.filter((l) => l.event === name),
  };
}

test('xai refuses before speaking: one openai session, its default voice, the opener runs, the event fires', async () => {
  const c = call({});
  c.refuse(teamBlocked(), false);
  await flush();
  assert.deepEqual(c.built, [{ provider: 'openai', voice: FALLBACK_DEFAULT_VOICE.openai }]);
  assert.equal(FALLBACK_DEFAULT_VOICE.openai, 'marin');
  assert.deepEqual(c.steps, ['swap:openai', 'opener:openai'], 'no sdk close, no message, no hangup');
  assert.equal(c.f.provider(), 'openai');
  assert.equal(c.f.fallbackStarted(), true);
  const ev = c.events('realtime_provider_fallback');
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0]!.metadata, { from: 'xai', to: 'openai', reason: 'team_blocked' });
  // #67 still names the first provider's refusal.
  const refused = c.events('realtime_provider_refused');
  assert.equal(refused.length, 1);
  assert.equal(refused[0]!.metadata['provider'], 'xai');
  assert.ok(c.lines.includes('[realtime] fallback from=xai to=openai reason=team_blocked'));
  // No secret in the fallback event or lines.
  const text = JSON.stringify(ev) + c.lines.join('\n');
  assert.ok(!text.includes('test-openai') && !text.includes('test-xai'));
});

test('the fallback agent keeps the same instructions, tools and per-call context', () => {
  const tools = { end_call: {}, check_availability: {} };
  const options = { instructions: 'STATIC\n\nPER_CALL_CONTEXT caller=+33…', tools };
  const model = { provider: 'openai' };
  const out = fallbackAgentOptions(options, model);
  assert.equal(out.instructions, options.instructions);
  assert.equal(out.tools, tools);
  assert.equal(out.llm, model);
  assert.equal((options as Record<string, unknown>)['llm'], undefined, 'the first agent options are untouched');
});

test('both providers refuse: exactly one fallback, then the message naming the last provider, then the hangup', async () => {
  const c = call({});
  c.refuse(teamBlocked(), false);
  await flush();
  c.refuse(status(401), false);
  await flush();
  assert.equal(c.built.length, 1, 'exactly one fallback');
  assert.deepEqual(c.steps, ['swap:openai', 'opener:openai', 'load:neutral.fr.wav', 'play', 'sdk_close', 'hangup']);
  const played = c.events('provider_refusal_message_played');
  assert.equal(played.length, 1);
  assert.equal(played[0]!.metadata['provider'], 'openai', 'the provider that refused last');
  // #67 reports both refusals, each with its provider.
  assert.deepEqual(
    c.events('realtime_provider_refused').map((e) => e.metadata['provider']),
    ['xai', 'openai'],
  );
  assert.equal(c.events('realtime_provider_fallback').length, 1);
});

test('a refusal AFTER the agent spoke: no fallback, the mid-call recording, then the line closes', async () => {
  const c = call({ agentSpoke: true });
  c.refuse(teamBlocked(), false);
  await flush();
  assert.equal(c.built.length, 0);
  assert.deepEqual(c.steps, ['load:midcall.fr.wav', 'play', 'sdk_close', 'hangup'], 'the SDK closes its session, we close the line');
  assert.equal(c.events('realtime_provider_fallback').length, 0);
  assert.equal(c.f.provider(), 'xai');
});

test('a recoverable 429: no fallback, no message, the session is not dropped', async () => {
  const c = call({});
  c.refuse(status(429), true);
  await flush();
  assert.equal(c.built.length, 0);
  assert.deepEqual(c.steps, []);
  assert.equal(c.f.fallbackStarted(), false);
  assert.equal(c.f.eligible(), true, 'a later unrecoverable refusal may still fall back');
  assert.equal(c.events('realtime_provider_refused')[0]?.metadata['reason'], 'rate_limited');
});

test('the other provider is not configured: straight to the spoken message', async () => {
  const c = call({ initial: 'openai', env: { OPENAI_API_KEY: 'test-openai' } });
  c.refuse(status(401), false);
  await flush();
  assert.equal(c.built.length, 0);
  assert.deepEqual(c.steps, ['load:neutral.fr.wav', 'play', 'sdk_close', 'hangup']);
  assert.equal(c.events('realtime_provider_fallback').length, 0);
});

test('REALTIME_PROVIDER forces openai, openai refuses: falls back to xai (default voice), the override is logged', async () => {
  const c = call({ initial: 'openai', env: { ...BOTH, REALTIME_PROVIDER: 'openai' } });
  c.refuse(status(403), false);
  await flush();
  assert.deepEqual(c.built, [{ provider: 'xai', voice: 'eve' }]);
  assert.deepEqual(c.steps, ['swap:xai', 'opener:xai']);
  assert.ok(c.lines.includes('[realtime] fallback with the REALTIME_PROVIDER=openai env override in force'));
  assert.deepEqual(c.events('realtime_provider_fallback')[0]!.metadata, {
    from: 'openai',
    to: 'xai',
    reason: 'forbidden',
    envOverride: 'openai',
  });
});

test('a throw while building the fallback: the message path, the SDK closes as today, never a throw', async () => {
  const c = call({ buildThrows: true });
  assert.doesNotThrow(() => c.refuse(teamBlocked(), false));
  await flush();
  assert.deepEqual(c.steps, ['load:neutral.fr.wav', 'play', 'sdk_close', 'hangup']);
  assert.equal(c.events('realtime_provider_fallback_failed').length, 1);
  assert.equal(c.events('provider_refusal_message_played')[0]?.metadata['provider'], 'xai');
  // Never a second attempt.
  c.refuse(teamBlocked(), false);
  await flush();
  assert.equal(c.events('provider_refusal_message_played').length, 1);
});

test('late errors from the replaced provider are ignored: no message, no hangup, no session close', async () => {
  const c = call({});
  c.refuse(teamBlocked(), false);
  await flush();
  c.refuse(status(403), false, c.initialModel);
  await flush();
  assert.deepEqual(c.steps, ['swap:openai', 'opener:openai']);
  assert.equal(c.events('realtime_provider_refused').length, 1);
});

test('no close gate (SDK internals changed): no fallback, today behaviour with the message', async () => {
  const c = call({ noGate: true });
  assert.equal(c.gateInstalled, false);
  c.refuse(teamBlocked(), false);
  await flush();
  assert.equal(c.built.length, 0);
  assert.deepEqual(c.steps, ['load:neutral.fr.wav', 'play', 'hangup']);
});

test('gemini refuses: falls back to openai', async () => {
  const c = call({ initial: 'gemini', env: { ...BOTH, GOOGLE_API_KEY: 'test-google' } });
  c.refuse(status(403), false);
  await flush();
  assert.deepEqual(c.built, [{ provider: 'openai', voice: 'marin' }]);
});

test('which provider a call falls back to', () => {
  assert.equal(fallbackProviderFor('xai', { env: BOTH }), 'openai');
  assert.equal(fallbackProviderFor('gemini', { env: BOTH }), 'openai');
  assert.equal(fallbackProviderFor('openai', { env: BOTH }), 'xai');
  assert.equal(fallbackProviderFor('openai', { env: { OPENAI_API_KEY: 'k' } }), null);
  assert.equal(fallbackProviderFor('openai', { env: { OPENAI_API_KEY: 'k', XAI_API_KEY: '  ' } }), null);
  assert.equal(fallbackProviderFor('xai', { env: { XAI_API_KEY: 'k' } }), null);
  // BYO external-brain mode stays on OpenAI.
  assert.equal(fallbackProviderFor('openai', { env: BOTH, webhookMode: true }), null);
});

test('the close gate drops only the marked errors and leaves the rest to the SDK', () => {
  const seen: unknown[] = [];
  const session: Record<string, unknown> = {
    _onError(this: unknown, e: unknown) {
      seen.push([this, e]);
    },
  };
  const marked = { type: 'realtime_model_error' };
  const other = { type: 'realtime_model_error' };
  assert.equal(
    installCloseGate(session, (e) => e === marked),
    true,
  );
  (session['_onError'] as (e: unknown) => void)(marked);
  (session['_onError'] as (e: unknown) => void)(other);
  assert.deepEqual(seen, [[session, other]], 'the original runs bound to the session');
  // A throwing predicate never swallows an error.
  const s2: Record<string, unknown> = { _onError: (e: unknown) => seen.push(e) };
  installCloseGate(s2, () => {
    throw new Error('x');
  });
  (s2['_onError'] as (e: unknown) => void)(marked);
  assert.equal(seen.at(-1), marked);
});
