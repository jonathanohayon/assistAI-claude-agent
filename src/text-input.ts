/**
 * Room input options passed to `session.start()` (agent.ts).
 *
 * Typed user turns are OFF for every origin. The LiveKit agents SDK
 * (@livekit/agents 1.11, voice/room_io/room_io.js) defaults
 * `inputOptions.textEnabled` to `true`, which registers a text stream handler
 * on the `lk.chat` topic: any room participant able to publish data could then
 * TYPE user turns straight to the LLM. Our callers speak; nobody needs to type.
 *
 * This is a constant on purpose, not a per-origin choice: no origin (present or
 * future) can be forgotten.
 *
 * INPUT only. The output side (`outputOptions.transcriptionEnabled`,
 * `outputOptions.audioEnabled`, ...) is not passed by the worker and keeps the
 * SDK defaults, so the transcript published to the page and every
 * `session.say` / greeting are unchanged.
 */
export const TEXT_INPUT_ENABLED = false as const;

/**
 * The `inputOptions` object for `session.start()`: the given noise
 * cancellation, untouched, plus `textEnabled: false`.
 */
export function roomInputOptions<N>(noiseCancellation: N): {
  textEnabled: typeof TEXT_INPUT_ENABLED;
  noiseCancellation: N;
} {
  return { textEnabled: TEXT_INPUT_ENABLED, noiseCancellation };
}
