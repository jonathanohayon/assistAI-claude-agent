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
 *   - one attempt may take 10 s at the start of a call and 6 s after a cut: a slow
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
 *   - mid-call, not bounded by this clock: a service that never answers again is
 *     given up 12.2 s after the cut at most (reconnectWorstCaseMs); one that
 *     refuses, after 4.1 s, so any cut under 4 s recovers.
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
export const RECONNECT_ATTEMPT_MS = 6_000;
/** What the attempts of one connection share (start, after a cut), and the least an attempt gets once it is spent. */
export const START_BUDGET_MS = 10_100;
export const RECONNECT_BUDGET_MS = 8_000;
export const LAST_ATTEMPT_MS = 100;

export interface EngineConnOptions {
  timeoutMs: number;
  maxRetry: number;
  retryIntervalMs: number;
  /** The engine answered: the next attempt begins a new connection. */
  opened: () => void;
}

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
  return Object.defineProperty(o, 'opened', {
    value: () => {
      everOpened = true;
      firstAt = null;
    },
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
 * after FIRST_RETRY_MS, the others after RETRY_INTERVAL_MS.
 */
export function reconnectWorstCaseMs(): number {
  let t = 0;
  for (let i = 0; i <= MAX_RETRY; i++) {
    if (i > 0) t += i === 1 ? FIRST_RETRY_MS : RETRY_INTERVAL_MS;
    t += Math.max(LAST_ATTEMPT_MS, Math.min(RECONNECT_ATTEMPT_MS, RECONNECT_BUDGET_MS - t));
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
  const stop = () => {
    for (const t of timers) clearTimeout(t);
    timers = [];
  };
  return {
    /** The call is over: no clock, no waiting connection. */
    stop: () => {
      stop();
      deps.standby?.stop();
    },
    /** May the call move to this engine now? Past the limit: only onto a connection already open. */
    mayMove: (engine: string): boolean =>
      expired ? (deps.standby?.isOpen(engine) ?? false) : !(deps.standby?.refused(engine) ?? false),
    watch(session: unknown, engine: string): void {
      try {
        const sess = session as EmitterSession & { activeSession?: unknown };
        stop();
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
          const to = move ? deps.other?.() : { engine, model: (sess as { realtimeModel?: unknown }).realtimeModel };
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
