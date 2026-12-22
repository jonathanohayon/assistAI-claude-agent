/**
 * "Call me" (V7b) worker switch: CALL_ME_ORIGIN.
 *
 * Parsed like the web's switches: trimmed, lowercased, exactly "on" → on;
 * anything else (unset, "", "off", "true", "1", …) → off.
 *
 *   - off (default): a callme__ room is detected as today — origin "sip"
 *     (the callee leg's SIP attributes), config fetched by the line's number,
 *     the ordinary end-of-call recap.
 *   - on: origin "call_me" (src/origin.ts): config and tools by userId (the
 *     account's own voice, language and engine), no recap, no transfer, and
 *     no promise of either. The call ends as a marked test end
 *     (src/voice-test.ts inboundTestEndOf): its minutes count.
 *
 * Read when the origin is detected (once per call), never cached.
 */

import type { SessionOrigin } from './types.js';

export function callMeOriginOn(raw: string | undefined = process.env['CALL_ME_ORIGIN']): boolean {
  return (raw ?? '').trim().toLowerCase() === 'on';
}

/**
 * Nothing at all is posted at the end of the call: the dashboard's live test
 * of an outbound agent. A call-me is NOT here: it posts a marked test end (no
 * transcript, no recap), or its minutes would never be counted.
 */
export function callEndSkipped(origin: SessionOrigin): boolean {
  return origin.kind === 'outbound_test';
}

/**
 * The fetched config of a call-me: the account's own, minus what this call
 * never does. No recap is sent and no transfer is offered, so nothing
 * downstream may read that a message can be passed on or a person reached.
 * Any other origin: the same object, untouched.
 */
export function callMeConfig<
  T extends { transferNumber?: string; hasOwnerChannel?: boolean; canDeliverOwnerRecap?: boolean },
>(origin: SessionOrigin, cfg: T): T {
  if (origin.kind !== 'call_me') return cfg;
  const { hasOwnerChannel: _unused, ...rest } = cfg;
  return { ...rest, transferNumber: '', canDeliverOwnerRecap: false } as T;
}
