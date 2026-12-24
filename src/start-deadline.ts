/**
 * How long a call may wait for its realtime engine to CONNECT.
 * Unit-tested in tests/start-deadline.test.ts.
 *
 * Why not only the plugins' connect options: they are the same for the first
 * connection and for a reconnection mid-call. Few attempts would make the start
 * short but would lose a call on a 1 s network cut (a refused socket fails at
 * once, so 2 attempts are over in 100 ms). So the plugin keeps its 4 attempts,
 * each bounded (engineConnOptions), and this clock alone bounds the start.
 *
 * The numbers:
 *   - one attempt may take 10 s, at the start of a call and after a cut: a slow
 *     engine answers late rather than never. Cut at 2 s and begun again, one that
 *     always needs 3 s never connected.
 *   - the attempts share one budget, counted from the first one: a long attempt
 *     leaves less to the next, a refused one (over at once) leaves nearly all.
 *   - ENGINE_START_MS 4 500: the first engine is NOT dropped; a second, bare
 *     connection is opened beside it (src/standby.ts), to the other engine, or
 *     to the same one when there is no other. The first to open serves. The
 *     other one waits until the caller hears the engine: it takes the call if
 *     the serving one fails before that.
 *   - CALL_START_MS 10 500, from the first engine's start: nothing opened, the
 *     call is over: one recorded sentence (src/refusal-message.ts). An engine
 *     that has just been connected always has ENGINE_START_MS to say something.
 *   - ENGINE_START_MS again, from the moment the second engine is asked to speak:
 *     still not heard and no tool begun, the call goes back to the first engine
 *     if its connection is open, or as soon as it opens.
 *   - after a cut, not bounded by this clock: a second connection to the same
 *     engine is opened beside the first at ENGINE_START_MS (src/standby.ts), and
 *     the first to open serves. A service that never answers again is given up
 *     RECONNECT_BUDGET_MS (24 s) after the first new attempt; one that refuses,
 *     after 4.1 s, so any cut under 4 s recovers.
 *
 * On expiry: one unrecoverable `error` on the session, as the connect guard
 * does (src/connect-guard.ts): the path a refused connection already takes.
 * Never fires once the engine answered or spoke. Never throws.
 */
import { APIError, APITimeoutError } from '@livekit/agents';

import { logConnectAttempts } from './connect-log.js';
import type { BareModel, Standby } from './standby.js';

/** The plugin's own waits (OpenAI Realtime and Grok, the same base): the first retry, then each other one. */
export const FIRST_RETRY_MS = 100;
export const RETRY_INTERVAL_MS = 2_000;
export const MAX_RETRY = 3;
/** The longest single attempt: at the start of a call, and after a cut. */
export const START_ATTEMPT_MS = 10_000;
export const RECONNECT_ATTEMPT_MS = 10_000;
/** What the attempts of one connection share (start, after a cut), and the least an attempt gets once it is spent. */
export const START_BUDGET_MS = 10_100;
export const RECONNECT_BUDGET_MS = 24_000;
export const LAST_ATTEMPT_MS = 100;
/** After a cut, less than this is not an attempt: the engine is given up instead. */
export const MIN_RECONNECT_MS = 1_000;

export interface EngineConnOptions {
  timeoutMs: number;
  maxRetry: number;
  retryIntervalMs: number;
  /** The engine answered: the next attempt begins a new connection. */
  opened: () => void;
  /** After a cut: when its first new attempt began. Null: connected, or at the start of a call. */
  cutAt: () => number | null;
}

/** After a cut: is there still time for a real attempt, `afterMs` from now? */
export const canReconnect = (cutAt: number, afterMs = 0): boolean => cutAt + RECONNECT_BUDGET_MS - Date.now() - afterMs >= MIN_RECONNECT_MS;

/**
 * One engine's connect options, for ONE model (one call, one session): the
 * plugin reads `timeoutMs` at each attempt. Never spread the result: a copy
 * would freeze the first value.
 */
export function engineConnOptions(): EngineConnOptions {
  let everOpened = false;
  let firstAt: number | null = null;
  const o = {
    maxRetry: MAX_RETRY,
    retryIntervalMs: RETRY_INTERVAL_MS,
    get timeoutMs() {
      const now = Date.now();
      firstAt ??= now;
      const [attempt, budget] = everOpened ? [RECONNECT_ATTEMPT_MS, RECONNECT_BUDGET_MS] : [START_ATTEMPT_MS, START_BUDGET_MS];
      return Math.max(LAST_ATTEMPT_MS, Math.min(attempt, firstAt + budget - now));
    },
  };
  // Not enumerable: the plugin's options stay the SDK's three keys.
  return Object.defineProperties(o, {
    opened: {
      value: () => {
        everOpened = true;
        firstAt = null;
      },
    },
    cutAt: { value: () => (everOpened ? firstAt : null) },
  }) as EngineConnOptions;
}

/** The errors by which the clock moves a call whose engine was only slow: it may still be come back to. */
const slowStarts = new WeakSet<object>();
export const isSlowStart = (error: unknown): boolean => typeof error === 'object' && error !== null && slowStarts.has(error);

export const ENGINE_START_MS = 4_500;
export const CALL_START_MS = 10_500;

/**
 * The longest a mid-call reconnection may last before it is given up (a service
 * that never answers): one attempt at once, then MAX_RETRY more, the first
 * after FIRST_RETRY_MS, the others after RETRY_INTERVAL_MS, while there is time
 * for a real one (src/standby.ts).
 */
export function reconnectWorstCaseMs(): number {
  let t = 0;
  for (let i = 0; i <= MAX_RETRY; i++) {
    const wait = i === 0 ? 0 : i === 1 ? FIRST_RETRY_MS : RETRY_INTERVAL_MS;
    if (RECONNECT_BUDGET_MS - t - wait < MIN_RECONNECT_MS) break;
    t += wait + Math.min(RECONNECT_ATTEMPT_MS, RECONNECT_BUDGET_MS - t - wait);
  }
  return t;
}

type EmitterSession = {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  emit(event: string, ...args: unknown[]): unknown;
};

export interface StartDeadlineDeps {
  /** True once the engine itself spoke on this call. */
  engineSpoke: () => boolean;
  /** True while a refusal right now would move the call to another engine. */
  canMove: () => boolean;
  /** The call's bare connections (src/standby.ts). Without it the call moves at ENGINE_START_MS. */
  standby?: Standby;
  /** The engine the call would move to, and its model (src/provider-fallback.ts `prepare`). */
  other?: () => { engine: string; model: unknown } | null;
  /** The first engine, while the call may still go back to it (src/provider-fallback.ts `wayBack`). */
  wayBack?: () => string | null;
  log?: (line: string) => void;
  /** One line per connection attempt (src/connect-log.ts); default: the console. */
  connectLog?: (line: string) => void;
}

/**
 * One per call; `watch` is called by every engine's session hook. A new
 * session replaces the previous one's clock but not the call's.
 */
export function createStartDeadline(deps: StartDeadlineDeps) {
  const log = deps.log ?? ((l: string) => console.warn(l));
  let callT0: number | null = null;
  let timers: Array<ReturnType<typeof setTimeout>> = [];
  let expired = false;
  /** The clock of the engine asked to speak: the first event doesn't stop it. */
  let mute: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    for (const t of timers) clearTimeout(t);
    timers = [];
  };
  /**
   * The engine that took the call from a slow one, asked to speak and mute:
   * back to the first one, on its waiting connection. Its first sound or its
   * first tool call settles it: we stay.
   */
  const watchMute = (sess: EmitterSession, engine: string) => {
    let asked = false;
    let settled = false;
    sess.on('openai_server_event_received', (ev) => {
      const e = ev as { type?: string; item?: { type?: string } } | undefined;
      if (/^response\.(output_)?audio\.delta$/.test(e?.type ?? '') || e?.type?.startsWith('response.function_call_arguments.') || e?.item?.type === 'function_call') settled = true;
    });
    const goBack = () => {
      try {
        if (settled || deps.engineSpoke() || !deps.wayBack?.()) return;
        settled = true;
        log(`[realtime] start_deadline engine=${engine}: connected, asked to speak and mute, back to the first engine`);
        const error = new APITimeoutError({ message: 'the engine was asked to speak and stayed mute', options: { retryable: false } });
        sess.emit('error', { type: 'realtime_model_error', timestamp: Date.now(), label: engine, error, recoverable: false });
      } catch {
        // never break the session
      }
    };
    sess.on('openai_client_event_queued', (ev) => {
      if (asked || (ev as { type?: string } | undefined)?.type !== 'response.create' || !deps.wayBack?.()) return;
      asked = true;
      mute = setTimeout(() => {
        const first = deps.wayBack?.();
        if (first) deps.standby?.whenOpen(first, goBack);
      }, ENGINE_START_MS);
    });
  };
  return {
    /** The call is over: no clock, no waiting connection. */
    stop: () => {
      stop();
      clearTimeout(mute);
      deps.standby?.stop();
    },
    /** May the call move to this engine now? Past the limit: only onto a connection already open. */
    mayMove: (engine: string): boolean =>
      expired ? (deps.standby?.isOpen(engine) ?? false) : !(deps.standby?.refused(engine) ?? false),
    watch(session: unknown, engine: string): void {
      try {
        const sess = session as EmitterSession & { activeSession?: unknown };
        stop();
        clearTimeout(mute);
        const now = Date.now();
        callT0 ??= now;
        let connected = false;
        if (engine === 'gemini') {
          // No "connected" event on Gemini: the plugin's own field says it. Gone
          // (an SDK change) → no deadline, rather than cutting healthy calls.
          if (!('activeSession' in sess)) return;
        } else {
          logConnectAttempts(sess, engine, deps.connectLog);
          // The model's own options object (engineConnOptions). Gone (an SDK
          // change) → a reconnection keeps the start's budget, already spent.
          const conn = (sess as { _options?: { connOptions?: Partial<EngineConnOptions> } })._options?.connOptions;
          sess.on('openai_server_event_received', (ev) => {
            if ((ev as { type?: string } | undefined)?.type !== 'error') conn?.opened?.();
            if (connected || (ev as { type?: string } | undefined)?.type === 'error') return;
            connected = true;
            stop();
          });
        }
        watchMute(sess, engine);
        const isConnected = () => connected || (engine === 'gemini' && sess.activeSession !== undefined);
        const report = (what: string, slow: boolean) => {
          stop();
          log(`[realtime] start_deadline engine=${engine} after_ms=${Date.now() - now}: ${what}, reported as unrecoverable`);
          const error = new APITimeoutError({ message: 'realtime connection timed out at call start', options: { retryable: false } });
          if (slow) slowStarts.add(error);
          sess.emit('error', { type: 'realtime_model_error', timestamp: Date.now(), label: engine, error, recoverable: false });
        };
        /** True: the second connection is on its way (or was already used), this engine keeps its time. */
        const openStandby = (): boolean => {
          const standby = deps.standby;
          if (!standby) return false;
          if (standby.used()) return true;
          const move = deps.canMove();
          const itself = (sess as { realtimeModel?: Partial<BareModel> }).realtimeModel;
          const to = move ? deps.other?.() : { engine, model: itself };
          const model = to?.model as Partial<BareModel> | undefined;
          if (!to || typeof model?.openBare !== 'function') return false;
          const moveNow = (what: string, slow: boolean) => {
            try {
              if (isConnected() || deps.engineSpoke()) return;
              if (deps.canMove()) report(what, slow);
              else standby.end();
            } catch {
              // never break the session
            }
          };
          const open = () => {
            const opening = model.openBare!();
            // Not an answer of the engine: the bare connection itself can't be made
            // (an SDK change). The call moves now, and the new session connects by itself.
            opening.catch((e: unknown) => {
              if (move && !(e instanceof APIError)) moveNow('not connected', false);
            });
            return opening;
          };
          standby.start(
            to.engine,
            open,
            () => moveNow('not connected and another engine is', true),
            () => !isConnected() && !deps.engineSpoke(),
            // The other engine refuses for good: as if there were none.
            move && typeof itself?.openBare === 'function' ? { engine, real: () => itself.openBare!() } : undefined,
          );
          return true;
        };
        const check = (last: boolean) => () => {
          try {
            if (isConnected() || deps.engineSpoke()) return stop();
            if (!last) {
              try {
                if (openStandby()) return;
              } catch {
                // the move without a second connection, below
              }
              if (!deps.canMove()) return; // nobody else to answer: keep trying
            } else {
              // Its connection has just opened: it gets the time to say something.
              const openedAt = deps.standby?.openedAt(sess) ?? 0;
              const more = openedAt ? openedAt + ENGINE_START_MS - Date.now() : 0;
              if (more > 0) return void timers.push(setTimeout(check(true), more));
              expired = true;
            }
            report('not connected', false);
          } catch {
            // never break the session
          }
        };
        // A session that starts late (the pre-rendered greeting played first, so
        // no silence yet) still gets one engine's time.
        const callLeft = Math.max(ENGINE_START_MS, callT0 + CALL_START_MS - now);
        timers = [setTimeout(check(true), callLeft)];
        if (ENGINE_START_MS < callLeft) timers.push(setTimeout(check(false), ENGINE_START_MS));
      } catch {
        // fail-open: the plugin's own limits
      }
    },
  };
}
