/**
 * Détection de l'origine d'une session — SIP (Twilio) ou Web (LiveTest).
 *
 * LiveKit Cloud route les 2 vers le même worker. On distingue à partir
 * des `attributes` (SIP) ou `metadata` (Web) du participant remote :
 *
 *   - SIP Twilio  : participant.attributes["sip.trunkPhoneNumber"] = numéro composé
 *   - Web LiveTest: participant.metadata = JSON {"source":"web","userId":"<uuid>"}
 *
 * Cf. /api/livekit/web-token côté repo web qui injecte la metadata.
 */

import { callMeOriginOn } from './call-me.js';
import type { JobContext } from '@livekit/agents';

import { ORIGIN_DETECTION_TIMEOUT_MS } from './constants.js';
import { isVoiceTestMaxSeconds, isVoiceTestScope, type VoiceTestScope } from './voice-test.js';
import type { CallChannel, ProcessUserData, SessionOrigin } from './types.js';

/**
 * Numéro de l'appelant (From) depuis un participant SIP Twilio.
 *
 * LiveKit Cloud expose 2 attributes posés par le SIP gateway :
 *   - `sip.phoneNumber`      = numéro de l'appelant (From)
 *   - `sip.trunkPhoneNumber` = numéro composé (To, ligne du tenant)
 *
 * L'identity du participant est aussi `sip_<from>` comme fallback si les
 * attributes n'arrivent pas (rare).
 */
export function sipFromOf(p: {
  attributes: Record<string, string>;
  identity: string;
}): string {
  const attr = p.attributes['sip.phoneNumber'];
  if (attr) return attr;
  return p.identity.startsWith('sip_') ? p.identity.slice(4) : '';
}

/**
 * Numéro composé (To) depuis un participant SIP Twilio.
 * Sert à résoudre le tenant via `/api/agent/config?phone=...`.
 *
 * Les appels WhatsApp empruntent le MÊME chemin SIP que les appels PSTN,
 * mais le numéro composé est préfixé `whatsapp:` (ex: `whatsapp:+97220000000`).
 * On détecte ce préfixe pour poser le `channel` et on retourne :
 *   - `raw`          : la valeur brute de l'attribute (préfixe inclus)
 *   - `channel`      : `'whatsapp'` si préfixé, sinon `'pstn'`
 *   - `calledNumber` : le numéro NU (préfixe `whatsapp:` retiré) — c'est lui
 *                      qu'on envoie à `/api/agent/config?phone=...`.
 *
 * Si l'attribute est absent → `{ raw:'', channel:'pstn', calledNumber:'' }`.
 */
export function sipToOf(p: { attributes: Record<string, string> }): {
  raw: string;
  channel: CallChannel;
  calledNumber: string;
} {
  const raw = p.attributes['sip.trunkPhoneNumber'] ?? '';
  const WA_PREFIX = 'whatsapp:';
  if (raw.startsWith(WA_PREFIX)) {
    return { raw, channel: 'whatsapp', calledNumber: raw.slice(WA_PREFIX.length) };
  }
  return { raw, channel: 'pstn', calledNumber: raw };
}

/**
 * Lit `participant.metadata` (JSON) pour détecter un participant web
 * (Phase 2 LiveTest routing).
 *
 * Format émis par `/api/livekit/web-token` :
 *   `{ "source": "web", "userId": "<uuid>" }`
 *
 * Retourne userId si trouvé, sinon null. Silent sur metadata invalide
 * (parse error) pour ne pas crasher l'agent.
 */
export function webUserIdOf(p: { metadata?: string }): string | null {
  if (!p.metadata) return null;
  try {
    const parsed = JSON.parse(p.metadata) as {
      source?: string;
      userId?: string;
    };
    if (parsed.source === 'web' && typeof parsed.userId === 'string') {
      return parsed.userId;
    }
  } catch {
    // metadata absente ou pas JSON → pas un participant web
  }
  return null;
}

/**
 * Détecte un participant « test live d'agent sortant » depuis sa metadata
 * `{ source:'outbound_test', agentId, userId }` (émise par
 * `/api/livekit/web-token` quand le dashboard teste un agent précis).
 */
export function outboundTestOf(
  p: { metadata?: string },
): { agentId: string; userId: string } | null {
  if (!p.metadata) return null;
  try {
    const parsed = JSON.parse(p.metadata) as {
      source?: string;
      agentId?: string;
      userId?: string;
    };
    if (
      parsed.source === 'outbound_test' &&
      typeof parsed.agentId === 'string' &&
      typeof parsed.userId === 'string'
    ) {
      return { agentId: parsed.agentId, userId: parsed.userId };
    }
  } catch {
    // pas un participant test-agent
  }
  return null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The voice module's test microphone (src/voice-test.ts), from the participant
 * metadata the web sets INSIDE OUR LiveKit access token (the anchor is our
 * LiveKit token, verified by the LiveKit server at join; the worker verifies
 * nothing itself and the metadata carries no HMAC):
 *   `{ "source": "voice_test", "userId": "<uuid>", "connectorId"?: "<uuid>", "profile"?: {…}, "maxSeconds"?: <int>, "scope"?: "reception" }`
 * Anything else (no metadata, not JSON, another source, a missing or
 * non-uuid userId, a connectorId present but not a uuid) → null, and the
 * detection continues exactly as before. Never throws.
 * `profile` is opaque to the worker: kept verbatim only when it is a plain
 * JSON object (anything else is dropped, the session stays a test); the
 * worker forwards it to the web's session-config and never interprets it.
 * `maxSeconds` (the session's cap, decided by the web at mint: the vox voice
 * try) is kept ONLY as an integer in [VOICE_TEST_MIN_SECONDS,
 * VOICE_TEST_MAX_SECONDS]; absent or anything else is dropped, so the session
 * keeps the 2-minute cap (never longer). It is read from this signed token
 * metadata only, which the participant cannot update (canUpdateOwnMetadata
 * false in the web's grant).
 * `scope` is a CLOSED enum: kept only when it is exactly "reception"
 * (isVoiceTestScope); anything else is dropped and the session is today's test.
 */
export function voiceTestOf(
  p: { metadata?: string },
): {
  userId: string;
  connectorId?: string;
  profile?: Record<string, unknown>;
  maxSeconds?: number;
  scope?: VoiceTestScope;
} | null {
  if (!p.metadata) return null;
  try {
    const parsed = JSON.parse(p.metadata) as {
      source?: unknown;
      userId?: unknown;
      connectorId?: unknown;
      profile?: unknown;
      maxSeconds?: unknown;
      scope?: unknown;
    } | null;
    if (!parsed || typeof parsed !== 'object' || parsed.source !== 'voice_test') return null;
    if (typeof parsed.userId !== 'string' || !UUID_RE.test(parsed.userId)) return null;
    if (
      parsed.connectorId !== undefined &&
      (typeof parsed.connectorId !== 'string' || !UUID_RE.test(parsed.connectorId))
    ) {
      return null;
    }
    return {
      userId: parsed.userId,
      ...(parsed.connectorId !== undefined ? { connectorId: parsed.connectorId } : {}),
      ...(isPlainObject(parsed.profile) ? { profile: parsed.profile } : {}),
      ...(isVoiceTestMaxSeconds(parsed.maxSeconds) ? { maxSeconds: parsed.maxSeconds } : {}),
      ...(isVoiceTestScope(parsed.scope) ? { scope: parsed.scope } : {}),
    };
  } catch {
    // not JSON → not a test session
  }
  return null;
}

/** A plain JSON object (not null, not an array, Object prototype). */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    Object.getPrototypeOf(v) === Object.prototype
  );
}

/**
 * Détecte l'origine de la session en pollant les remoteParticipants
 * jusqu'à ce que les attributes / metadata arrivent. Le SDK LiveKit
 * publie ces données un beat après `connect()` retourne, donc on
 * polling sur 100ms d'intervalle.
 *
 * Time-bounded à `ORIGIN_DETECTION_TIMEOUT_MS` pour ne jamais bloquer
 * un appel — au-delà on retourne `unknown` et le worker fallback sur
 * default tenant.
 */
// Parse un blob JSON de metadata et renvoie une origine campagne si
// `source=campaign` + ids présents. Utilisé pour DEUX sources :
//   1. ctx.job.metadata  (dispatch agent explicite via createDispatch)
//   2. participant.metadata du callee SIP (posé par dial.ts côté web)
// La 2ᵉ est cruciale : si l'agent est amené par une règle SIP auto (sans
// metadata de job), il verrait sinon l'appel comme un ENTRANT et chargerait
// la persona réceptionniste ("que puis-je faire pour vous").
function parseCampaignMeta(raw?: string | null): SessionOrigin | null {
  if (!raw) return null;
  try {
    const meta = JSON.parse(raw) as {
      source?: string;
      campaignId?: string;
      contactId?: string;
      userId?: string;
    };
    if (
      meta.source === 'campaign' &&
      meta.campaignId &&
      meta.contactId &&
      meta.userId
    ) {
      return {
        kind: 'campaign',
        campaignId: meta.campaignId,
        contactId: meta.contactId,
        userId: meta.userId,
      };
    }
  } catch {
    /* metadata non-JSON ou absente → pas une campagne */
  }
  return null;
}

// Appel sortant de campagne via la metadata du dispatch agent (ctx.job).
// Disponible immédiatement → court-circuite la détection.
function campaignOriginOf(ctx: JobContext<ProcessUserData>): SessionOrigin | null {
  return parseCampaignMeta(ctx.job?.metadata ?? null);
}

// Le nom de room encode la campagne (posé par dispatch.ts côté web) :
//   campaign__<campaignId>__<contactId>__<attempts>
// Signal le PLUS fiable : dispo dès l'entrée, sans dépendre de la metadata
// SIP/job (qui peut manquer si l'agent est amené par une règle de dispatch).
// userId vide ici (config-fetcher + post-call routent par campaignId/contactId).
function campaignFromRoomName(name: string | undefined): SessionOrigin | null {
  if (!name || !name.startsWith('campaign__')) return null;
  const parts = name.split('__'); // ['campaign', campaignId, contactId, attempts]
  const campaignId = parts[1];
  const contactId = parts[2];
  if (campaignId && contactId) {
    return { kind: 'campaign', campaignId, contactId, userId: '' };
  }
  return null;
}

// "Call me" (V7b) from job / participant metadata.
export function parseCallMeMeta(raw?: string | null): SessionOrigin | null {
  if (!raw) return null;
  try {
    const meta = JSON.parse(raw) as { source?: string; userId?: string };
    if (meta.source === 'call_me' && typeof meta.userId === 'string' && meta.userId) {
      return { kind: 'call_me', userId: meta.userId };
    }
  } catch {
    /* not JSON → not a call-me */
  }
  return null;
}

// Room name set by the web (lib/campaigns/dial.ts callMeRoomName):
//   callme__<userId>__<ts>
export function callMeFromRoomName(name: string | undefined): SessionOrigin | null {
  if (!name || !name.startsWith('callme__')) return null;
  const userId = name.split('__')[1];
  return userId ? { kind: 'call_me', userId } : null;
}

export async function detectOrigin(
  ctx: JobContext<ProcessUserData>,
  timeoutMs: number = ORIGIN_DETECTION_TIMEOUT_MS,
): Promise<SessionOrigin> {
  // Campagne sortante : (1) metadata du job si présente, sinon (2) nom de room
  // — le plus robuste, dispo immédiatement.
  const campaign = campaignOriginOf(ctx) ?? campaignFromRoomName(ctx.room?.name);
  if (campaign) return campaign;
  // "Call me", behind CALL_ME_ORIGIN (src/call-me.ts; off → the callee leg
  // is detected as an inbound SIP call, as before): checked before the
  // participant loop — the owner's leg is a SIP participant and would
  // otherwise be taken for an INBOUND call.
  const callMeOn = callMeOriginOn();
  const callMe = callMeOn ? (parseCallMeMeta(ctx.job?.metadata ?? null) ?? callMeFromRoomName(ctx.room?.name)) : null;
  if (callMe) return callMe;

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    for (const [, p] of ctx.room.remoteParticipants) {
      // 0. Campagne sortante : metadata posée sur le callee SIP par dial.ts.
      //    PRIORITAIRE sur le check SIP — sinon un appel sortant serait pris
      //    pour un entrant (persona réceptionniste).
      const camp = parseCampaignMeta(p.metadata);
      if (camp) return camp;
      const me = callMeOn ? parseCallMeMeta(p.metadata) : null;
      if (me) return me;
      // 1. SIP attributes (Twilio) — PSTN ou WhatsApp (préfixe `whatsapp:`)
      const sip = sipToOf(p);
      if (sip.raw)
        return { kind: 'sip', calledNumber: sip.calledNumber, channel: sip.channel };
      // 2. Test live d'un agent sortant (dashboard) — AVANT le check web
      //    générique car la metadata est aussi posée côté participant web.
      const otest = outboundTestOf(p);
      if (otest) return { kind: 'outbound_test', ...otest };
      // 2b. Test microphone of the voice module: metadata only (never the
      //     room name); malformed → falls through to the web check below.
      const vtest = voiceTestOf(p);
      if (vtest) return { kind: 'voice_test', ...vtest };
      // 3. Web metadata (Phase 2 LiveTest entrant)
      const userId = webUserIdOf(p);
      if (userId) return { kind: 'web', userId };
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { kind: 'unknown' };
}
