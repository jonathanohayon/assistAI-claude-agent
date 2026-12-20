/**
 * What the agent may say about a message the caller wants to leave, from the
 * web's `hasOwnerChannel` (inbound payload): true when the business owner
 * receives the end-of-call recap (WhatsApp or email).
 *
 *   - true  → nothing is added: the tenant's instructions (which may offer to
 *             take a message) apply as before.
 *   - false, or ABSENT (a web that does not serve the key yet, the neutral
 *     fallback config) → one block appended to the per-call context: the
 *     agent says the plain truth (the request is noted in the call log for
 *     the team), never a promised transmission, call back or delay.
 *
 * Receptionist calls only (sip / web / unknown origin): outbound calls
 * (campaign, outbound_test) get nothing.
 */

export const NO_OWNER_CHANNEL_BLOCK = `──────────────────────────────────────────
**MESSAGES POUR LE RESPONSABLE — AUCUN CANAL**
Le responsable ne reçoit pas de récapitulatif des appels. Cette règle prime sur toute autre instruction qui propose de prendre ou de transmettre un message :
- Ne propose PAS de prendre un message pour le responsable.
- Ne promets JAMAIS qu'un message sera transmis, qu'on rappellera la personne, ni aucun délai.
- Si la personne veut laisser un message ou parler à quelqu'un, dis simplement la vérité : tu notes sa demande dans le journal d'appels pour l'équipe. Par exemple : fr « Je note votre demande pour l'équipe. », he « אני רושמת את הבקשה שלכם עבור הצוות. », en « I'm noting your request for the team. »
──────────────────────────────────────────`;

export type OwnerChannelOrigin = 'sip' | 'web' | 'campaign' | 'outbound_test' | 'call_me' | 'unknown';

/** `hasOwnerChannel` as served: only a literal true counts (absent / anything else → false). */
export function ownerChannelOf(raw: unknown): boolean {
  return raw === true;
}

/**
 * The block for this call's per-call context, '' when nothing is added.
 * Decided by the ONE predicate (canPromiseOwnerRecap): the web's
 * canDeliverOwnerRecap when served, else hasOwnerChannel.
 */
export function ownerChannelBlock(input: {
  originKind: OwnerChannelOrigin;
  hasOwnerChannel: unknown;
  canDeliverOwnerRecap?: unknown;
}): string {
  if (input.originKind === 'campaign' || input.originKind === 'outbound_test') return '';
  return canPromiseOwnerRecap(input.canDeliverOwnerRecap, input.hasOwnerChannel) ? '' : NO_OWNER_CHANNEL_BLOCK;
}

/** How `hasOwnerChannel` was served: a literal true / false, the key absent, or anything else. */
export function ownerChannelServed(raw: unknown): 'true' | 'false' | 'absent' | 'invalid' {
  if (raw === true) return 'true';
  if (raw === false) return 'false';
  if (raw === undefined) return 'absent';
  return 'invalid';
}

/**
 * One log line per call, no personal data: what the web served (hasOwnerChannel,
 * canDeliverOwnerRecap), the decided promise (canPromiseOwnerRecap), the call's
 * origin and whether the "no channel" block was added. Lets the team tell,
 * from the logs alone, why the agent did or did not offer to take a message.
 */
export function ownerChannelLogLine(input: {
  originKind: OwnerChannelOrigin;
  hasOwnerChannel: unknown;
  canDeliverOwnerRecap?: unknown;
  block: string;
}): string {
  const promise = canPromiseOwnerRecap(input.canDeliverOwnerRecap, input.hasOwnerChannel);
  return `[owner-channel] has=${ownerChannelServed(input.hasOwnerChannel)} deliver=${ownerChannelServed(input.canDeliverOwnerRecap)} promise=${promise} origin=${input.originKind} block=${input.block ? 'added' : 'none'}`;
}

/**
 * THE one predicate for any promise to pass a message on (NOT_KNOWN next
 * step, ask_client_agent's no-answer text, the per-call block, transfer).
 * Whether a NOT_KNOWN write may say NEXT-WITH-CHANNEL ("I'll pass your request
 * on"): the web's `canDeliverOwnerRecap` (computed by the same function the
 * recap sender calls) decides when served as a boolean; when it is ABSENT
 * (roll-out: an older web) it falls back to today's hasOwnerChannel reading
 * (only a literal true). Never true by default.
 */
export function canPromiseOwnerRecap(canDeliverOwnerRecap: unknown, hasOwnerChannel: unknown): boolean {
  if (typeof canDeliverOwnerRecap === 'boolean') return canDeliverOwnerRecap;
  return ownerChannelOf(hasOwnerChannel);
}
