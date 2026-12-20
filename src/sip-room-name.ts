/**
 * The shape of an inbound SIP room name, and the one admin event sent when
 * its random suffix is missing.
 *
 * The call id is the plain sha256 of the room name (src/session-context.ts
 * callIdFromRoomName). For an inbound call, LiveKit's individual dispatch rule
 * names the room `<room_prefix>_<caller number>_<12-char random suffix>`
 * (livekit/protocol sip/sip.go, the DispatchRuleIndividual case:
 * https://github.com/livekit/protocol/blob/e656ca168db2e4daa6aca0c4b469245f14fe6183/sip/sip.go#L1031-L1042).
 * The suffix (about 70 bits) is what makes the unkeyed hash safe: without it,
 * the name is a prefix plus a phone number, and its hash can be brute-forced.
 * The suffix is switched off by the rule's `no_randomness` flag, which lives
 * in the LiveKit project, not in this code: hence this check.
 */

import type { SessionOrigin } from './types.js';

/**
 * LiveKit's id alphabet: the suffix is `guid.New("")`, i.e. `guid.Size` (12)
 * characters of `b57Chars = shortuuid.DefaultAlphabet`:
 *   https://github.com/livekit/protocol/blob/e656ca168db2e4daa6aca0c4b469245f14fe6183/utils/guid/id.go#L35
 *   https://github.com/livekit/protocol/blob/e656ca168db2e4daa6aca0c4b469245f14fe6183/utils/guid/id.go#L123-L126
 * and the alphabet itself (shortuuid v4.3.0, the version livekit/protocol's go.mod pins):
 *   https://github.com/lithammer/shortuuid/blob/v4.3.0/alphabet.go#L13
 * 57 characters: no 0, 1, I, O, l.
 */
export const LIVEKIT_ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export const LIVEKIT_ID_SIZE = 12;

/**
 * Room names WE create (never a LiveKit SIP dispatch name). The web mints them:
 *   callme__<userId>__<ts36>                       (lib/campaigns/dial.ts; its callee is a SIP participant → origin "sip")
 *   campaign__<campaignId>__<contactId>__<attempt> (lib/campaigns/dispatch.ts; also __test<ts>)
 *   livetest-<userId>-<ts36>, voicetest-<userId>-<ts36>, votry-<random> (lib/live-test/mint.ts)
 * The worker itself creates no room.
 */
export const OWN_ROOM_PREFIXES: readonly string[] = ['callme__', 'campaign__', 'livetest-', 'voicetest-', 'votry-'];

export type SipRoomNameShape = 'suffixed' | 'unsuffixed' | 'not_sip';

const SUFFIX = `[${LIVEKIT_ID_ALPHABET}]{${LIVEKIT_ID_SIZE}}`;
// `<number>_<suffix>` at the end. The number is digits (an optional "+"), or
// a non-numeric caller token (e.g. a withheld caller) only after a "_" (i.e.
// after a room prefix): a bare 12-digit number without "+" made only of 2-9
// would otherwise pass for the suffix itself.
const SUFFIXED_RE = new RegExp(`(?:(?:^|_)\\+?[0-9]+|_[A-Za-z]+)_${SUFFIX}$`);

/** The shape of a room name: our own names → "not_sip"; else with or without LiveKit's random suffix. */
export function sipRoomNameShape(roomName: string): SipRoomNameShape {
  if (OWN_ROOM_PREFIXES.some((p) => roomName.startsWith(p))) return 'not_sip';
  return SUFFIXED_RE.test(roomName) ? 'suffixed' : 'unsuffixed';
}

export const SIP_ROOM_UNSUFFIXED_EVENT = 'sip_room_unsuffixed';
export const SIP_ROOM_UNSUFFIXED_MESSAGE =
  'SIP room name without its random suffix: check the LiveKit dispatch rule (no_randomness)';

type RemoteLog = (
  source: string,
  event: string,
  message: string,
  level?: 'info' | 'warn' | 'error',
  metadata?: Record<string, unknown>,
) => Promise<void>;

/**
 * On an inbound SIP call only: one error event when the room name has no
 * random suffix. The event carries neither the room name nor any number:
 * its metadata is `{ origin: { kind: 'sip' } }` (set here, so the session's
 * origin with the dialled number is not injected). Fire-and-forget: never
 * throws, never awaited by the call. Returns whether the event was sent.
 */
export function reportUnsuffixedSipRoom(origin: SessionOrigin, roomName: string | undefined, log: RemoteLog): boolean {
  try {
    if (origin.kind !== 'sip' || !roomName) return false;
    if (sipRoomNameShape(roomName) !== 'unsuffixed') return false;
    void log('agent', SIP_ROOM_UNSUFFIXED_EVENT, SIP_ROOM_UNSUFFIXED_MESSAGE, 'error', {
      origin: { kind: origin.kind },
    }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}
