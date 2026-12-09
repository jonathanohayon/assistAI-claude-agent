/**
 * An upstream text excerpt made safe for a log line (or for an Error message
 * that ends up in one).
 *
 * Secrets: the worker's existing scrub (`scrubSecrets`, provider-refusal.ts):
 * bearer / authorization values, `key=` / `token:` pairs, `sk-` / `xai-` /
 * `AIza` keys, JWTs and any opaque run of 32+ key characters (which covers
 * `AC…` account SIDs and long hex / base64 tokens).
 * Personal data: e-mail addresses and phone numbers (E.164 or local form,
 * any 7+ digit run with spaces / dashes / dots / brackets; an ISO date or a
 * clock time alone is not a phone) are masked.
 * Whitespace is collapsed and the result capped. Pure, never throws.
 */

import { scrubSecrets } from './provider-refusal.js';
import { looksLikePhone } from './tool-log.js';

export const LOG_EXCERPT_MAX = 200;
/** Raw text read before scrubbing: far above the cap, so the cut never splits what is kept. */
const RAW_READ_MAX = 4000;

const EMAIL_IN_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/g;
// A run starting with a digit or "+", made of digits and phone separators,
// ending with a digit. Only runs with 7+ digits are masked (looksLikePhone).
const PHONE_CANDIDATE = /\+?\d[\d\s().-]{5,}\d/g;

export function maskPersonalData(text: string): string {
  return text
    .replace(EMAIL_IN_TEXT, '[email]')
    .replace(PHONE_CANDIDATE, (m) => (looksLikePhone(m) ? '[phone]' : m));
}

export function scrubLogExcerpt(text: string, max: number = LOG_EXCERPT_MAX): string {
  try {
    const one = maskPersonalData(scrubSecrets(String(text).slice(0, RAW_READ_MAX)))
      .replace(/\s+/g, ' ')
      .trim();
    return one.length > max ? `${one.slice(0, max - 1)}…` : one;
  } catch {
    return '[unreadable]';
  }
}
