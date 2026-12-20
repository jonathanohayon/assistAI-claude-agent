/**
 * Connect guard: a realtime connection that the provider keeps closing before
 * the agent has spoken becomes ONE unrecoverable error, so the existing
 * failover (src/provider-fallback.ts) answers the call instead of silence.
 * Unit-tested in tests/connect-guard.test.ts.
 *
 * Why: the OpenAI Realtime base session (used by OpenAI and, through
 * @livekit/agents-plugin-xai, by Grok) treats a server close without an error
 * as a normal end: `wsConn.onclose` resolves with no error
 * (@livekit/agents/dist/llm/openai_realtime/realtime_model.js:1104-1106), and
 * its main loop reconnects AT ONCE and resets its retry count on every open
 * (:1009-1015). A provider that accepts the socket and closes it straight away
 * gives a hot reconnect loop with no error event: no failover, a silent call.
 *
 * Signal: the plugin emits `session_reconnected` after each new socket is set
 * up (:1002). Rule:
 * - before any agent audio, CONNECT_GUARD_MAX_CLOSES reconnects inside
 *   CONNECT_GUARD_WINDOW_MS → one `error` event {type:'realtime_model_error',
 *   recoverable:false} on the session. AgentActivity forwards it as the
 *   AgentSession Error (agent_activity.js:645, :1439-1444), the path a refused
 *   connect already takes (Case A).
 * - reset on a HEALTHY connection: a socket that stayed open at least
 *   CONNECT_GUARD_HEALTHY_MS (measured as the gap since the previous
 *   reconnect). Time-based on purpose: a server event such as
 *   `session.updated` can arrive on a socket the server then closes at once.
 * - once agent audio has started: never fires (a mid-call blip recovers as today).
 * - fires at most once per session. Never throws.
 *
 * Not needed on Gemini or GPT-Live: their loops cap retries that never reach
 * a working session (Gemini resets its count only on server content,
 * agents-plugin-google realtime_api.js:896,1105-1106; GPT-Live only on
 * session.started, gpt_live_model.js:308,321), then emit an unrecoverable error.
 */
import { APIConnectionError } from '@livekit/agents';

export const CONNECT_GUARD_MAX_CLOSES = 3;
export const CONNECT_GUARD_WINDOW_MS = 5_000;
export const CONNECT_GUARD_HEALTHY_MS = 2_000;

type EmitterSession = {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  emit(event: string, ...args: unknown[]): unknown;
};

export interface ConnectGuardOptions {
  /** The engine name for the log line (openai / xai). */
  engine: string;
  /** True once any agent audio played on this call. */
  hasAgentAudio: () => boolean;
  log?: (line: string) => void;
  now?: () => number;
}

export function installConnectGuard(session: unknown, opts: ConnectGuardOptions): void {
  try {
    const sess = session as EmitterSession;
    const now = opts.now ?? Date.now;
    const log = opts.log ?? ((l: string) => console.warn(l));
    let last = now(); // the first socket opens with the session
    let recent: number[] = [];
    let fired = false;
    sess.on('session_reconnected', () => {
      try {
        if (fired || opts.hasAgentAudio()) return;
        const t = now();
        // The socket that just closed lived from `last` to now: long enough → healthy.
        if (t - last >= CONNECT_GUARD_HEALTHY_MS) recent = [];
        last = t;
        recent = recent.filter((x) => t - x < CONNECT_GUARD_WINDOW_MS);
        recent.push(t);
        if (recent.length < CONNECT_GUARD_MAX_CLOSES) return;
        fired = true;
        log(
          `[realtime] connect_guard engine=${opts.engine} closes=${recent.length} window_ms=${CONNECT_GUARD_WINDOW_MS}: ` +
            'the connection keeps closing before the agent spoke, reported as unrecoverable',
        );
        sess.emit('error', {
          type: 'realtime_model_error',
          timestamp: t,
          label: opts.engine,
          error: new APIConnectionError({
            message: 'realtime connection closed repeatedly before the agent spoke',
            options: { retryable: false },
          }),
          recoverable: false,
        });
      } catch {
        // never break the session
      }
    });
  } catch {
    // fail-open: today's behaviour
  }
}
