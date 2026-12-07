/**
 * The voice module's test microphone: a `voice_test` session.
 *
 * The browser talks to the agent through the real call path (same worker,
 * engine, instructions, tools as a web LiveTest call). Only three things
 * differ, all decided here:
 *   1. Detection: ONLY from the participant metadata the web signs into the
 *      LiveKit token, `{"source":"voice_test","userId":"<uuid>","connectorId"?:"<uuid>"}`.
 *      The worker trusts LiveKit's token-verified metadata; making sure a
 *      browser cannot mint that metadata is the web's job (it signs the
 *      token). The room name is never read for this.
 *   2. The end: no transcript and no recap. One minimal "test end" goes to
 *      /api/calls/end with `isTest: true`, an empty transcript, the duration
 *      and the engine; the web writes a calls row marked is_test (minutes
 *      count) and skips the recap / summary. The usage event is unchanged.
 *   3. A 2-minute cap through the existing max-duration watchdog.
 *
 * Fail-open: anything unexpected here makes the session today's web call.
 */

import type {
  CallEndExtras,
  CallEndPayloadBase,
  postCallEnd,
  postVoiceTestEnd,
} from './post-call.js';
import type { CallChannel, SessionOrigin, TranscriptEntry } from './types.js';

/** A test session ends by itself after this long (design: « 2 minutes »). */
export const VOICE_TEST_MAX_DURATION_MS = 120_000;

/** The origin every other part of the call sees: never `voice_test`. */
export type CallOrigin = Exclude<SessionOrigin, { kind: 'voice_test' }>;

export interface VoiceTestSession {
  userId: string;
  connectorId?: string;
}

/**
 * Splits a detected origin into the origin the call runs with and the test
 * marker. A voice_test runs as the tenant's web call (same config path, same
 * tools); everything else passes through unchanged.
 */
export function splitVoiceTest(detected: SessionOrigin): {
  origin: CallOrigin;
  voiceTest: VoiceTestSession | null;
} {
  if (detected.kind !== 'voice_test') return { origin: detected, voiceTest: null };
  const origin: CallOrigin = { kind: 'web', userId: detected.userId };
  try {
    const voiceTest: VoiceTestSession = {
      userId: detected.userId,
      ...(detected.connectorId ? { connectorId: detected.connectorId } : {}),
    };
    return { origin, voiceTest };
  } catch {
    // Fail-open: today's web call.
    return { origin, voiceTest: null };
  }
}

/** The max duration this session runs with: capped at 2 minutes for a test. */
export function sessionMaxDurationMs(baseMs: number, voiceTest: VoiceTestSession | null): number {
  if (!voiceTest) return baseMs;
  return Math.min(baseMs, VOICE_TEST_MAX_DURATION_MS);
}

/** The watchdog's test (same comparison as before: strictly past the cap). */
export function maxDurationReached(elapsedMs: number, maxDurationMs: number): boolean {
  return elapsedMs > maxDurationMs;
}

/**
 * The /api/calls/end body for a test end. Pure, so the exact JSON is pinned
 * in tests. Starts from the normal body (callId, empty numbers, EMPTY
 * transcript, userId, duration, engine) and adds `isTest` (+ connectorId).
 */
export function buildVoiceTestEndPayload(
  base: CallEndPayloadBase,
  voiceTest: VoiceTestSession,
) {
  return {
    ...base,
    isTest: true as const,
    ...(voiceTest.connectorId ? { connectorId: voiceTest.connectorId } : {}),
  };
}

export interface CallEndArgs {
  transcript: TranscriptEntry[];
  fromNumber: string;
  toNumber: string;
  userId?: string | undefined;
  channel?: CallChannel | undefined;
  durationSeconds: number;
  engine: { provider: string; model: string };
  extras?: CallEndExtras | undefined;
}

export interface CallEndDeps {
  postCallEnd: typeof postCallEnd;
  postVoiceTestEnd: typeof postVoiceTestEnd;
}

/**
 * The inbound end of a call (SIP / web / voice_test): a test sends its one
 * minimal test end and nothing else; any other call sends exactly what it
 * sent before (the same postCallEnd arguments).
 */
export async function sendInboundCallEnd(
  voiceTest: VoiceTestSession | null,
  a: CallEndArgs,
  deps: CallEndDeps,
): Promise<void> {
  if (voiceTest) {
    await deps.postVoiceTestEnd(voiceTest, a.durationSeconds, a.engine);
    return;
  }
  await deps.postCallEnd(
    a.transcript,
    a.fromNumber,
    a.toNumber,
    a.userId,
    a.channel,
    a.durationSeconds,
    a.engine,
    a.extras,
  );
}
