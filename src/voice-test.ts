/**
 * The voice module's test microphone: a `voice_test` session.
 *
 * The browser talks to the agent through the real call path (same worker,
 * engine, instructions, tools as a web LiveTest call). Only three things
 * differ, all decided here:
 *   1. Detection: ONLY from the participant metadata the web sets INSIDE OUR
 *      LiveKit access token, `{"source":"voice_test","userId":"<uuid>","connectorId"?:"<uuid>"}`.
 *      The anchor is our LiveKit token, verified by the LiveKit server at
 *      join; the worker verifies nothing itself (there is no HMAC in the
 *      metadata). Making sure a browser cannot obtain a token carrying that
 *      metadata is the web's job (it issues the token). The room name is
 *      never read for this.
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

/**
 * The bounds of a minted `maxSeconds` (the vox voice try asks for 60): an
 * integer in [10, 120]. Never above the 2-minute cap; anything else is ignored
 * (the session keeps VOICE_TEST_MAX_DURATION_MS).
 */
export const VOICE_TEST_MIN_SECONDS = 10;
export const VOICE_TEST_MAX_SECONDS = VOICE_TEST_MAX_DURATION_MS / 1000;

export function isVoiceTestMaxSeconds(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= VOICE_TEST_MIN_SECONDS && v <= VOICE_TEST_MAX_SECONDS;
}

/**
 * The product a test is scoped to: a CLOSED enum. Only the exact string
 * "reception" is a scope (the web's « test what you see » of a reception
 * draft); anything else (another string, another case, a number, null) is
 * no scope at all, and the session is exactly today's test.
 */
export type VoiceTestScope = 'reception';

export function isVoiceTestScope(v: unknown): v is VoiceTestScope {
  return v === 'reception';
}

/** The origin every other part of the call sees: never `voice_test`. */
export type CallOrigin = Exclude<SessionOrigin, { kind: 'voice_test' }>;

export interface VoiceTestSession {
  userId: string;
  connectorId?: string;
  /** Opaque: forwarded to the web's session-config, never interpreted here. */
  profile?: Record<string, unknown>;
  /** The session's cap in seconds, minted by the web (isVoiceTestMaxSeconds). */
  maxSeconds?: number;
  /** The product the test is scoped to (isVoiceTestScope); absent = today's test. */
  scope?: VoiceTestScope;
}

/** Cap on the forwarded JSON `{ connectorId?, profile, scope? }`, in UTF-8 bytes, before encoding. */
export const VOICE_TEST_PARAM_MAX_BYTES = 2048;

/**
 * The `voiceTest` query param the session-config request carries for a test:
 * base64url (RFC 4648 §5, no padding) of `JSON.stringify({ connectorId?, profile, scope? })`,
 * connectorId and profile copied verbatim from the participant metadata (set
 * by the web inside our LiveKit token); `scope` only when it is "reception"
 * (last key: a test without scope gives the same bytes as before). null (no param: the request is the
 * plain web call of that userId) when there is no test, the profile is
 * missing / not a plain object, or the JSON is over VOICE_TEST_PARAM_MAX_BYTES. Never throws.
 */
export function voiceTestConfigParam(voiceTest: VoiceTestSession | null | undefined): string | null {
  try {
    if (!voiceTest) return null;
    const { profile } = voiceTest;
    if (
      typeof profile !== 'object' ||
      profile === null ||
      Array.isArray(profile) ||
      Object.getPrototypeOf(profile) !== Object.prototype
    ) {
      return null;
    }
    const json = JSON.stringify({
      ...(voiceTest.connectorId ? { connectorId: voiceTest.connectorId } : {}),
      profile,
      ...(isVoiceTestScope(voiceTest.scope) ? { scope: voiceTest.scope } : {}),
    });
    if (Buffer.byteLength(json, 'utf8') > VOICE_TEST_PARAM_MAX_BYTES) return null;
    return Buffer.from(json, 'utf8').toString('base64url');
  } catch {
    return null;
  }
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
      ...(detected.profile ? { profile: detected.profile } : {}),
      ...(isVoiceTestMaxSeconds(detected.maxSeconds) ? { maxSeconds: detected.maxSeconds } : {}),
      ...(isVoiceTestScope(detected.scope) ? { scope: detected.scope } : {}),
    };
    return { origin, voiceTest };
  } catch {
    // Fail-open: today's web call.
    return { origin, voiceTest: null };
  }
}

/**
 * The max duration this session runs with: capped at 2 minutes for a test,
 * or at the test's minted `maxSeconds` when it is valid (re-checked here: an
 * invalid value can never lengthen the session). A test scoped to the
 * reception (re-checked: exactly "reception") runs with the account's own
 * cap, `baseMs` (the profile's maxDurationMs), like a real call: neither the
 * 2-minute test cap nor a minted maxSeconds applies.
 */
export function sessionMaxDurationMs(baseMs: number, voiceTest: VoiceTestSession | null): number {
  if (!voiceTest) return baseMs;
  if (isVoiceTestScope(voiceTest.scope)) return baseMs;
  const testCap = isVoiceTestMaxSeconds(voiceTest.maxSeconds) ? voiceTest.maxSeconds * 1000 : VOICE_TEST_MAX_DURATION_MS;
  return Math.min(baseMs, VOICE_TEST_MAX_DURATION_MS, testCap);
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

/**
 * The session whose end is a MARKED test end (postVoiceTestEnd: isTest true,
 * an empty transcript, the duration; no recap / summary on the web side, the
 * minutes still count through the marked row): a voice_test, or the
 * dashboard's live test of the reception, i.e. an origin 'web' session (the
 * web mints that metadata only for « Tester en direct »), or a call-me (the
 * receptionist calling its own account's owner, src/call-me.ts). A voice_test
 * keeps its own session (connectorId…). Any other origin (sip, campaign,
 * outbound_test, unknown) or one of these without a userId → null: today's
 * end, unchanged. Only the END reads this; the cap still reads `voiceTest`.
 */
export function inboundTestEndOf(
  origin: CallOrigin,
  voiceTest: VoiceTestSession | null,
): VoiceTestSession | null {
  if (voiceTest) return voiceTest;
  if ((origin.kind === 'web' || origin.kind === 'call_me') && origin.userId) return { userId: origin.userId };
  return null;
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
 * The inbound end of a call (SIP / web / voice_test): a test (the session
 * from inboundTestEndOf: a voice_test or the dashboard's live test) sends its
 * one minimal test end and nothing else; any other call sends exactly what it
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
