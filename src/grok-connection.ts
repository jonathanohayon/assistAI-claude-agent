/**
 * Grok Voice (xAI): the reasoning effort rides on the CONNECTION URL, so it
 * survives the plugin's reconnects. Pure, unit-tested in
 * tests/grok-reasoning-reconnect.test.ts.
 *
 * Why: the session hook sends `session.update {reasoning:{effort:"none"}}` once,
 * on the first socket. @livekit/agents-plugin-xai recycles the socket every
 * 20 min (maxSessionDuration, the OpenAI base's reconnect in
 * @livekit/agents/dist/llm/openai_realtime/realtime_model.js:926-1002), and the
 * replayed session.update never carries `reasoning` (the builder only adds it
 * for `gpt-realtime-2*` models, :393), while the hook does not run again. A
 * "none" call therefore went back to xAI's default "high" after 20 minutes.
 *
 * xAI documents `reasoning.effort` as a query parameter of the realtime
 * WebSocket (enum high | none, default high). The plugin builds the URL from
 * `baseURL` on EVERY connect (createWsConn → processBaseURL, :870 and :257-303),
 * keeping the existing query parameters and only adding `model`. So the
 * parameter is sent on the first socket and on every reconnect.
 */

import { engineConnOptions } from './start-deadline.js';

/** The xAI plugin's own default (`XAI_BASE_URL` in agents-plugin-xai realtime_model.js:8). */
export const XAI_REALTIME_BASE_URL = 'wss://api.x.ai/v1';

/**
 * The `baseURL` option of a Grok session: undefined (the plugin default, no
 * change) when the profile sets no effort; else the base URL with
 * `reasoning.effort=<effort>`.
 */
export function grokBaseURL(reasoningEffort: string | undefined, base: string = XAI_REALTIME_BASE_URL): string | undefined {
  if (!reasoningEffort) return undefined;
  const url = new URL(base);
  url.searchParams.set('reasoning.effort', reasoningEffort);
  return url.toString();
}

type GrokBase = ReturnType<typeof import('./realtime-provider.js').grokOptions>;

/**
 * The xai.realtime.RealtimeModel options of a Grok call: tamara-voice's
 * options, the reasoning effort on the connection URL, the connect limits,
 * the profile's turn detection, the session voice. Moved from agent.ts.
 * `base` is for tests only (a loopback server); production uses xAI's URL.
 */
export function grokModelOptions(
  opts: GrokBase,
  mapped: { turnDetection?: Record<string, unknown>; reasoningEffort?: string },
  voice: string,
  base: string = XAI_REALTIME_BASE_URL,
) {
  const baseURL = grokBaseURL(mapped.reasoningEffort, base);
  return {
    ...opts,
    // reasoning.effort on the connection URL: survives the 20-min reconnect.
    ...(baseURL ? { baseURL } : {}),
    ...(mapped.turnDetection ? { turnDetection: mapped.turnDetection as never } : {}),
    voice,
    // Shorter attempts than the SDK's 10 s, the first one longer (src/start-deadline.ts).
    connOptions: engineConnOptions(),
  };
}
