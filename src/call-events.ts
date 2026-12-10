/**
 * The text + metadata of the call lifecycle events agent.ts sends through
 * remoteLog (connect_phases, call_started, call_ended). Pure, extracted from
 * agent.ts (which cannot be imported in a test: it starts the worker) so the
 * POSTED shape can be pinned and its console mirror checked.
 *
 * What is POSTED is unchanged: the web stores the tenant's own caller number.
 * The console copy is scrubbed by remoteLog (src/console-scrub.ts).
 */

import type { SessionOrigin } from './types.js';

export interface CallEvent {
  message: string;
  metadata: Record<string, unknown>;
}

export interface RoomDiag {
  sid: string | null;
  name: string | undefined;
  serverUrl: string | null;
  remoteParticipantCount: number;
}

/** latency:connect_phases */
export function connectPhasesEvent(phases: Record<string, number>, totalMs: number, room: RoomDiag): CallEvent {
  return {
    message: `Connect breakdown · ${Object.entries(phases).map(([k, v]) => `${k}=${v}ms`).join(' · ')} · room=${room.name}`,
    metadata: { phases, totalMs, room },
  };
}

/** The origin as a short label (call_started, call_refused). */
export function originLabel(origin: SessionOrigin): string {
  return origin.kind === 'sip'
    ? `${origin.channel === 'whatsapp' ? 'WA' : 'SIP'} ${origin.calledNumber}`
    : origin.kind === 'web'
      ? `Web user ${origin.userId}`
      : '(origine inconnue)';
}

/** agent:call_started */
export function callStartedEvent(origin: SessionOrigin, roomName: string | undefined): CallEvent {
  return {
    message: `Session démarrée — ${originLabel(origin)}`,
    metadata: { origin, roomName },
  };
}

/** agent:call_ended */
export function callEndedEvent(p: {
  transcriptEntries: number;
  fromNumber: string;
  toNumber: string;
  engine: unknown;
}): CallEvent {
  return {
    message: `Appel terminé · ${p.transcriptEntries} entries · from=${p.fromNumber || '?'} to=${p.toNumber || '?'}`,
    metadata: {
      transcriptEntries: p.transcriptEntries,
      fromNumber: p.fromNumber,
      toNumber: p.toNumber,
      engine: p.engine,
    },
  };
}
