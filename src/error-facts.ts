/**
 * What a log line or a posted event says about an error: its name, code, type,
 * HTTP status and a sentence from OUR fixed list. Free text is never copied
 * (technical output keeps codes and counts only). The error itself is not
 * touched: failover and refusal detection keep reading the original.
 */
import { cleanCode, unwrapProviderError } from './provider-refusal.js';

export interface ErrorFacts {
  /** The error class (`TypeError`, `APIStatusError`), null for a plain object or "Error". */
  name: string | null;
  code: string | null;
  type: string | null;
  status: number | null;
  /** A sentence of KNOWN_MESSAGES, or null. */
  known: string | null;
}

/** The only sentences written about an error: the first pattern that matches gives the text on the right. */
const KNOWN_MESSAGES: ReadonlyArray<readonly [RegExp, string]> = [
  [/no active response/i, 'no active response to cancel'],
  [/already has an active response/i, 'a response is already in progress'],
  [/team[_ -]?blocked|insufficient_quota|quota_exceeded|exceeded your current quota|billing|used all available credits|spending limit|RESOURCE_EXHAUSTED/i, 'no credits or quota left'],
  [/rate[_ -]?limit|too many requests/i, 'rate limited'],
  [/(incorrect|invalid)[_ ]api[_ ]key|unauthori[sz]ed|unauthenticated/i, 'API key refused'],
  [/permission[_ -]?denied|forbidden/i, 'access refused'],
  [/model_not_found|model .{0,80}(does not exist|not found|not supported)/i, 'unknown model'],
  [/session .{0,40}(expired|maximum duration)|session_expired/i, 'session expired'],
  [/buffer too small|input_audio_buffer_commit_empty/i, 'audio buffer too small'],
  [/server had an error|internal server error|server_error/i, 'provider server error'],
  [/aucun voiceId utilisable/, 'no usable voice id'],
  [/voice_not_found/, 'unknown voice'],
  [/Variable d'environnement manquante|Missing environment variable/, 'missing environment variable'],
  [/\btimed out\b|\btimeout\b|ETIMEDOUT/i, 'timeout'],
  [/abort/i, 'aborted'],
  [/ECONNREFUSED|ECONNRESET|ENOTFOUND|fetch failed|connection (error|closed|failed|refused|reset)|socket hang up/i, 'connection failed'],
];

/** An identifier we may show: cleanCode's rule, plus a letter first and no long run of digits. */
function identifier(v: unknown): string | null {
  const s = cleanCode(v);
  return s && /^[A-Za-z]/.test(s) && !/\d{5,}/.test(s) ? s : null;
}

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,62}(?:Error|Exception)$/;

/** The status in our own TTS driver's error (`elevenlabs tts 401: …`, src/tts/elevenlabs.ts). */
function ttsStatus(message: string): number | null {
  const hit = /^elevenlabs tts ([1-5]\d{2}):/.exec(message);
  return hit ? Number(hit[1]) : null;
}

/** Never throws. */
export function errorFacts(error: unknown): ErrorFacts {
  const none: ErrorFacts = { name: null, code: null, type: null, status: null, known: null };
  try {
    const { status, body, message } = unwrapProviderError(typeof error === 'string' ? { message: error } : error);
    const o = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>;
    const cause = (o['cause'] && typeof o['cause'] === 'object' ? o['cause'] : {}) as Record<string, unknown>;
    const code = identifier(body?.['code']) ?? identifier(o['code']) ?? identifier(cause['code']);
    const type = identifier(body?.['type']) ?? identifier(o['type']);
    const hay = `${code ?? ''} ${type ?? ''} ${message}`;
    const name = typeof o['name'] === 'string' && o['name'] !== 'Error' && NAME.test(o['name']) ? o['name'] : null;
    return {
      name,
      code,
      type,
      status: status ?? ttsStatus(message),
      known: KNOWN_MESSAGES.find(([re]) => re.test(hay))?.[1] ?? null,
    };
  } catch {
    return none;
  }
}

/** One line: `code x · type y · status 401 · API key refused`, only what is known; else « unknown error ». */
export function errorFactsText(error: unknown): string {
  const f = errorFacts(error);
  const parts = [
    f.name,
    f.code && `code ${f.code}`,
    f.type && `type ${f.type}`,
    f.status !== null && `status ${f.status}`,
    f.known,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : 'unknown error';
}

/** The facts as event metadata (errorName, code, type, status, known), null fields left out. */
export function errorFactsMetadata(error: unknown): Record<string, string | number> {
  const { name, ...rest } = errorFacts(error);
  return Object.fromEntries(Object.entries({ errorName: name, ...rest }).filter(([, v]) => v !== null)) as Record<string, string | number>;
}
