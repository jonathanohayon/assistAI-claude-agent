import { callIdFromRoomName, currentCallId } from './session-context.js';
import { webPost } from './web-api.js';

/**
 * End-of-call OpenAI token usage → web `/api/agent/usage`.
 *
 * The admin Finance box prices OpenAI from these events; without them it
 * falls back to an estimate (call minutes × a flat rate).
 *
 * Token semantics expected by lib/finance/cost.ts on the web side: it bills
 * `inputTokens` at the full input rate and `cachedTokens` at the cached rate,
 * summed. So `inputTokens` here is the UNCACHED part only — sending the raw
 * total would bill cached tokens twice.
 */

export interface CallUsage {
  callId: string;
  /** Engine that took the call (openai | gemini | xai). */
  provider?: 'openai' | 'gemini' | 'xai' | 'openai_live';
  /** The engine's real model id (gpt-realtime-2.1, gemini-3.8-live, grok-voice-3.0). */
  model: string;
  /** Total input tokens, cached included (as reported by Realtime). */
  inputTokensTotal: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** Call wall-clock these tokens cover; the web estimates only the rest. */
  durationSeconds: number;
  /** Worker-side exact cost (src/pricing), stored for reconciliation. */
  costUsd: number;
  /** Lets the web resolve the tenant: web userId, or the called number (SIP). */
  userId?: string | undefined;
  toNumber?: string | undefined;
}

/**
 * Call id of the usage event: the SAME hashed id every other event of the call
 * carries (remote-log metadata.callId, x-call-id, the calls/end `callId`, so
 * calls.call_id on the web). Never the raw room name: the web joins this event
 * to its calls row on that id, and a SIP room name embeds the caller's number.
 * Outside the call's session context (a teardown callback run from another
 * async chain), the same function computes the same id from the room name.
 */
export function usageCallId(roomName: string | undefined): string {
  return currentCallId() ?? callIdFromRoomName(roomName ?? 'call');
}

export function buildUsagePayload(u: CallUsage): Record<string, unknown> | null {
  const cached = Math.max(0, Math.min(u.cachedInputTokens, u.inputTokensTotal));
  const uncached = Math.max(0, u.inputTokensTotal - cached);
  const output = Math.max(0, u.outputTokens);
  // Nothing to bill: no tokens and no cost (a call that never reached the
  // model). A per-minute engine (Grok) has no tokens but a cost, so it is sent.
  const cost = Number.isFinite(u.costUsd) ? u.costUsd : 0;
  if (uncached === 0 && cached === 0 && output === 0 && cost <= 0) return null;

  return {
    callId: u.callId,
    ...(u.provider ? { provider: u.provider } : {}),
    model: u.model,
    inputTokens: uncached,
    cachedTokens: cached,
    outputTokens: output,
    durationSeconds: Math.max(0, Math.round(u.durationSeconds)),
    costUsd: Number.isFinite(u.costUsd) ? u.costUsd : undefined,
    ...(u.userId ? { userId: u.userId } : {}),
    ...(u.toNumber ? { toNumber: u.toNumber } : {}),
  };
}

/** Best-effort: never throws, never blocks the call teardown for long. */
export async function reportUsage(u: CallUsage): Promise<void> {
  const payload = buildUsagePayload(u);
  if (!payload) return;
  if (!process.env['APP_URL'] || !process.env['INTERNAL_SECRET']) return;
  try {
    const res = await webPost('/api/agent/usage', payload, { timeoutMs: 5_000 });
    if (!res.ok) console.warn(`[usage] /api/agent/usage → ${res.status}`);
  } catch (e) {
    console.warn(`[usage] report failed (${(e as Error).message})`);
  }
}
