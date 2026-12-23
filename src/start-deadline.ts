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
 *   - one attempt may take 8 s at the start of a call and 6 s after a cut: a slow
 *     engine answers late rather than never. Cut at 2 s and begun again, one that
 *     always needs 3 s never connected.
 *   - the attempts share one budget, counted from the first one: a long attempt
 *     leaves less to the next, a refused one (over at once) leaves nearly all.
 *   - ENGINE_START_MS 4 500: then the other engine starts, when there is one.
 *   - CALL_START_MS 10 500, from the first engine's start: the other engine gets
 *     6 s; with no other engine, the first one keeps trying. Then the call is
 *     over: one recorded sentence (src/refusal-message.ts), under 12 s.
 *   - mid-call, not bounded by this clock: a service that never answers again is
 *     given up 12.2 s after the cut at most (reconnectWorstCaseMs); one that
 *     refuses, after 4.1 s, so any cut under 4 s recovers.
 *
 * On expiry: one unrecoverable `error` on the session, as the connect guard
 * does (src/connect-guard.ts): the path a refused connection already takes.
 * Never fires once the engine answered or spoke. Never throws.
 */
import { APITimeoutError } from '@livekit/agents';

import { logConnectAttempts } from './connect-log.js';

/** The plugin's own waits (OpenAI Realtime and Grok, the same base): the first retry, then each other one. */
export const FIRST_RETRY_MS = 100;
export const RETRY_INTERVAL_MS = 2_000;
export const MAX_RETRY = 3;
/** The longest single attempt: at the start of a call, and after a cut. */
export const START_ATTEMPT_MS = 8_000;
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
  const stop = () => {
    for (const t of timers) clearTimeout(t);
    timers = [];
  };
  return {
    stop,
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
        const check = (afterMs: number, last: boolean) => () => {
          try {
            if (isConnected() || deps.engineSpoke()) return stop();
            if (!last && !deps.canMove()) return; // nobody else to answer: keep trying
            stop();
            log(`[realtime] start_deadline engine=${engine} after_ms=${afterMs}: not connected, reported as unrecoverable`);
            sess.emit('error', {
              type: 'realtime_model_error',
              timestamp: Date.now(),
              label: engine,
              error: new APITimeoutError({ message: 'realtime connection timed out at call start', options: { retryable: false } }),
              recoverable: false,
            });
          } catch {
            // never break the session
          }
        };
        // A session that starts late (the pre-rendered greeting played first, so
        // no silence yet) still gets one engine's time.
        const callLeft = Math.max(ENGINE_START_MS, callT0 + CALL_START_MS - now);
        timers = [setTimeout(check(CALL_START_MS, true), callLeft)];
        if (ENGINE_START_MS < callLeft) timers.push(setTimeout(check(ENGINE_START_MS, false), ENGINE_START_MS));
      } catch {
        // fail-open: the plugin's own limits
      }
    },
  };
}
