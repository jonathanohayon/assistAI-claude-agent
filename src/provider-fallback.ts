/**
 * B: ONE automatic fallback to the other realtime provider when the first
 * refuses before the agent has spoken.
 *
 * Why: on 04/12/2026 xAI refused the worker's key (403 team_blocked) and every
 * xAI call was silent until the VP forced REALTIME_PROVIDER=openai for every
 * call by hand. This module makes that manual switch unnecessary.
 *
 * Trigger: the SAME condition as #68's spoken message: an UNRECOVERABLE
 * realtime model error (isSessionClosingProviderError) BEFORE the ENGINE
 * produced any audio on this call (the pre-rendered greeting is ours: it does
 * not count, src/agent-audio.ts). Never mid-conversation, never on a
 * recoverable error (a 429 the plugin retries), except one the fatal gate
 * knows cannot recover (onFatalError: a bad key or no quota that Gemini's
 * plugin still retries).
 *
 * Action: ONE retry on the other configured provider (xai ↔ openai,
 * gemini → openai; openai → xai only when XAI_API_KEY is set), with that
 * provider's DEFAULT voice and the same agent (instructions, tools, per-call
 * context, language). The AgentSession is kept: the failed realtime model is
 * replaced by `session.updateAgent()` with an agent built on the new model,
 * which closes the failed realtime session, opens the new one on the same
 * room and runs the agent's onEnter (the normal opener) again. Every session
 * listener (transcript, metrics, hangup, tools) stays wired.
 *
 * The SDK closes the AgentSession on an unrecoverable error right after the
 * `error` event (AgentActivity.onError: emit, then session._onError). The
 * close gate (installCloseGate) wraps `_onError` on this session instance and
 * drops exactly the error objects this module marked: the one that started
 * the fallback, and late errors from the replaced model. Any other error goes
 * to the SDK untouched. If `_onError` is missing (SDK change), no gate, no
 * fallback: today's behaviour.
 *
 * One way back: an engine left only because it was slow to connect
 * (src/start-deadline.ts, isSlowStart) takes the call again, once, with its own
 * voice and model, if the other one fails before it is heard. Never a third move.
 *
 * Never a loop: at most one fallback per call. The fallback provider refusing
 * before speaking → #68 / #69's spoken message naming the provider that
 * refused LAST, then the hangup, exactly as today.
 *
 * Fail-open: a throw while building the fallback model or swapping the agent
 * → the error is NOT dropped (the SDK closes the session as today) and #68's
 * message plays. This module never throws.
 *
 * Events: `[realtime] fallback from=<p1> to=<p2> reason=<r>` (+ one line when
 * the REALTIME_PROVIDER env override was in force) and the agent event
 * `realtime_provider_fallback` { from, to, reason } on the call log. No key,
 * no provider text. #67's `realtime_provider_refused` still fires for the
 * first provider (and for the fallback provider if it refuses too).
 */
import { refusalReasonOf, isSessionClosingProviderError, type RefusalMessage } from './refusal-message.js';
import type { RealtimeProvider } from './realtime-provider.js';
import { isSlowStart } from './start-deadline.js';
import { VOICE_IDS } from 'tamara-voice/public';

type Env = Record<string, string | undefined>;

/** The env variable holding each provider's key (its presence = "configured"; never printed). */
export const PROVIDER_KEY_ENV: Record<RealtimeProvider, string> = {
  openai: 'OPENAI_API_KEY',
  gemini: 'GOOGLE_API_KEY',
  xai: 'XAI_API_KEY',
  // #671: GPT-Live bills the OpenAI account.
  openai_live: 'OPENAI_API_KEY',
};

/**
 * Each provider's DEFAULT voice for a fallback session. Not the account's
 * voice: it may not exist on the other engine. marin is the dashboard's
 * default OpenAI voice; eve is xAI's documented default; Kore the Gemini one.
 */
export const FALLBACK_DEFAULT_VOICE: Record<RealtimeProvider, string> = {
  openai: 'marin',
  xai: 'eve',
  gemini: 'Kore',
  // #671: GPT-Live's default (a failover never goes TO it: see fallbackProviderFor).
  openai_live: 'marin',
};

/**
 * THE voice of a fallback session, for BOTH fallbacks: GPT-Live's build failure
 * (src/engine-choice.ts) and this module's session failover. Onto OpenAI: the
 * account's OpenAI voice (`cfg.voice`), else the rule's default (marin). Onto
 * any other engine: that engine's default (the account's voice may not exist there).
 * An account voice that is not an OpenAI voice → the default.
 */
export function fallbackVoiceFor(to: RealtimeProvider, accountVoice: string | null | undefined): string {
  if (to !== 'openai') return FALLBACK_DEFAULT_VOICE[to];
  // Only an OpenAI voice: the web serves `voice` = the stored voiceId on every engine
  // (lib/voice/engine.ts v1EngineSettings), a free string; a Gemini / Grok / GPT-Live
  // name there would make the OpenAI fallback session fail.
  return accountVoice && OPENAI_VOICE_IDS.has(accountVoice) ? accountVoice : FALLBACK_DEFAULT_VOICE.openai;
}

/** The OpenAI voices an account can hold (tamara-voice's one voice table, VOICE_IDS). */
const OPENAI_VOICE_IDS: ReadonlySet<string> = new Set(VOICE_IDS);

export function providerConfigured(p: RealtimeProvider, env: Env = process.env): boolean {
  return Boolean(env[PROVIDER_KEY_ENV[p]]?.trim());
}

/**
 * The provider a call falls back to when `failed` refuses, or null:
 * xai → openai, gemini → openai, openai_live (GPT-Live, #671) → openai,
 * openai → xai (only when xAI is configured).
 * BYO external-brain mode (webhookMode) relies on OpenAI's create_response:
 * no fallback there.
 */
export function fallbackProviderFor(
  failed: RealtimeProvider,
  opts: { env?: Env; webhookMode?: boolean } = {},
): RealtimeProvider | null {
  if (opts.webhookMode) return null;
  const env = opts.env ?? process.env;
  const to: RealtimeProvider = failed === 'openai' ? 'xai' : 'openai';
  return providerConfigured(to, env) ? to : null;
}

type RemoteLog = (
  source: string,
  event: string,
  message: string,
  level: 'info' | 'warn' | 'error',
  metadata: Record<string, unknown>,
) => unknown;

export interface ProviderFailoverDeps<M> {
  /** The provider the call started on (after the env override / key fallback). */
  initialProvider: RealtimeProvider;
  /** The model of the first session: errors are matched to their model by the event's `source`. */
  initialModel: M;
  env?: Env;
  webhookMode?: boolean;
  /** False when the close gate could not be installed: no fallback (today's behaviour). */
  gateInstalled: boolean;
  /** True once the engine itself spoke on this call (the pre-rendered greeting does not count). */
  hasAgentAudio: () => boolean;
  /** The account's OpenAI voice (`cfg.voice`): the fallback voice onto OpenAI (fallbackVoiceFor). */
  accountVoice?: string | null | undefined;
  /** Builds the fallback realtime model (injected: no provider call in tests). */
  buildModel: (provider: RealtimeProvider, voice: string) => M;
  /** Puts the new model in charge on the same AgentSession (updateAgent); runs the opener. */
  swapModel: (model: M, provider: RealtimeProvider, back: boolean) => void;
  /** Builds the first session's model again (its own voice and model id), for the way back. Absent: no way back. */
  buildFirstModel?: () => M;
  /** False when that engine can't take the call now (src/start-deadline.ts `mayMove`). */
  mayMove?: (provider: RealtimeProvider) => boolean;
  /** The bare connections (src/standby.ts): told when the call moves, and when it ends. */
  standby?: { leave: (mayComeBack: boolean) => void; end: () => void };
  /** #68 / #69's message for a provider (the one that refused last). */
  makeRefusalMessage: (provider: RealtimeProvider) => RefusalMessage;
  /** #67's reporter for a provider. */
  makeRefusalReporter: (provider: RealtimeProvider) => (ev: unknown) => boolean;
  remoteLog: RemoteLog;
  log?: (line: string) => void;
}

export interface ProviderFailover<M = unknown> {
  /** The AgentSession `error` listener. Never throws. */
  onSessionError: (ev: unknown) => void;
  /**
   * The fatal gate's call (src/realtime-errors.ts): this error of `provider`
   * can never recover, whatever its `recoverable` flag. Moves the call to the
   * other provider, else plays the message and closes the line. `error` is the
   * provider's error. Never throws.
   */
  onFatalError: (provider: RealtimeProvider, error: unknown) => void;
  /** The session is gone and nobody handled it: the message, then the line closes. Once per call. */
  lineLost: () => Promise<void>;
  /** The close gate's question: is this SDK error one to drop (do not close the session)? */
  shouldDropError: (error: unknown) => boolean;
  /** The provider currently serving the call. */
  provider: () => RealtimeProvider;
  /** The engine a fallback would run, with its model already built: startFallback then uses it. Null: none. */
  prepare: () => { engine: RealtimeProvider; model: M } | null;
  /** The first engine, while the call may still go back to it; else null. */
  wayBack: () => RealtimeProvider | null;
  /** True once the call has moved to another engine. */
  fallbackStarted: () => boolean;
  /** True while a refusal right now would start a fallback (the fatal-close grace uses it). */
  eligible: () => boolean;
  /** The refusal message playout in flight (resolved when none). Never rejects. */
  playout: () => Promise<void>;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

export function createProviderFailover<M>(deps: ProviderFailoverDeps<M>): ProviderFailover<M> {
  const log = deps.log ?? ((line: string) => console.warn(line));
  const env = deps.env ?? process.env;
  let activeProvider = deps.initialProvider;
  let activeModel: M = deps.initialModel;
  let moves = 0;
  /** The first engine was only slow: the call may come back to it. */
  let firstWasSlow = false;
  let prepared: { engine: RealtimeProvider; model: M } | null = null;
  const dropped = new WeakSet<object>();
  let reporter = deps.makeRefusalReporter(activeProvider);
  let message = deps.makeRefusalMessage(activeProvider);

  const target = (): RealtimeProvider | null =>
    moves === 0
      ? fallbackProviderFor(activeProvider, { env, webhookMode: deps.webhookMode === true })
      : moves === 1 && firstWasSlow && deps.buildFirstModel
        ? deps.initialProvider
        : null;

  const eligible = (): boolean => {
    try {
      const to = target();
      return deps.gateInstalled && !deps.hasAgentAudio() && to !== null && (deps.mayMove?.(to) ?? true);
    } catch {
      return false;
    }
  };

  const buildTarget = (to: RealtimeProvider): M => deps.buildModel(to, fallbackVoiceFor(to, deps.accountVoice));

  const drop = (inner: unknown) => {
    if (isObj(inner)) dropped.add(inner);
  };

  /** Builds and swaps; true on success. On failure nothing is dropped and the message path runs. */
  const startFallback = (to: RealtimeProvider, ev: Record<string, unknown>): boolean => {
    const from = activeProvider;
    const reason = refusalReasonOf(from, ev) ?? 'unknown';
    const back = moves === 1;
    if (!back) firstWasSlow = isSlowStart((ev['error'] as { error?: unknown } | undefined)?.error);
    moves++;
    const override = env['REALTIME_PROVIDER']?.trim();
    try {
      log(`[realtime] fallback from=${from} to=${to} reason=${reason}`);
      if (override) log(`[realtime] fallback with the REALTIME_PROVIDER=${override} env override in force`);
      void Promise.resolve(
        deps.remoteLog(
          'agent',
          'realtime_provider_fallback',
          `Realtime provider ${from} refused before the agent spoke (${reason}): the call retries once on ${to}` +
            (override ? ` (REALTIME_PROVIDER=${override} override in force)` : ''),
          'warn',
          { from, to, reason, ...(override ? { envOverride: override } : {}) },
        ),
      ).catch(() => {});
    } catch {
      // logging never blocks the fallback
    }
    try {
      const model = back ? deps.buildFirstModel!() : prepared?.engine === to ? prepared.model : buildTarget(to);
      const nextReporter = deps.makeRefusalReporter(to);
      const nextMessage = deps.makeRefusalMessage(to);
      deps.standby?.leave(firstWasSlow && !back);
      deps.swapModel(model, to, back);
      activeProvider = to;
      activeModel = model;
      reporter = nextReporter;
      message = nextMessage;
      return true;
    } catch (e) {
      log(`[realtime] fallback to=${to} failed (${(e as Error)?.message ?? 'error'}), playing the refusal message`);
      void Promise.resolve(
        deps.remoteLog(
          'agent',
          'realtime_provider_fallback_failed',
          `The fallback from ${from} to ${to} could not be built: the caller hears the refusal message`,
          'error',
          { from, to, reason },
        ),
      ).catch(() => {});
      return false;
    }
  };

  /** The other provider when possible (true), else the message + the hangup (false). */
  const moveOrEnd = (ev: Record<string, unknown>): boolean => {
    const to = eligible() ? target() : null;
    if (to && startFallback(to, ev)) return true;
    deps.standby?.end();
    void message.onRefusal();
    return false;
  };

  return {
    onFatalError: (provider: RealtimeProvider, error: unknown) => {
      try {
        if (provider !== activeProvider) {
          log(`[realtime] fatal from the replaced provider ${provider} ignored`);
          return;
        }
        // Same shape as the AgentSession event, for #67's log and A2b's memory.
        const ev = { error: { type: 'realtime_model_error', error, recoverable: false } };
        reporter(ev);
        message.observe(ev);
        moveOrEnd(ev);
      } catch (e) {
        log(`[realtime] fatal error handler threw (${(e as Error)?.message ?? 'error'})`);
      }
    },
    lineLost: async () => {
      await message.onRefusal().catch(() => {});
    },
    onSessionError: (ev: unknown) => {
      try {
        if (!isObj(ev)) return;
        const inner = ev['error'];
        const isRealtime = isObj(inner) && inner['type'] === 'realtime_model_error';
        // A late error from the replaced model (its session is being closed):
        // never a message, never a hangup, never a session close.
        if (moves > 0 && isRealtime && 'source' in ev && ev['source'] !== undefined && ev['source'] !== activeModel) {
          drop(inner);
          log('[realtime] error from the replaced provider ignored after the fallback');
          return;
        }
        // #67's log (also a recoverable 429), then A2b's credits memory.
        reporter(ev);
        message.observe(ev);
        if (!isSessionClosingProviderError(ev)) return;
        if (moveOrEnd(ev)) drop(inner);
      } catch (e) {
        log(`[realtime] failover listener threw (${(e as Error)?.message ?? 'error'})`);
      }
    },
    prepare: () => {
      const to = eligible() ? target() : null;
      if (!to || moves > 0) return null;
      return (prepared ??= { engine: to, model: buildTarget(to) });
    },
    wayBack: () => (moves === 1 && eligible() ? target() : null),
    shouldDropError: (error: unknown) => isObj(error) && dropped.has(error),
    provider: () => activeProvider,
    fallbackStarted: () => moves > 0,
    eligible,
    playout: () => message.playout(),
  };
}

/**
 * The fallback agent's options: the first agent's options unchanged (same
 * instructions with the per-call context, same tools, same language) plus
 * the fallback realtime model.
 */
export function fallbackAgentOptions<O extends object, M>(options: O, model: M): O & { llm: M } {
  return { ...options, llm: model };
}

/**
 * Wraps the session's `_onError` (AgentSession internal, called right after
 * the `error` event) on THIS instance: errors the failover marked are dropped,
 * everything else reaches the SDK unchanged. False (and nothing changed) when
 * the method is missing. Never throws.
 */
export function installCloseGate(session: unknown, shouldDrop: (error: unknown) => boolean): boolean {
  try {
    if (!isObj(session)) return false;
    const original = session['_onError'];
    if (typeof original !== 'function') return false;
    const bound = (original as (e: unknown) => unknown).bind(session);
    session['_onError'] = (error: unknown) => {
      let drop = false;
      try {
        drop = shouldDrop(error);
      } catch {
        drop = false;
      }
      if (drop) return undefined;
      return bound(error);
    };
    return true;
  } catch {
    return false;
  }
}
