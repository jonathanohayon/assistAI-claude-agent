/**
 * Turns the heartbeat's provider-key probes into admin alerts, BEFORE a call
 * hits a dead key.
 *
 * Why: on 04/12/2026 xAI refused the worker's key (403, team out of credits)
 * and the first sign was a silent call. The heartbeat already probed the keys,
 * but only hourly and only reported a state; nothing alerted on it at once.
 *
 * What happens per probe outcome (one tracker per provider, in memory):
 * - refused (401 / 402 / 403, Gemini's 400 bad key, or an out-of-credits /
 *   team_blocked body): the SAME `realtime_provider_refused` event a refused
 *   call sends (src/provider-refusal.ts), so the web raises the same CRITICAL
 *   admin alert (lib/provider-refused-alert.ts). At most one per provider per
 *   hour here; the web also dedupes per provider per UTC hour, so a restart
 *   (which empties this memory) cannot double the alert inside one hour.
 * - transient (timeout, network, 5xx, 429 rate limit, anything unexpected):
 *   nothing on one probe; after TRANSIENT_ALERT_AFTER consecutive failures,
 *   ONE warning event per streak.
 * - ok after an alerted failure: one info line "provider X OK again".
 * - missing key: nothing (the call path already reports `provider_key_missing`).
 *
 * Never sent: the key, any header, the provider's message or raw body. Only
 * provider / HTTP status / a short sanitised code / a reason from a fixed list.
 * Fail-open: observe() never throws, and a throwing or rejecting sender is
 * swallowed.
 */
import { describeProviderRefusal, type RefusalReason } from './provider-refusal.js';
import type { RealtimeProvider } from './realtime-provider.js';

export type ProbeOutcome =
  | { kind: 'ok' }
  | { kind: 'missing' }
  | { kind: 'refused'; status: number | null; code: string | null; reason: RefusalReason }
  | { kind: 'transient'; status: number | null; reason: 'timeout' | 'network' | 'server' | 'rate_limited' | 'unexpected' };

/** Consecutive transient failures before the warning (5-min probes: 15 min). */
export const TRANSIENT_ALERT_AFTER = 3;
/** One critical alert per provider per this window. */
export const REFUSED_ALERT_DEDUP_MS = 60 * 60_000;

export const PROVIDER_REFUSED_EVENT = 'realtime_provider_refused';
export const PROBE_UNREACHABLE_EVENT = 'provider_probe_unreachable';
export const PROBE_RECOVERED_EVENT = 'provider_probe_recovered';

const MAX_BODY_CHARS = 16_000;
/** Reasons that name a key / account refusal (else the status names it). */
const REFUSED_REASONS: ReadonlySet<RefusalReason> = new Set(['auth', 'forbidden', 'team_blocked', 'credits']);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object';

function parseBody(text: string): Obj | null {
  try {
    const parsed: unknown = JSON.parse(text.slice(0, MAX_BODY_CHARS));
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Classifies one probe HTTP response. The body is only parsed for its error
 * code / flags here and never kept: nothing of it leaves this function except
 * a sanitised code (see describeProviderRefusal's cleanCode).
 */
export function classifyProbeResponse(provider: RealtimeProvider, status: number, bodyText: string): ProbeOutcome {
  const body = parseBody(bodyText);
  if (status >= 200 && status < 300) {
    // xAI's key-info endpoint answers 200 with the account's blocking flags.
    if (provider === 'xai' && body) {
      if (body['team_blocked'] === true) return { kind: 'refused', status, code: 'team_blocked', reason: 'team_blocked' };
      if (body['api_key_blocked'] === true) return { kind: 'refused', status, code: 'api_key_blocked', reason: 'forbidden' };
      if (body['api_key_disabled'] === true) return { kind: 'refused', status, code: 'api_key_disabled', reason: 'auth' };
    }
    return { kind: 'ok' };
  }
  const r = describeProviderRefusal(provider, { statusCode: status, ...(body ? { body } : {}) });
  const byStatus: RefusalReason | null =
    status === 401 ? 'auth'
    : status === 402 ? 'credits'
    : status === 403 ? 'forbidden'
    : provider === 'gemini' && status === 400 ? 'auth' // Gemini answers a bad key with 400
    : null;
  // An out-of-credits body, whatever the status. A 429 counts only with an
  // explicit credit code (OpenAI: insufficient_quota); any other 429 (Gemini's
  // RESOURCE_EXHAUSTED included) is a rate limit, so transient.
  const creditBody =
    status < 500 &&
    (r.reason === 'team_blocked' ||
      (r.reason === 'credits' && (status !== 429 || /insufficient_quota|billing/i.test(r.code ?? ''))));
  if (byStatus || creditBody) {
    const named = REFUSED_REASONS.has(r.reason);
    return { kind: 'refused', status, code: r.code, reason: named ? r.reason : (byStatus ?? r.reason) };
  }
  if (status >= 500) return { kind: 'transient', status, reason: 'server' };
  if (status === 429) return { kind: 'transient', status, reason: 'rate_limited' };
  return { kind: 'transient', status, reason: 'unexpected' };
}

/** A probe that threw (no HTTP answer). */
export function classifyProbeError(e: unknown): ProbeOutcome {
  const name = isObj(e) && typeof e['name'] === 'string' ? e['name'] : '';
  const timeout = name === 'TimeoutError' || name === 'AbortError';
  return { kind: 'transient', status: null, reason: timeout ? 'timeout' : 'network' };
}

type Level = 'info' | 'warn' | 'error';
export type ProbeEventSender = (
  source: string,
  event: string,
  message: string,
  level: Level,
  metadata: Record<string, unknown>,
) => unknown;

interface Tracker {
  lastCriticalAt: number | null;
  transientStreak: number;
  alerted: boolean;
}

export interface ProviderProbeMonitor {
  observe(outcomes: Partial<Record<RealtimeProvider, ProbeOutcome>>): void;
}

export function createProviderProbeMonitor(opts: {
  send: ProbeEventSender;
  now?: () => number;
  log?: (line: string) => void;
}): ProviderProbeMonitor {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((line: string) => console.log(line));
  const trackers = new Map<RealtimeProvider, Tracker>();

  const emit = (event: string, message: string, level: Level, metadata: Record<string, unknown>) => {
    try {
      void Promise.resolve(opts.send('agent', event, message, level, metadata)).catch(() => undefined);
    } catch {
      // A failing sender never reaches the heartbeat loop.
    }
  };
  const safeLog = (line: string) => {
    try {
      log(line);
    } catch {
      // ignore
    }
  };

  const observeOne = (provider: RealtimeProvider, o: ProbeOutcome) => {
    let t = trackers.get(provider);
    if (!t) {
      t = { lastCriticalAt: null, transientStreak: 0, alerted: false };
      trackers.set(provider, t);
    }
    if (o.kind === 'missing') return;
    if (o.kind === 'ok') {
      if (t.alerted) {
        safeLog(`[heartbeat] provider_probe_recovered provider=${provider}: provider ${provider} OK again`);
        emit(PROBE_RECOVERED_EVENT, `Provider ${provider} OK again (heartbeat key probe).`, 'info', { provider });
      }
      t.lastCriticalAt = null;
      t.transientStreak = 0;
      t.alerted = false;
      return;
    }
    if (o.kind === 'refused') {
      t.transientStreak = 0;
      safeLog(
        `[heartbeat] provider_probe_failed provider=${provider} status=${o.status ?? 'none'} code=${o.code ?? 'none'} reason=${o.reason} kind=refused`,
      );
      const at = now();
      if (t.lastCriticalAt !== null && at - t.lastCriticalAt < REFUSED_ALERT_DEDUP_MS) return;
      t.lastCriticalAt = at;
      t.alerted = true;
      emit(
        PROVIDER_REFUSED_EVENT,
        `Heartbeat key probe: provider ${provider} refused the worker's key: status ${o.status ?? 'none'}, code ${o.code ?? 'none'}, reason ${o.reason}. Check the provider's credits and key.`,
        'error',
        { provider, status: o.status, code: o.code, reason: o.reason, via: 'heartbeat_probe' },
      );
      return;
    }
    t.transientStreak += 1;
    safeLog(
      `[heartbeat] provider_probe_failed provider=${provider} status=${o.status ?? 'none'} reason=${o.reason} kind=transient streak=${t.transientStreak}`,
    );
    if (t.transientStreak === TRANSIENT_ALERT_AFTER) {
      t.alerted = true;
      emit(
        PROBE_UNREACHABLE_EVENT,
        `Heartbeat key probe: provider ${provider} failed ${TRANSIENT_ALERT_AFTER} times in a row (last: status ${o.status ?? 'none'}, ${o.reason}). Not a key refusal; calls on this engine may fail.`,
        'warn',
        { provider, status: o.status, reason: o.reason, streak: t.transientStreak, via: 'heartbeat_probe' },
      );
    }
  };

  return {
    observe(outcomes) {
      try {
        for (const [p, o] of Object.entries(outcomes) as Array<[RealtimeProvider, ProbeOutcome | undefined]>) {
          if (o) observeOne(p, o);
        }
      } catch {
        // Fail-open: never into the heartbeat loop.
      }
    },
  };
}
