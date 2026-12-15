/**
 * Helper de logging distant — POST sur `/api/events` côté web.
 *
 * Les events apparaissent ensuite dans `/dashboard/logs` (UI tenant
 * pour ses propres events) et `/admin` (admin voit tout).
 *
 * Best-effort : ne throw jamais. Si le fetch échoue, on log juste
 * localement sur stdout (visible dans Railway logs du worker).
 *
 * Context-aware : utilise un AsyncLocalStorage pour propager `origin`
 * (resolved par detectOrigin au début de entry()) à TOUS les remoteLog
 * appelés dans le scope d'une session — sans avoir à passer origin
 * explicitement à chaque appel. Permet à lib/logger.ts côté web de
 * résoudre user_id même sur les events qui ne portent pas naturellement
 * de toNumber (config_loaded, auto_hangup, realtime_server_error, etc.)
 */


import { REMOTE_LOG_TIMEOUT_MS } from './constants.js';
import { consoleMirrorArgs, postedMetadata, scrubRoomNamesInText } from './console-scrub.js';
import { currentSession } from './session-context.js';
import { webPost } from './web-api.js';

type LogLevel = 'info' | 'warn' | 'error';

// Session context moved to src/session-context.ts (shared with web-api.ts);
// re-exported here so existing imports keep working.
export { enterSession, runWithSession } from './session-context.js';

/**
 * Push un event structuré au log central.
 *
 * @param source    Module qui log (ex. "agent", "tenant", "summary")
 * @param event     Nom court de l'event (ex. "call_started", "config_loaded")
 * @param message   Message lisible humain
 * @param level     Niveau (info par défaut)
 * @param metadata  Données structurées additionnelles (sérialisées en JSON)
 */
export async function remoteLog(
  source: string,
  event: string,
  message: string,
  level: LogLevel = 'info',
  metadata: Record<string, unknown> = {},
): Promise<void> {
  // Auto-inject origin depuis le SessionContext si l'event n'en porte pas
  // déjà un. Permet à lib/logger.ts côté web de résoudre user_id pour les
  // events worker comme config_loaded, auto_hangup, etc. qui n'ont
  // historiquement aucun champ permettant la résolution.
  const ctx = currentSession();
  const finalMetadata: Record<string, unknown> = { ...metadata };
  if (ctx?.origin && finalMetadata['origin'] === undefined) finalMetadata['origin'] = ctx.origin;
  // Call id → the web ties this event (e.g. call_transfer) to its call.
  if (ctx?.callId && finalMetadata['callId'] === undefined) finalMetadata['callId'] = ctx.callId;
  // Job id → the same `job_id` the SDK's own lines carry (src/session-context.ts).
  if (ctx?.jobId && finalMetadata['job_id'] === undefined) finalMetadata['job_id'] = ctx.jobId;

  // Always mirrored locally so the logs exist even when the web is down. The
  // console copy is SCRUBBED (no caller number, room name or caller name:
  // src/console-scrub.ts); the POSTED event below stays unchanged.
  try {
    console.log(...consoleMirrorArgs(source, event, message, finalMetadata));
  } catch {
    // A console failure never stops the event.
  }

  // Guard local : sans APP_URL/INTERNAL_SECRET on skip silencieusement
  // (le mirror stdout au-dessus suffit) au lieu de laisser webPost throw.
  if (!process.env['APP_URL'] || !process.env['INTERNAL_SECRET']) return;

  try {
    await webPost(
      '/api/events',
      // No raw room name posted either (src/console-scrub.ts postedMetadata).
      { source, event, message: scrubRoomNamesInText(message), level, metadata: postedMetadata(finalMetadata) },
      { timeoutMs: REMOTE_LOG_TIMEOUT_MS },
    );
  } catch {
    // Logging distant est best-effort. Failures ne doivent jamais
    // crasher la session. Le mirror stdout au-dessus garantit qu'on
    // garde une trace locale dans tous les cas.
  }
}
