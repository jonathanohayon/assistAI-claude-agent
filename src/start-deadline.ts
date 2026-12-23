/**
 * How long a call may wait for its realtime engine to CONNECT.
 * Unit-tested in tests/start-deadline.test.ts.
 *
 * Why not only the plugins' connect options: they are the same for the first
 * connection and for a reconnection mid-call. Few attempts would make the start
 * short but would lose a call on a 1 s network cut (a refused socket fails at
 * once, so 2 attempts are over in 100 ms). So the plugin keeps its 4 attempts,
 * each shorter (REALTIME_CONN_OPTIONS), and this clock alone bounds the start.
 *
 * The numbers:
 *   - timeoutMs, FIRST attempt 8 000: a slow engine answers late rather than
 *     never. Cut at 2 s and begun again, one that always needs 3 s never
 *     connected. The clocks below still bound the caller's wait, and 8 s leaves
 *     time for one more attempt before the call's end.
 *   - timeoutMs, every later attempt 2 000 (a reconnection mid-call included): a
 *     handshake is about 4 round trips (0.5 s at 120 ms) and one lost SYN costs
 *     1 s more (the SDK default is 10 s).
 *   - ENGINE_START_MS 4 500: then the other engine starts, when there is one.
 *   - CALL_START_MS 10 500, from the first engine's start: the other engine gets
 *     6 s; with no other engine, the first one keeps trying. Then the call is
 *     over: one recorded sentence (src/refusal-message.ts), under 12 s.
 *   - mid-call, not bounded here: 100 ms + 2 s + 2 s of waits and 3 attempts of
 *     2 s: at most 10.1 s, and any cut under 4 s recovers as with the defaults.
 *
 * On expiry: one unrecoverable `error` on the session, as the connect guard
 * does (src/connect-guard.ts): the path a refused connection already takes.
 * Never fires once the engine answered or spoke. Never throws.
 */
import { APITimeoutError } from '@livekit/agents';

import { logConnectAttempts } from './connect-log.js';

/** OpenAI Realtime and Grok (the same plugin base). SDK defaults: 10 000 / 3 / 2 000. */
export const REALTIME_CONN_OPTIONS = Object.freeze({ timeoutMs: 2_000, maxRetry: 3, retryIntervalMs: 2_000 });
/** The first connection's own limit (see the numbers above). */
export const FIRST_CONNECT_MS = 8_000;

/**
 * One engine's connect options, for ONE model (one call, one session): the
 * plugin reads `timeoutMs` at each attempt, so the first read is the first
 * connection's. Never spread the result: a copy would freeze the first value.
 */
export function engineConnOptions(): { timeoutMs: number; maxRetry: number; retryIntervalMs: number } {
  let first = true;
  return {
    maxRetry: REALTIME_CONN_OPTIONS.maxRetry,
    retryIntervalMs: REALTIME_CONN_OPTIONS.retryIntervalMs,
    get timeoutMs() {
      if (!first) return REALTIME_CONN_OPTIONS.timeoutMs;
      first = false;
      return FIRST_CONNECT_MS;
    },
  };
}
/** The plugin's wait before the first retry (@livekit/agents/dist/types.js:22). */
export const FIRST_RETRY_MS = 100;

export const ENGINE_START_MS = 4_500;
export const CALL_START_MS = 10_500;

/** The longest silence of a mid-call reconnection before it is given up. */
export function reconnectWorstCaseMs(c: { timeoutMs: number; maxRetry: number; retryIntervalMs: number } = REALTIME_CONN_OPTIONS): number {
  if (c.maxRetry <= 0) return 0;
  return c.maxRetry * c.timeoutMs + FIRST_RETRY_MS + (c.maxRetry - 1) * c.retryIntervalMs;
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
          sess.on('openai_server_event_received', (ev) => {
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
