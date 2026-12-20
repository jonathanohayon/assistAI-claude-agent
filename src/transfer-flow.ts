/**
 * The transfer_call tool's decisions and texts, out of agent.ts (which starts
 * the worker and cannot be imported by a test).
 *
 *   - success of the tool call → the FIXED announcement in the call's language
 *     (TOOL_SENTENCES.TRANSFER_ANNOUNCE), then the REFER once it has played;
 *   - no transfer number, a failed REFER or our own cap on the REFER →
 *     the fixed TRANSFER sentence, then the next step chosen by the ONE
 *     predicate (src/owner-channel.ts canPromiseOwnerRecap): NEXT-WITH-CHANNEL
 *     only when the owner recap can carry the request, NEXT-WITHOUT otherwise.
 *
 * Order: the announcement first, then the wait (≤ 8 s), then the REFER. A
 * successful REFER removes the caller from the room, so nothing can be said
 * after it. Our cap (TRANSFER_REFER_TIMEOUT_MS) turns a hanging REFER into a
 * failure; a late answer after the cap is logged only, never spoken.
 *
 * Wrapper in English, like every other fixed instruction (src/tool-outcome.ts).
 * Logs and events: closed codes and the reason only, never caller data.
 */

import { reasonToken, TRANSFER_REASONS } from './tool-log.js';
import type { TransferResult } from './transfer.js';
import { FAITHFUL_TRANSLATION, TOOL_SENTENCES, toolLanguage } from './tool-outcome.js';

// The two transfer limits, kept together. No transfer has been measured yet;
// the REFER durations logged on every transfer decide the next change;
// ringing < cap so LiveKit gives up before we do.

/** LiveKit's limit for the destination to answer, in seconds (src/transfer.ts
 *  passes it as ringingTimeout: the SDK has no cancel for a pending transfer). */
export const TRANSFER_RINGING_TIMEOUT_S = 20;

/** Our own cap on the REFER: past it, the transfer is treated as failed. */
export const TRANSFER_REFER_TIMEOUT_MS = 23_000;

/** How long the announcement may take before the REFER starts anyway. */
export const TRANSFER_ANNOUNCE_CAP_MS = 8_000;

/** The tool's answer to a second call in the same call. */
export const TRANSFER_ALREADY_IN_PROGRESS = 'A transfer is already in progress. Say nothing more.';

/** Ends the announcement: a successful REFER removes the caller, nothing can follow. */
export const TRANSFER_ANNOUNCE_END = 'Say nothing else after that.';

/** Ends the failure / no-number line: scoped to this reply, the call goes on. */
export const TRANSFER_FAILED_END = 'Add nothing else in this reply.';

/** The tool's success return: the fixed announcement in the call's language. Pure. */
export const transferAnnounceText = (language: unknown): string => {
  const lang = toolLanguage(language);
  const parts = [`Say exactly: «${TOOL_SENTENCES.TRANSFER_ANNOUNCE[lang ?? 'en']}»`, TRANSFER_ANNOUNCE_END];
  if (lang === null) parts.push(FAITHFUL_TRANSLATION);
  return parts.join(' ');
};

/**
 * The instruction when the transfer cannot happen (no number, a failed or
 * capped REFER): TRANSFER, then the next step by the one predicate. Pure.
 */
export const transferFailedText = (language: unknown, canPromiseRecap: boolean): string => {
  const lang = toolLanguage(language);
  const next = TOOL_SENTENCES[canPromiseRecap ? 'NEXT_WITH_CHANNEL' : 'NEXT_WITHOUT'][lang ?? 'en'];
  const parts = [`Say exactly: «${TOOL_SENTENCES.TRANSFER[lang ?? 'en']}»`, `Then say: «${next}»`, TRANSFER_FAILED_END];
  if (lang === null) parts.push(FAITHFUL_TRANSLATION);
  return parts.join(' ');
};

/**
 * Runs the REFER under our cap. Never throws: a rejection becomes
 * { ok: false, error: 'refer_threw' }, the cap { ok: false, error:
 * 'refer_timeout' }. A REFER that settles after the cap is reported to
 * `onLate` only (the caller already heard the failure line).
 */
export function referWithCap(
  refer: () => Promise<TransferResult>,
  capMs: number = TRANSFER_REFER_TIMEOUT_MS,
  onLate?: (r: TransferResult) => void,
): Promise<TransferResult> {
  return new Promise<TransferResult>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, error: 'refer_timeout' });
    }, capMs);
    const finish = (r: TransferResult) => {
      if (settled) {
        try {
          onLate?.(r);
        } catch {
          /* logging only */
        }
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    let p: Promise<TransferResult>;
    try {
      p = refer();
    } catch {
      finish({ ok: false, error: 'refer_threw' });
      return;
    }
    p.then(finish, () => finish({ ok: false, error: 'refer_threw' }));
  });
}

export type TransferState = {
  attempted: boolean;
  ok?: boolean;
  error?: string;
  reason?: string;
  /** How long the REFER took (ms), on every transfer that ran one. */
  durationMs?: number;
  /** A success that arrived after our cap (logged, never spoken). */
  late?: true;
};

export interface TransferFlowDeps {
  /** A PSTN call with a valid transfer number (src/transfer.ts transferEligible). */
  canTransfer: boolean;
  /** The call's language, read when the text is built (agent.ts callerLanguage). */
  getLanguage: () => unknown;
  /** The ONE predicate, decided once per call (canPromiseOwnerRecap). */
  canPromiseRecap: boolean;
  /** The caller's SIP identity, or null. */
  findIdentity: () => string | null;
  /** Resolves once the announcement has played (or its cap). */
  waitForAnnouncement: (capMs: number) => Promise<void>;
  /** The REFER (src/transfer.ts transferCall: never throws). */
  refer: (identity: string) => Promise<TransferResult>;
  /** Speaks a fixed instruction (session.generateReply). */
  say: (instructions: string) => unknown;
  /** remoteLog-shaped sink for the `call_transfer` event. */
  log: (message: string, level: 'info' | 'warn', metadata: Record<string, unknown>) => unknown;
  /** Defaults: TRANSFER_REFER_TIMEOUT_MS / TRANSFER_ANNOUNCE_CAP_MS (tests inject short ones). */
  referTimeoutMs?: number;
  announceCapMs?: number;
  /** Clock for the REFER duration (tests inject one). Default Date.now. */
  now?: () => number;
}

/**
 * One per call. `execute(reason)` is the tool's body; `state()` is what the
 * call report carries; `background` (tests) resolves when the REFER path is
 * done, including the failure line.
 */
export function makeTransferFlow(deps: TransferFlowDeps) {
  let state: TransferState = { attempted: false };
  let background: Promise<void> = Promise.resolve();
  const safeLog = (message: string, level: 'info' | 'warn', metadata: Record<string, unknown>) => {
    try {
      const p = deps.log(message, level, metadata);
      if (p && typeof (p as PromiseLike<unknown>).then === 'function') (p as PromiseLike<unknown>).then(undefined, () => undefined);
    } catch {
      /* best-effort */
    }
  };
  const failedLine = () => transferFailedText(deps.getLanguage(), deps.canPromiseRecap);

  const execute = (reason: string | null | undefined): string => {
    // A closed token (src/tool-log.ts reasonToken): the model's free text never reaches call_transfer.
    const why = reasonToken(reason, TRANSFER_REASONS, 'caller_asked_for_person');
    if (state.attempted) return TRANSFER_ALREADY_IN_PROGRESS;
    if (!deps.canTransfer) {
      state = { attempted: true, ok: false, error: 'no_transfer_number', reason: why };
      safeLog('Transfer requested but no transfer number is set', 'info', { ok: false, error: 'no_transfer_number', reason: why });
      return failedLine();
    }
    const identity = deps.findIdentity();
    state = { attempted: true, reason: why };
    background = (async () => {
      await deps.waitForAnnouncement(deps.announceCapMs ?? TRANSFER_ANNOUNCE_CAP_MS);
      const now = deps.now ?? Date.now;
      if (!identity) {
        // No REFER ran: no duration.
        state = { attempted: true, ok: false, error: 'no_sip_participant', reason: why };
        safeLog('Call transfer failed: no_sip_participant', 'warn', { ok: false, reason: why, error: 'no_sip_participant' });
      } else {
        const t0 = now();
        const r = await referWithCap(() => deps.refer(identity), deps.referTimeoutMs ?? TRANSFER_REFER_TIMEOUT_MS, (late) => {
          // Never spoken (the failure line was already said); the call
          // report follows what really happened.
          const durationMs = now() - t0;
          if (late.ok) state = { attempted: true, ok: true, late: true, reason: why, durationMs };
          safeLog(`Call transfer settled after our cap: ${late.ok ? 'ok' : 'failed'}`, 'warn', {
            ok: late.ok,
            late: true,
            reason: why,
            error: 'refer_late',
            durationMs,
          });
        });
        const durationMs = now() - t0;
        state = r.ok
          ? { attempted: true, ok: true, reason: why, durationMs }
          : { attempted: true, ok: false, error: r.error, reason: why, durationMs };
        safeLog(r.ok ? 'Call transferred to the business' : `Call transfer failed: ${r.error}`, r.ok ? 'info' : 'warn', {
          ok: r.ok,
          reason: why,
          ...(r.ok ? {} : { error: r.error }),
          durationMs,
        });
        if (r.ok) return;
      }
      try {
        await deps.say(failedLine());
      } catch {
        /* best-effort */
      }
    })();
    return transferAnnounceText(deps.getLanguage());
  };

  return {
    execute,
    state: (): TransferState => state,
    background: (): Promise<void> => background,
  };
}
