/**
 * "Call me" (V7b) worker switch: CALL_ME_ORIGIN.
 *
 * Parsed like the web's switches: trimmed, lowercased, exactly "on" → on;
 * anything else (unset, "", "off", "true", "1", …) → off.
 *
 *   - off (default): a callme__ room is detected as today — origin "sip"
 *     (the callee leg's SIP attributes), config fetched by the line's number,
 *     the ordinary end-of-call recap.
 *   - on: origin "call_me" (src/origin.ts): config and tools by userId, no
 *     recap, no transfer.
 *
 * Read when the origin is detected (once per call), never cached.
 */

import type { SessionOrigin } from './types.js';

export function callMeOriginOn(raw: string | undefined = process.env['CALL_ME_ORIGIN']): boolean {
  return (raw ?? '').trim().toLowerCase() === 'on';
}

/** No end-of-call recap: the dashboard's live agent test, and a call-me (the owner testing their own line). */
export function recapSkipped(origin: SessionOrigin): boolean {
  return origin.kind === 'outbound_test' || origin.kind === 'call_me';
}
