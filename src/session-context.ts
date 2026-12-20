/**
 * Per-call session context, propagated through the async chain of a call
 * (AsyncLocalStorage). Lives in its own module so both remote-log.ts and
 * web-api.ts can read it without an import cycle.
 *
 * - `origin`: who/what the call is (resolves user_id on the web for events).
 * - `callId`: a hash of the LiveKit room name of the call (callIdFromRoomName).
 *   SIP room names embed the caller's number, so the raw name never leaves
 *   the worker. Stable per call. Sent as `x-call-id` on every
 *   web request and as `metadata.callId` on every event, so the web ties
 *   tool events to THEIR call even when a busy line has overlapping calls.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

export interface SessionContext {
  origin?: {
    kind?: 'sip' | 'web' | 'campaign' | 'outbound_test' | 'call_me' | 'unknown';
    userId?: string;
    calledNumber?: string;
    campaignId?: string;
    contactId?: string;
    agentId?: string;
  };
  callId?: string;
  /**
   * The LiveKit job id (ctx.job.id, "AJ_…"): not personal. The SDK binds it
   * as `job_id` on every log line of the job process (agents
   * dist/ipc/job_proc_lazy_main.js startJobRequest: logger.child({ job_id, … })
   * then setLoggerState), and remoteLog stamps it as `job_id` on every event
   * of the call, so one grep ties our lines to the SDK's.
   */
  jobId?: string;
}

const sessionContext = new AsyncLocalStorage<SessionContext>();

/** Run `fn` with this context for every async continuation inside it. */
export function runWithSession<T>(ctx: SessionContext, fn: () => Promise<T>): Promise<T> {
  return sessionContext.run(ctx, fn);
}

/** Set the context for the rest of the current async chain (entry()). */
export function enterSession(ctx: SessionContext): void {
  sessionContext.enterWith(ctx);
}

export function currentSession(): SessionContext | undefined {
  return sessionContext.getStore();
}

/** Call id of the current call, or undefined outside a call. */
export function currentCallId(): string | undefined {
  return sessionContext.getStore()?.callId || undefined;
}

/**
 * Call id from the LiveKit room name: first 16 hex chars of sha256. LiveKit
 * SIP room names embed the caller's number ("call-_+972…_xyz"), and the id
 * ends up in calls.call_id, event metadata and logs — so only the hash is
 * used. Same room → same id, so matching on the web is unchanged.
 */
export function callIdFromRoomName(roomName: string): string {
  return createHash('sha256').update(roomName, 'utf8').digest('hex').slice(0, 16);
}

/** The correlation ids of a job: its job id, and the call id from its room name (never the name itself). */
export function callIds(job: { id?: string; room?: { name?: string } } | undefined, roomName?: string): Pick<SessionContext, 'jobId' | 'callId'> {
  const name = roomName || job?.room?.name || '';
  return { ...(job?.id ? { jobId: job.id } : {}), ...(name ? { callId: callIdFromRoomName(name) } : {}) };
}
