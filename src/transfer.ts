/**
 * Call transfer to the business owner (per-tenant transferNumber, web #152).
 *
 * A SIP REFER through LiveKit (SipClient.transferSipParticipant): the
 * caller's SIP leg is handed to the owner's number and leaves the room; the
 * agent's job then ends. PSTN calls only (no SIP leg to refer on WhatsApp or
 * web calls). Pure helpers are unit-tested in tests/transfer.test.ts.
 */
import { SipClient } from 'livekit-server-sdk';

import { scrubRoomFromText } from './console-scrub.js';
import { sipFromOf } from './origin.js';
import { TRANSFER_RINGING_TIMEOUT_S } from './transfer-flow.js';

export type TransferResult = { ok: true } | { ok: false; error: string };

/** Only real phone calls with a configured number can be transferred. */
export function transferEligible(args: {
  originKind: string;
  channel?: string | undefined;
  transferNumber?: string | null | undefined;
}): boolean {
  return (
    args.originKind === 'sip' &&
    (args.channel ?? 'pstn') === 'pstn' &&
    /^\+[1-9]\d{7,14}$/.test(args.transferNumber ?? '')
  );
}

/**
 * The transfer tool as registered on this call: phone calls only (inbound,
 * PSTN), with or without a number (without one the tool says so itself).
 * Any other call, a call-me included: no key, the model never sees it.
 */
export function transferToolFor<T>(
  origin: { kind: string; channel?: string | undefined },
  transfer_call: T,
): { transfer_call?: T } {
  return origin.kind === 'sip' && origin.channel === 'pstn' ? { transfer_call } : {};
}

/** SIP REFER target for an E.164 number. */
export function transferTarget(e164: string): string {
  return `tel:${e164}`;
}

/** The caller's SIP participant identity (the leg to transfer), or null. */
export function findSipCallerIdentity(
  participants: Iterable<{ identity: string; attributes: Record<string, string> }>,
): string | null {
  for (const p of participants) {
    if (sipFromOf(p)) return p.identity;
  }
  return null;
}

/**
 * A REFER failure as logged and posted (call_transfer): the provider's text
 * may echo the room name or the caller's SIP identity, both of which embed the
 * caller's number → the call id / "[sip participant]", then the phone-like net.
 */
export function transferErrorText(e: unknown, roomName: string, participantIdentity: string): string {
  const raw = String((e as Error)?.message ?? e);
  const noIdentity = participantIdentity ? raw.split(participantIdentity).join('[sip participant]') : raw;
  return scrubRoomFromText(noIdentity, roomName).slice(0, 200);
}

/** Performs the REFER. Never throws. */
export async function transferCall(args: {
  roomName: string;
  participantIdentity: string;
  transferNumber: string;
}): Promise<TransferResult> {
  const lkUrl = process.env['LIVEKIT_URL'];
  const lkKey = process.env['LIVEKIT_API_KEY'];
  const lkSecret = process.env['LIVEKIT_API_SECRET'];
  if (!lkUrl || !lkKey || !lkSecret) return { ok: false, error: 'livekit_env_missing' };
  const httpUrl = lkUrl.replace(/^wss?:\/\//, (m) => (m === 'wss://' ? 'https://' : 'http://'));
  try {
    await new SipClient(httpUrl, lkKey, lkSecret).transferSipParticipant(
      args.roomName,
      args.participantIdentity,
      transferTarget(args.transferNumber),
      { playDialtone: true, ringingTimeout: TRANSFER_RINGING_TIMEOUT_S },
    );
    return { ok: true };
  } catch (e) {
    return { ok: false, error: transferErrorText(e, args.roomName, args.participantIdentity) };
  }
}
