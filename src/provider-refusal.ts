/**
 * Names a realtime provider's refusal in ONE structured line, and sends it to
 * the web as an agent event (`realtime_provider_refused`).
 *
 * Why: on 04/12/2026 xAI refused the worker's key (403, team out of credits)
 * and every xAI call answered in silence. The only trace was the SDK's
 * "AgentSession is closing due to an unrecoverable error": no provider, no
 * status, no reason, and nothing on the account's call log.
 *
 * Log only: the call proceeds / ends exactly as before (no fallback here).
 *
 * Never logged: the key, a token, an Authorization header, or the raw body.
 * Only the HTTP status, a sanitised provider code, a reason from a fixed list,
 * and (in the event's message only) the provider's message, scrubbed of
 * anything key-like and capped at 200 characters.
 *
 * Where the errors come from: every provider plugin (OpenAI, xAI, Gemini)
 * emits `realtime_model_error` on its RealtimeSession; the AgentSession
 * forwards it as its `error` event with `{ error: { type, error, recoverable } }`.
 * - Connection refused at the WebSocket handshake: `APIStatusError` with
 *   `statusCode` (401 / 403 / 429…) and NO body (the plugin drops it).
 * - Error event on an open socket: `APIError` whose `body` is the provider's
 *   error JSON (`{ type, code, message }`).
 * - Retries exhausted: `APIConnectionError` whose `body` is the last error.
 */
import type { RealtimeProvider } from './realtime-provider.js';

export type RefusalReason =
  | 'team_blocked'
  | 'credits'
  | 'rate_limited'
  | 'auth'
  | 'forbidden'
  | 'model_not_found'
  | 'timeout'
  | 'connection'
  | 'unknown';

export interface ProviderRefusal {
  provider: RealtimeProvider;
  status: number | null;
  code: string | null;
  reason: RefusalReason;
  /** Provider's message, scrubbed and capped. Never in the metadata. */
  detail: string;
}

const MAX_DETAIL = 200;

/**
 * Removes anything that could be a credential: bearer tokens, `sk-…` /
 * `xai-…` style keys, `key=…` / `api_key: …` pairs, JWT-looking strings and
 * any long opaque run of key characters.
 */
export function scrubSecrets(text: string): string {
  return text
    .replace(/authorization\s*[:=]\s*\S+(\s+\S+)?/gi, 'authorization=[redacted]')
    .replace(/bearer\s+\S+/gi, 'bearer [redacted]')
    .replace(/\b(api[_-]?key|key|token|secret|password)\b(\s*["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1$2[redacted]')
    .replace(/\b(sk|xai|pk|rk|sess|AIza)[-_][A-Za-z0-9_-]{6,}/g, '[redacted]')
    .replace(/\bAIza[A-Za-z0-9_-]{10,}/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)?/g, '[redacted]')
    .replace(/[A-Za-z0-9_\-+/=]{32,}/g, '[redacted]');
}

function capDetail(text: string): string {
  const one = scrubSecrets(text).replace(/\s+/g, ' ').trim();
  return one.length > MAX_DETAIL ? `${one.slice(0, MAX_DETAIL - 1)}…` : one;
}

/** A code is a short identifier; anything else is dropped. */
export function cleanCode(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(s)) return null;
  // A code that looks like a key is not a code.
  if (scrubSecrets(s) !== s) return null;
  return s;
}

function httpStatus(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 100 && v <= 599 ? v : null;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object';

/** The first `{…}` in a message, parsed, when the provider put its JSON there. */
function jsonInMessage(message: string): Obj | null {
  const start = message.indexOf('{');
  const end = message.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(message.slice(start, end + 1));
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Unwraps the SDK error into (status, provider body, message). Follows
 * `body` when it is itself an error (retries exhausted) and `error` when the
 * provider nests its error object (`{ error: { code, message } }`).
 */
export function unwrapProviderError(error: unknown): { status: number | null; body: Obj | null; message: string } {
  let status: number | null = null;
  let body: Obj | null = null;
  const messages: string[] = [];
  let cur: unknown = error;
  for (let depth = 0; depth < 4 && isObj(cur); depth++) {
    status ??= httpStatus(cur['statusCode']) ?? httpStatus(cur['status']);
    if (typeof cur['message'] === 'string') messages.push(cur['message']);
    const next = cur['body'];
    if (isObj(next) && (next instanceof Error || 'statusCode' in next)) {
      cur = next; // a wrapped SDK error
      continue;
    }
    if (isObj(next)) body = next;
    break;
  }
  if (!body) {
    for (const m of messages) {
      const parsed = jsonInMessage(m);
      if (parsed) {
        body = parsed;
        break;
      }
    }
  }
  // Provider nesting: { error: { … } } or { error: "text", code: … }.
  if (body && isObj(body['error'])) body = { ...body, ...(body['error'] as Obj) };
  if (body) {
    status ??= httpStatus(body['status']) ?? httpStatus(body['statusCode']) ?? httpStatus(body['code']);
    if (typeof body['message'] === 'string') messages.unshift(body['message']);
    else if (typeof body['error'] === 'string') messages.unshift(body['error']);
  }
  if (status === null) {
    for (const m of messages) {
      const hit = /refused the connection:\s*(\d{3})\b/i.exec(m) ??
        /\b(?:status(?:Code)?|HTTP)\s*[:=]?\s*(\d{3})\b/i.exec(m) ??
        /^\s*(\d{3})\s+[A-Za-z]/.exec(m); // "403 Forbidden: …"
      if (hit) {
        status = httpStatus(Number(hit[1]));
        if (status !== null) break;
      }
    }
  }
  return { status, body, message: messages[0] ?? '' };
}

function classify(status: number | null, code: string | null, body: Obj | null, text: string): RefusalReason {
  const hay = `${code ?? ''} ${text}`;
  if (body?.['team_blocked'] === true || /team[_ -]?blocked/i.test(hay)) return 'team_blocked';
  if (/insufficient_quota|billing|credit|spending limit|quota|RESOURCE_EXHAUSTED/i.test(hay)) return 'credits';
  if (status === 429 || /rate[_ -]?limit/i.test(hay)) return 'rate_limited';
  if (status === 401 || /invalid_api_key|unauthori[sz]ed|unauthenticated|api[_ -]?key/i.test(hay)) return 'auth';
  if (status === 403 || /permission|forbidden/i.test(hay)) return 'forbidden';
  if (status === 404 || /model_not_found|not found/i.test(hay)) return 'model_not_found';
  if (/timed? ?out|timeout/i.test(hay)) return 'timeout';
  if (/connection/i.test(hay)) return 'connection';
  return 'unknown';
}

/** Reasons that mean "the provider will not serve this key / account". */
const REFUSALS: ReadonlySet<RefusalReason> = new Set(['team_blocked', 'credits', 'rate_limited', 'auth', 'forbidden']);

/** Describes the SDK error object (the `error` of a `realtime_model_error`). */
export function describeProviderRefusal(provider: RealtimeProvider, error: unknown): ProviderRefusal {
  const { status, body, message } = unwrapProviderError(error);
  const code = cleanCode(body?.['code']) ?? cleanCode(body?.['type']) ?? cleanCode(body?.['reason_code']) ?? null;
  const reason = classify(status, code, body, message);
  return { provider, status, code, reason, detail: capDetail(message) };
}

/** The one structured line; no message, so nothing a provider wrote reaches it. */
export function refusalLogLine(r: ProviderRefusal): string {
  return `[realtime] provider_refused provider=${r.provider} status=${r.status ?? 'none'} code=${r.code ?? 'none'} reason=${r.reason}`;
}

type RemoteLog = (
  source: string,
  event: string,
  message: string,
  level: 'info' | 'warn' | 'error',
  metadata: Record<string, unknown>,
) => unknown;

/**
 * Listener for the AgentSession `error` event. Reports once per call:
 * an unrecoverable realtime model error (the session is about to close), or a
 * recoverable one that is a refusal (auth / credits / rate limit…). Other
 * errors (an STT/TTS hiccup, a bad param on one response) are not reported.
 * Never throws: a reporting bug must not touch the call.
 */
export function createProviderRefusalReporter(opts: {
  provider: RealtimeProvider;
  remoteLog: RemoteLog;
  log?: (line: string) => void;
}): (ev: unknown) => boolean {
  let fired = false;
  const log = opts.log ?? ((line: string) => console.error(line));
  return (ev: unknown): boolean => {
    try {
      if (fired || !isObj(ev)) return false;
      const inner = ev['error'];
      if (!isObj(inner) || inner['type'] !== 'realtime_model_error') return false;
      const refusal = describeProviderRefusal(opts.provider, inner['error']);
      if (inner['recoverable'] !== false && !REFUSALS.has(refusal.reason)) return false;
      fired = true;
      log(refusalLogLine(refusal));
      void opts.remoteLog(
        'agent',
        'realtime_provider_refused',
        `Realtime provider ${refusal.provider} refused: status ${refusal.status ?? 'none'}, code ${refusal.code ?? 'none'}, reason ${refusal.reason}${refusal.detail ? ` — ${refusal.detail}` : ''}`,
        'error',
        { provider: refusal.provider, status: refusal.status, code: refusal.code, reason: refusal.reason },
      );
      return true;
    } catch {
      return false;
    }
  };
}
