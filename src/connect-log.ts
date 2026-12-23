/**
 * One console line per attempt of an engine to connect at the start of a call,
 * so that the limits of src/start-deadline.ts can be chosen from real times:
 *
 *   [engine_connect] engine=xai attempt=1 ms=412 connected=yes
 *
 * No call, no account, no number. It only listens: nothing waits for it. `ms`
 * runs from the attempt's start to the engine's first event, or to its failure.
 * Not covered: Gemini (no "connected" event) and a reconnection mid-call.
 */
import { FIRST_RETRY_MS, REALTIME_CONN_OPTIONS } from './start-deadline.js';

type Emitter = { on(event: string, listener: (...args: unknown[]) => void): unknown };

export function logConnectAttempts(session: Emitter, engine: string, log: (line: string) => void = (l) => console.log(l)): void {
  let attempt = 1;
  let startedAt = Date.now();
  let done = false;
  const line = (connected: boolean) => {
    try {
      log(`[engine_connect] engine=${engine} attempt=${attempt} ms=${Math.max(0, Date.now() - startedAt)} connected=${connected ? 'yes' : 'no'}`);
    } catch {
      // a log never breaks a call
    }
  };
  session.on('openai_server_event_received', (ev) => {
    if (done || (ev as { type?: string } | undefined)?.type === 'error') return;
    done = true;
    line(true);
  });
  session.on('error', (ev) => {
    if (done) return;
    line(false);
    if ((ev as { recoverable?: boolean } | undefined)?.recoverable !== true) {
      done = true;
      return;
    }
    // The plugin waits before the next attempt.
    startedAt = Date.now() + (attempt === 1 ? FIRST_RETRY_MS : REALTIME_CONN_OPTIONS.retryIntervalMs);
    attempt++;
  });
}
