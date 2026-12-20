/**
 * Hook post-appel — POST le transcript final à `/api/calls/end` côté web.
 *
 * Le web service prend le relais :
 *   1. Génère un summary LLM (cf. lib/summarize.ts) avec le ton du plan
 *   2. Envoie un WhatsApp client (recap rendez-vous) si numéro disponible
 *   3. Envoie un WhatsApp owner (recap proprio) si owner_whatsapp set
 *   4. Persiste l'appel en DB pour audit + dashboard logs
 *
 * Best-effort : la fonction ne throw JAMAIS. Mais contrairement à la
 * télémétrie, un échec ici = PERTE DE DONNÉES (le transcript n'existe
 * nulle part ailleurs). Donc :
 *   - retry avec backoff (3 tentatives : immédiat, +1s, +4s)
 *   - en dernier recours, le payload COMPLET est dumpé en console.error
 *     pour recovery manuelle depuis les logs Railway.
 */

import { POST_CALL_TIMEOUT_MS } from './constants.js';
import type { CallChannel, TranscriptEntry } from './types.js';
import type { LatencyMetricsPayload, TurnMetricsPayload } from './turn-metrics.js';
import { currentCallId } from './session-context.js';
import type { UnconfirmedWrite } from './unconfirmed-writes.js';
import { buildVoiceTestEndPayload, type VoiceTestSession } from './voice-test.js';
import { webPost } from './web-api.js';
import { maskPhoneLike, maskPhoneTail } from './console-scrub.js';
import { remoteLog } from './remote-log.js';

/** Délais avant chaque tentative : immédiat, +1s, +4s. */
const RETRY_DELAYS_MS = [0, 1_000, 4_000];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * POST avec retry/backoff vers l'app web. Retente quand le fetch throw
 * (réseau, timeout) OU quand le web répond 5xx (erreur transitoire). Un
 * 4xx n'est PAS retenté (payload invalide — rejouer ne changera rien).
 *
 * @returns la Response finale (status < 500), ou null si les 3 tentatives
 *          ont échoué. Ne throw jamais.
 */
async function fetchWithRetry(
  label: string,
  path: string,
  payload: unknown,
): Promise<{ res: Response | null; attempts: number; lastFailure: 'thrown' | '5xx' }> {
  let lastFailure: 'thrown' | '5xx' = 'thrown';
  for (let attempt = 0; attempt < RETRY_DELAYS_MS.length; attempt++) {
    const delay = RETRY_DELAYS_MS[attempt] ?? 0;
    if (delay > 0) await sleep(delay);
    try {
      const res = await webPost(path, payload, {
        timeoutMs: POST_CALL_TIMEOUT_MS,
      });
      if (res.status < 500) return { res, attempts: attempt + 1, lastFailure };
      lastFailure = '5xx';
      await res.body?.cancel().catch(() => {});
      console.warn(
        `${label} ${path} → HTTP ${res.status} (tentative ${attempt + 1}/${RETRY_DELAYS_MS.length})`,
      );
    } catch (e) {
      lastFailure = 'thrown';
      console.warn(
        `${label} ${path} failed (tentative ${attempt + 1}/${RETRY_DELAYS_MS.length}): ${maskPhoneLike((e as Error).message)}`,
      );
    }
  }
  return { res: null, attempts: RETRY_DELAYS_MS.length, lastFailure };
}

/** Why a call-end was not delivered: the last attempt's failure. */
export type CallEndFailure = '5xx' | '4xx' | 'thrown';

/**
 * The `call_end_not_delivered` event: metadata EXACTLY
 * `{ lastFailure, attempts, unconfirmedWrites }` (unconfirmedWrites = the count).
 * No number, no name, no speech.
 */
export function callEndNotDeliveredEvent(p: { lastFailure: CallEndFailure; attempts: number; unconfirmedWrites: number }): {
  message: string;
  metadata: { lastFailure: CallEndFailure; attempts: number; unconfirmedWrites: number };
} {
  return {
    message: `call-end not delivered after ${p.attempts} attempts; ${p.unconfirmedWrites} unconfirmed writes in it`,
    metadata: { lastFailure: p.lastFailure, attempts: p.attempts, unconfirmedWrites: p.unconfirmedWrites },
  };
}

/**
 * Reports a lost call-end as a remote event. Fire-and-forget: never throws,
 * never waits (the web may be fully down too: the event is then lost, the
 * console dump stays).
 */
export function reportCallEndNotDelivered(
  p: { lastFailure: CallEndFailure; attempts: number; unconfirmedWrites: number },
  send: typeof remoteLog = remoteLog,
): void {
  try {
    const e = callEndNotDeliveredEvent(p);
    void Promise.resolve(send('agent', 'call_end_not_delivered', e.message, 'error', e.metadata)).catch(() => {});
  } catch {
    // Reporting must never break the call end.
  }
}

/**
 * POST le résultat d'un appel de campagne SORTANTE à
 * `/api/agent/campaign-result`. Le web prend le relais (analyse IA : résumé
 * + disposition + sentiment + extraction, transition du contact, retry,
 * auto-complétion). Best-effort : ne throw jamais.
 *
 * `outcome` est dérivé du transcript : non-vide → 'connected' (l'agent a
 * parlé avec quelqu'un), vide → 'no_answer'. Les autres issues (busy,
 * voicemail, failed) sont mieux détectées au niveau dialing si dispo ;
 * ici on couvre le cas nominal.
 */
export async function postCampaignResult(
  campaignId: string,
  contactId: string,
  transcript: TranscriptEntry[],
  durationSeconds: number,
): Promise<void> {
  const appUrl = process.env['APP_URL'];
  const secret = process.env['INTERNAL_SECRET'];
  if (!appUrl || !secret) {
    console.warn('[campaign] APP_URL or INTERNAL_SECRET missing — skipping result');
    return;
  }
  const outcome = transcript.length > 0 ? 'connected' : 'no_answer';
  const payload = {
    campaignId,
    contactId,
    outcome,
    transcript,
    durationSeconds,
  };
  const { res } = await fetchWithRetry(
    '[campaign]',
    '/api/agent/campaign-result',
    payload,
  );
  if (!res) {
    console.error(
      '[post-call] PERTE DE DONNÉES — payload pour recovery manuelle:',
      // Counts only for the transcript: no caller or agent speech in logs.
      JSON.stringify(recoveryDumpForLog(payload)),
    );
    return;
  }
  // Status + ids only: the response body can carry the tenant's id / e-mail.
  await res.body?.cancel().catch(() => {});
  console.log(`[campaign] /api/agent/campaign-result → ${res.status} campaign=${campaignId} contact=${contactId}`);
}

/** Optional call-end fields; each key is sent only when defined. */
export interface CallEndExtras {
  /** See src/client-agent-reach.ts. undefined → key omitted. */
  clientAgentReached?: boolean;
  /** Opaque token served on connector routes only, echoed unchanged. undefined → key omitted. */
  connectorRoute?: string;
  /** This call's NOT_KNOWN writes (src/unconfirmed-writes.ts). undefined / empty → key omitted. */
  unconfirmedWrites?: UnconfirmedWrite[];
  /** #671: a call GPT-Live served (src/gpt-live.ts). undefined → key omitted. */
  recapCallerOnly?: true;
  /** Per-turn response times, calls with a client agent only (src/turn-metrics.ts). */
  turnMetrics?: TurnMetricsPayload;
  /** Reply times on calls without a client agent, behind LATENCY_METRICS. */
  latencyMetrics?: LatencyMetricsPayload;
}

/** The /api/calls/end body. Pure, so the exact JSON can be pinned in tests. */
export function buildCallEndPayload(p: {
  callId: string | undefined;
  transcript: TranscriptEntry[];
  fromNumber: string;
  toNumber: string;
  userId?: string;
  channel?: CallChannel;
  durationSeconds?: number;
  engine?: { provider: string; model: string };
  extras?: CallEndExtras;
}) {
  return {
    callId: p.callId,
    fromNumber: p.fromNumber,
    toNumber: p.toNumber,
    transcript: p.transcript,
    // Omettre `userId` si undefined plutôt qu'envoyer null —
    // /api/calls/end fait son routing tenant en cascade.
    ...(p.userId ? { userId: p.userId } : {}),
    // Canal SIP : conditionne le mode d'envoi du recap client côté web.
    ...(p.channel ? { channel: p.channel } : {}),
    // Real wall-clock duration. calls.duration_seconds was 0 on every row
    // because this was never sent; billing graphs and Finance read it.
    ...(p.durationSeconds !== undefined
      ? { durationSeconds: Math.max(0, Math.round(p.durationSeconds)) }
      : {}),
    // Engine that took the call, stored per call by the web (Monitoring
    // shows the model; Finance prices per provider).
    ...(p.engine ? { realtimeProvider: p.engine.provider, realtimeModel: p.engine.model } : {}),
    // Connectors B3: only when defined, so a call with no clientAgent and no
    // connector sends exactly the payload it sent before.
    ...(p.extras?.clientAgentReached !== undefined ? { clientAgentReached: p.extras.clientAgentReached } : {}),
    ...(p.extras?.connectorRoute ? { connectorRoute: p.extras.connectorRoute } : {}),
    // The owner recap's "to check" lines: only when a write was NOT_KNOWN,
    // so every other call sends exactly the payload it sent before.
    ...(p.extras?.unconfirmedWrites && p.extras.unconfirmedWrites.length > 0
      ? { unconfirmedWrites: p.extras.unconfirmedWrites }
      : {}),
    // #671: GPT-Live only, so every other call sends exactly the payload it sent before.
    ...(p.extras?.recapCallerOnly ? { recapCallerOnly: true as const } : {}),
    // Only when served (src/turn-metrics.ts callMetricsFields): otherwise
    // the payload is exactly the previous one.
    ...(p.extras?.turnMetrics ? { turnMetrics: p.extras.turnMetrics } : {}),
    ...(p.extras?.latencyMetrics ? { latencyMetrics: p.extras.latencyMetrics } : {}),
  };
}

/** The /api/calls/end body every call starts from. */
export type CallEndPayloadBase = ReturnType<typeof buildCallEndPayload>;

/**
 * The payload as the recovery dump may print it: no caller or agent speech,
 * no caller number in full. The transcript becomes counts only (entries per
 * role); fromNumber keeps its last 4 digits ("…1234"); unconfirmedWrites keep
 * tool / outcome / date / time / eventId only; every other field is kept,
 * with the connector token masked (redactForLog).
 */
export function recoveryDumpForLog<
  T extends {
    transcript: TranscriptEntry[];
    connectorRoute?: string;
    fromNumber?: string;
    unconfirmedWrites?: UnconfirmedWrite[];
  },
>(
  payload: T,
): Omit<T, 'transcript'> & { transcript: { redacted: true; entries: number; user: number; assistant: number } } {
  const t = payload.transcript;
  return {
    ...redactForLog(payload),
    ...(payload.fromNumber !== undefined ? { fromNumber: maskPhoneTail(payload.fromNumber) as string } : {}),
    ...(payload.unconfirmedWrites
      ? {
          unconfirmedWrites: payload.unconfirmedWrites.map((w) => ({
            tool: w.tool,
            outcome: w.outcome,
            ...(w.date !== undefined ? { date: w.date } : {}),
            ...(w.time !== undefined ? { time: w.time } : {}),
            ...(w.eventId !== undefined ? { eventId: w.eventId } : {}),
          })),
        }
      : {}),
    transcript: {
      redacted: true,
      entries: t.length,
      user: t.filter((e) => e.role === 'user').length,
      assistant: t.filter((e) => e.role === 'assistant').length,
    },
  };
}

/** The payload as it may be logged: the opaque connector token is masked. */
export function redactForLog<T extends { connectorRoute?: string }>(payload: T): T {
  return payload.connectorRoute ? { ...payload, connectorRoute: '[redacted]' } : payload;
}

/**
 * POST le transcript + métadonnées à `/api/calls/end`.
 *
 * @param transcript Tableau des tours user/assistant capturés
 * @param fromNumber Numéro de l'appelant (SIP From), vide si web
 * @param toNumber   Numéro composé (SIP To), vide si web
 * @param userId     UserId du tenant — REQUIS pour les sessions web
 *                   (Phase 2) sinon `/api/calls/end` fallback sur
 *                   `resolveDefaultTenant` et leak cross-tenant (the call
 *                   lands on another account).
 * @param channel    Canal de l'appel SIP ('pstn' | 'whatsapp'). Pour les
 *                   appels WhatsApp, `/api/calls/end` envoie le recap client
 *                   en free-form dans le thread ouvert (fenêtre 24h) au lieu
 *                   d'un template froid. Omis pour les sessions web.
 */
export async function postCallEnd(
  transcript: TranscriptEntry[],
  fromNumber: string,
  toNumber: string,
  userId?: string,
  channel?: CallChannel,
  durationSeconds?: number,
  engine?: { provider: string; model: string },
  extras?: CallEndExtras,
): Promise<void> {
  const appUrl = process.env['APP_URL'];
  const secret = process.env['INTERNAL_SECRET'];
  if (!appUrl || !secret) {
    console.warn(
      '[recap] APP_URL or INTERNAL_SECRET missing — skipping recap',
    );
    return;
  }
  // An unconfirmed write must reach the owner's recap whatever the
  // transcript: only a call with NO such write is skipped when empty.
  if (transcript.length === 0 && !(extras?.unconfirmedWrites && extras.unconfirmedWrites.length > 0)) {
    console.log('[recap] empty transcript — skipping');
    return;
  }

  const payload = buildCallEndPayload({
    callId: currentCallId(),
    transcript,
    fromNumber,
    toNumber,
    ...(userId ? { userId } : {}),
    ...(channel ? { channel } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(engine ? { engine } : {}),
    ...(extras ? { extras } : {}),
  });
  const { res, attempts, lastFailure } = await fetchWithRetry('[recap]', '/api/calls/end', payload);
  // Lost call-end: after the retries (5xx / thrown), or refused at once (4xx,
  // not retried: replaying an invalid payload changes nothing).
  const lost: CallEndFailure | null = !res ? lastFailure : res.status >= 400 ? '4xx' : null;
  if (lost) {
    try {
      console.error(
        '[post-call] PERTE DE DONNÉES — payload pour recovery manuelle:',
        // Neither the connector token nor any speech nor the caller's full
        // number is logged, even in the recovery dump.
        JSON.stringify(recoveryDumpForLog(payload)),
      );
    } catch {
      // A console failure never stops the report below.
    }
    reportCallEndNotDelivered({
      lastFailure: lost,
      attempts,
      unconfirmedWrites: payload.unconfirmedWrites?.length ?? 0,
    });
    await res?.body?.cancel().catch(() => {});
    if (res) console.log(`[recap] /api/calls/end → ${res.status} call=${payload.callId ?? 'none'}`);
    return;
  }
  if (!res) return;
  // Status + callId only: the response body carries the tenant's id and
  // e-mail in clear, so it is never logged.
  await res.body?.cancel().catch(() => {});
  console.log(`[recap] /api/calls/end → ${res.status} call=${payload.callId ?? 'none'}`);
}

/**
 * The test microphone's end (src/voice-test.ts): ONE minimal POST to
 * `/api/calls/end` with `isTest: true`, an EMPTY transcript, the duration and
 * the engine (+ connectorId). No transcript ever leaves the worker for a test,
 * and the web skips the recap / summary. Sent even though the transcript is
 * empty (the minutes count). Best-effort: never throws, never logs the body.
 */
export async function postVoiceTestEnd(
  voiceTest: VoiceTestSession,
  durationSeconds: number,
  engine: { provider: string; model: string },
): Promise<void> {
  const appUrl = process.env['APP_URL'];
  const secret = process.env['INTERNAL_SECRET'];
  if (!appUrl || !secret) {
    console.warn('[voice_test] APP_URL or INTERNAL_SECRET missing — skipping test end');
    return;
  }
  try {
    const payload = buildVoiceTestEndPayload(
      buildCallEndPayload({
        callId: currentCallId(),
        transcript: [],
        fromNumber: '',
        toNumber: '',
        userId: voiceTest.userId,
        durationSeconds,
        engine,
      }),
      voiceTest,
    );
    const { res } = await fetchWithRetry('[voice_test]', '/api/calls/end', payload);
    if (!res) {
      console.error(`[voice_test] test end not delivered call=${payload.callId ?? 'none'} durationSeconds=${payload.durationSeconds ?? '?'}`);
      return;
    }
    await res.body?.cancel().catch(() => {});
    console.log(`[voice_test] /api/calls/end → ${res.status} call=${payload.callId ?? 'none'}`);
  } catch (e) {
    console.warn('[voice_test] test end failed:', (e as Error).message);
  }
}
