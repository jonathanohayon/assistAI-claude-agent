/**
 * When the web refuses to serve a config, the call must END, not fall back to
 * the compiled default persona. Before this, any non-200 from
 * /api/agent/config, including 403 trial_exhausted, answered the caller as the
 * historical "Tamara/Prestige" agent, so the trial gate never cut anything.
 *
 * Only these two explicit refusals hang up. Any other inbound failure (5xx,
 * timeout, garbled body) runs the neutral message-taking fallback: an outage
 * on our side must not drop calls (src/config-fetcher.ts).
 */
import { REFUSAL_LANGUAGES, type RefusalLanguage } from './refusal-message.js';

/**
 * `config_unavailable`: an OUTBOUND call (campaign / outbound test) whose
 * config couldn't be loaded — we placed the call, so there is no caller to
 * take a message from: drop it before speaking (src/config-fetcher.ts).
 */
export type ConfigRefusal = 'unknown_number' | 'trial_exhausted' | 'config_unavailable';

/**
 * The language of the refusal message when the web did not say (an older web
 * without the field) or said something we have no recording for. Every
 * number sold today is an Israeli line.
 */
export const REFUSAL_FALLBACK_LANGUAGE: RefusalLanguage = 'he';

/**
 * The account's primary CALL language carried by a trial_exhausted 403
 * (`{"error":"trial_exhausted","language":"he"}`): fr / en / he, anything
 * else (missing, "de", garbage) → REFUSAL_FALLBACK_LANGUAGE.
 */
export function refusalLanguageFromBody(body: unknown): RefusalLanguage {
  const raw = body && typeof body === 'object' ? (body as { language?: unknown }).language : undefined;
  const code = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return (REFUSAL_LANGUAGES as readonly string[]).includes(code)
    ? (code as RefusalLanguage)
    : REFUSAL_FALLBACK_LANGUAGE;
}

export function refusalFromResponse(
  status: number,
  body: unknown,
): ConfigRefusal | null {
  const error =
    body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  if (status === 404 && error === 'unknown_number') return 'unknown_number';
  if (status === 403 && error === 'trial_exhausted') return 'trial_exhausted';
  return null;
}

/**
 * Thrown by fetchConfig; caught in the entrypoint, which hangs up (after the
 * neutral recorded message on a trial_exhausted, src/config-refusal-play.ts).
 * `language` is the message's language; it only matters for trial_exhausted.
 */
export class ConfigRefusedError extends Error {
  constructor(
    readonly reason: ConfigRefusal,
    readonly language: RefusalLanguage = REFUSAL_FALLBACK_LANGUAGE,
  ) {
    super(`config refused: ${reason}`);
    this.name = 'ConfigRefusedError';
  }
}

/**
 * Log line for a config fetch that fell back to the defaults. A 401 means the
 * worker's INTERNAL_SECRET does not match the web's: every call would then
 * silently run on the default persona and tools. It is logged as an error with
 * a fixed tag so it is greppable in Railway logs (remoteLog cannot report it:
 * /api/events uses the same secret). Never includes a secret value.
 */
export function configFallbackLog(
  status: number,
  path: string,
): { level: 'error' | 'warn'; message: string } {
  const route = path.split('?')[0];
  if (status === 401 || status === 403) {
    return {
      level: 'error',
      message:
        `[config_auth_failed] ${route} → ${status}: INTERNAL_SECRET mismatch between worker and web? ` +
        'Calls are running on the neutral fallback (no tools) until it is fixed.',
    };
  }
  return { level: 'warn', message: `[config] ${route} → ${status}, using the neutral fallback` };
}
