/**
 * Récupère la config tenant depuis `/api/agent/config` côté web.
 *
 * Le routing tenant dépend de l'origine de la session :
 *   - SIP Twilio  → `?phone=<numéro composé>` → tenant via phone_numbers
 *   - Web LiveTest → `?userId=<auth.user.id>` → tenant direct
 *   - Unknown      → pas de query param → fallback resolveDefaultTenant
 *
 * Failure-open : si l'API est down ou retourne une erreur, on retombe sur
 * `defaultConfig()` — un agent NEUTRE qui prend un message, sans aucun tool
 * (src/fallback-persona.ts) — et on le signale (`config_fallback_used`,
 * alerte admin côté web). Jamais la persona d'une autre entreprise.
 */

import { REALTIME_CONFIG } from '../config.js';
import { isCallStartLanguage, type CallStartLanguage } from 'tamara-voice/catalogue';

import {
  CONFIG_FETCH_TIMEOUT_MS,
  DEFAULT_NOISE_REDUCTION_LEVEL,
} from './constants.js';
import type {
  AgentFeatures,
  BusinessConfig,
  BusinessWeekDay,
  CalendarPlace,
  FetchedConfig,
  SessionOrigin,
} from './types.js';
import {
  ConfigRefusedError,
  configFallbackLog,
  refusalFromResponse,
  refusalLanguageFromBody,
} from './config-refusal.js';
import { FALLBACK_GREETING, FALLBACK_INSTRUCTIONS } from './fallback-persona.js';
import { remoteLog } from './remote-log.js';
import { webGet } from './web-api.js';
import { parseClientProfile } from './client-profile.js';
import { DEFAULT_TIME_ZONE, validTimeZone } from './per-call-context.js';
import { clientAgentField } from './brain-mode.js';
import { connectorRouteField } from './client-agent-reach.js';
import { voiceTestConfigParam, type VoiceTestSession } from './voice-test.js';

/**
 * Permissif par défaut — si le fetch échoue ou si l'admin n'a pas encore
 * configuré la matrice plan_features, le tenant garde toutes les
 * capacités au lieu de se retrouver muet (failure-open).
 *
 * C'est volontaire : un trial qui perd silencieusement ses tools serait
 * dur à diagnostiquer (l'utilisateur appelle, l'agent ne sait pas faire
 * de RDV, mais aucune erreur explicite). Mieux vaut tout ouvrir et
 * laisser le tenant désactiver explicitement via /admin si besoin.
 */
export const DEFAULT_FEATURES: AgentFeatures = {
  calendar: true,
  crm: true,
  whatsapp_confirm: true,
  whatsapp_recap: true,
};

/** No tool on a fallback call: we couldn't load which tenant this is. */
export const FALLBACK_FEATURES: AgentFeatures = {
  calendar: false,
  crm: false,
  whatsapp_confirm: false,
  whatsapp_recap: false,
};

/** Why the fallback was used (event metadata `code`, the alert's dedup key). */
export type FallbackCode = 'app_url_unset' | 'fetch_failed' | `http_${number}` | 'missing_instructions';

/**
 * Config used when `/api/agent/config` can't be loaded: the neutral
 * message-taking agent, no tool, no transfer.
 */
export function defaultConfig(): FetchedConfig {
  return {
    instructions: FALLBACK_INSTRUCTIONS,
    greetingInstructions: FALLBACK_GREETING,
    agentName: '',
    model: REALTIME_CONFIG.model,
    voice: REALTIME_CONFIG.voice,
    speed: REALTIME_CONFIG.speed,
    maxResponseTokens: 220,
    noiseReductionLevel: DEFAULT_NOISE_REDUCTION_LEVEL,
    greetingFallbackTemplate: '',
    features: FALLBACK_FEATURES,
    transferNumber: '',
    ordersEnabled: false,
  };
}

/**
 * True when `cfg` is the neutral fallback (not a tenant's config). The
 * entrypoint then skips everything keyed on the dialed number that would
 * speak as the tenant, e.g. the pre-rendered opener (src/greeting-player.ts).
 */
export function isFallbackConfig(cfg: Pick<FetchedConfig, 'instructions'>): boolean {
  return cfg.instructions === FALLBACK_INSTRUCTIONS;
}

/**
 * `{ primaryLanguage }` when the web served a language a call can start in
 * (tamara-voice CALL_START_LANGUAGES: the one set the web's language select
 * offers), `{}` otherwise (absent, null, unknown code): the key is then
 * absent, as it always was.
 */
/**
 * The realtime model the web asked for, or the configured default when it
 * sent none usable. An empty / blank string or a non-string is NOT a model:
 * since LiveKit Agents 1.12 the plugins fall back with `??` (was `||`), so a
 * "" would reach the provider as is and the call would get no model (silence).
 */
export function realtimeModelField(raw: unknown): string {
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : REALTIME_CONFIG.model;
}

/**
 * The engine named by the payload: 'gemini', 'xai' and (#671) 'openai_live'
 * (OpenAI GPT-Live; the web sends it only behind its own switch) exactly as
 * written; anything else (absent, 'openai', unknown) → 'openai'.
 */
export function realtimeProviderField(raw: unknown): NonNullable<FetchedConfig['realtimeProvider']> {
  return raw === 'gemini' || raw === 'xai' || raw === 'openai_live' ? raw : 'openai';
}

export function primaryLanguageField(raw: unknown): { primaryLanguage?: CallStartLanguage } {
  return isCallStartLanguage(raw) ? { primaryLanguage: raw } : {};
}

/**
 * `{ callLanguages }`: every language the call may use, when the web served a
 * list made ONLY of languages a call can start in. Anything else (absent, not
 * a list, empty, one unknown code) → `{}`: a partial list would point the
 * transcription away from a language the caller may speak. Never throws.
 */
export function callLanguagesField(raw: unknown): { callLanguages?: CallStartLanguage[] } {
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every(isCallStartLanguage)) return {};
  return { callLanguages: [...new Set(raw as CallStartLanguage[])] };
}

/**
 * `{ timeZone }` when the web served a zone Intl accepts (its canonical
 * name), `{}` otherwise: absent → no key at all, i.e. exactly today's config
 * (Asia/Jerusalem). An invalid value logs one line (the value is an admin
 * setting, not a secret) and falls back the same way. Never throws.
 */
export function timeZoneField(raw: unknown): { timeZone?: string } {
  if (raw === undefined || raw === null) return {};
  const zone = validTimeZone(raw);
  if (!zone) {
    console.warn(`[config] timeZone ignored (not an IANA zone): ${JSON.stringify(String(raw).slice(0, 64))} → ${DEFAULT_TIME_ZONE}`);
    return {};
  }
  return { timeZone: zone };
}

const isOutbound = (o: SessionOrigin) => o.kind === 'campaign' || o.kind === 'outbound_test';

/**
 * The fallback, reported loudly (stdout always; /api/events → admin alert
 * when reachable). Inbound: the neutral message-taking agent. Outbound: we
 * placed the call and have no script → refused (dropped before speaking).
 */
async function fallback(origin: SessionOrigin, code: FallbackCode, detail: string): Promise<FetchedConfig> {
  const outbound = isOutbound(origin);
  await remoteLog(
    'agent',
    'config_fallback_used',
    outbound
      ? `Outbound config unavailable (${detail}): the call is dropped before speaking.`
      : `Tenant config unavailable (${detail}): the call runs on the neutral message-taking fallback, no tools.`,
    'error',
    { code, outbound },
  );
  if (outbound) throw new ConfigRefusedError('config_unavailable');
  return defaultConfig();
}

/** `{ business }` when the payload's value is an object with a `centres`
 *  array, else `{}` (no key). Pure, exported for tests. */
export function businessField(v: unknown): { business?: BusinessConfig } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  if (!Array.isArray((v as Record<string, unknown>)['centres'])) return {};
  return { business: v as BusinessConfig };
}

const WEEK_DAYS: readonly BusinessWeekDay[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const HH_MM = /^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** One `calendarPlaces` entry, normalized to exactly the contract's fields,
 *  or null when its shape is not the contract's. */
function parseCalendarPlace(v: unknown): CalendarPlace | null {
  if (!isPlainObject(v)) return null;
  const { id, name, hours } = v;
  if (typeof id !== 'string' || !id.trim()) return null;
  if (typeof name !== 'string' || !name.trim()) return null;
  // `hours: null` is valid: the web serves it for a place whose hours are
  // invalid; the place's name stays usable for the calendar.
  if (hours === null) return { id: id.trim(), name: name.trim(), hours: null };
  if (!isPlainObject(hours)) return null;
  const out = {} as NonNullable<CalendarPlace['hours']>;
  for (const day of WEEK_DAYS) {
    const d = hours[day];
    if (!isPlainObject(d)) return null;
    const { open, openTime, closeTime } = d;
    if (typeof open !== 'boolean') return null;
    if (typeof openTime !== 'string' || !HH_MM.test(openTime)) return null;
    if (typeof closeTime !== 'string' || !HH_MM.test(closeTime)) return null;
    out[day] = { open, openTime, closeTime };
  }
  return { id: id.trim(), name: name.trim(), hours: out };
}

/**
 * The session config's `calendarPlaces`, validated. Pure, never throws.
 * An entry with `hours: null` is valid (the web's marker for invalid hours).
 * All or nothing otherwise: one malformed entry → [] (dropping one place of two would
 * make the booking tools silently default to the other one). Anything that
 * is not an array → [] (today's behaviour: no place).
 */
export function parseCalendarPlaces(v: unknown): CalendarPlace[] {
  try {
    if (!Array.isArray(v)) return [];
    const places: CalendarPlace[] = [];
    for (const entry of v) {
      const place = parseCalendarPlace(entry);
      if (!place) return [];
      places.push(place);
    }
    return places;
  } catch {
    return [];
  }
}

/** `{ calendarPlaces }` when the payload holds at least one valid place,
 *  else `{}` (no key: exactly today's cfg). Pure, exported for tests. */
export function calendarPlacesField(v: unknown): { calendarPlaces?: CalendarPlace[] } {
  const places = parseCalendarPlaces(v);
  return places.length > 0 ? { calendarPlaces: places } : {};
}

/** `message` with the request path's query string removed wherever it appears. */
function withoutQuery(message: string, path: string): string {
  const q = path.indexOf('?');
  if (q < 0) return message;
  return message.split(path.slice(q)).join('');
}

/**
 * A test microphone session only (src/voice-test.ts): `&voiceTest=<base64url>`
 * for the web's session-config, which re-validates and applies it. Empty for
 * any other call, so their requests stay byte-identical.
 */
function webVoiceTestSuffix(voiceTest: VoiceTestSession | null | undefined): string {
  const param = voiceTestConfigParam(voiceTest);
  return param ? `&voiceTest=${param}` : '';
}

/**
 * Fetch la config tenant en routing selon l'origine de la session.
 *
 * Timeout strict (5s par défaut). En cas d'échec à n'importe quel niveau
 * (network, parse, HTTP error) → fallback sur `defaultConfig()` + warn
 * console.
 */
export async function fetchConfig(
  origin: SessionOrigin,
  opts: { caller?: string; voiceTest?: VoiceTestSession | null } = {},
): Promise<FetchedConfig> {
  if (!process.env['APP_URL']) {
    console.warn('[config] APP_URL not set, using the neutral fallback');
    return fallback(origin, 'app_url_unset', 'APP_URL not set');
  }

  // Set once the request path is built: error messages that quote the URL
  // (e.g. "Failed to parse URL from …") are logged with the route only.
  let path = '';
  try {
    // Endpoint par origine. campaign/outbound_test ont un endpoint dédié
    // (instructions bâties depuis l'objectif/persona + variables du contact).
    // Le header x-internal-secret est posé par webGet pour tous.
    path =
      origin.kind === 'sip'
        ? `/api/agent/config?phone=${encodeURIComponent(origin.calledNumber)}${
            opts.caller ? `&caller=${encodeURIComponent(opts.caller)}` : ''
          }`
        : origin.kind === 'web'
          ? `/api/agent/config?userId=${encodeURIComponent(origin.userId)}${webVoiceTestSuffix(opts.voiceTest)}`
          : origin.kind === 'call_me'
            ? `/api/agent/config?userId=${encodeURIComponent(origin.userId)}`
          : origin.kind === 'campaign'
            ? `/api/agent/campaign-config?campaignId=${encodeURIComponent(origin.campaignId)}&contactId=${encodeURIComponent(origin.contactId)}`
            : origin.kind === 'outbound_test'
              ? `/api/agent/outbound-test-config?agentId=${encodeURIComponent(origin.agentId)}`
              : `/api/agent/config`;

    const res = await webGet(path, { timeoutMs: CONFIG_FETCH_TIMEOUT_MS });
    if (!res.ok) {
      const body: unknown = await res.json().catch(() => null);
      const refusal = refusalFromResponse(res.status, body);
      if (refusal) throw new ConfigRefusedError(refusal, refusalLanguageFromBody(body));
      const log = configFallbackLog(res.status, path);
      if (log.level === 'error') console.error(log.message);
      else console.warn(log.message);
      return fallback(origin, `http_${res.status}`, `HTTP ${res.status}`);
    }
    const data = (await res.json()) as Partial<FetchedConfig>;
    // A 200 without instructions is not a tenant config: never fill it in
    // with a persona of our own.
    if (typeof data.instructions !== 'string' || !data.instructions.trim()) {
      return fallback(origin, 'missing_instructions', '200 without instructions');
    }

    return {
      instructions: data.instructions,
      greetingInstructions: data.greetingInstructions ?? '',
      agentName: typeof data.agentName === 'string' ? data.agentName : '',
      realtimeProvider: realtimeProviderField(data.realtimeProvider),
      voiceProfile: data.voiceProfile,
      // Stored voice (v1 or v2), read only; absent in the payload -> no key (today's config).
      ...(data.voiceConfig !== undefined ? { voiceConfig: data.voiceConfig } : {}),
      clientProfile: parseClientProfile(data.clientProfile),
      transferNumber: typeof data.transferNumber === 'string' ? data.transferNumber : '',
      model: realtimeModelField(data.model),
      voice: data.voice ?? REALTIME_CONFIG.voice,
      speed: data.speed ?? REALTIME_CONFIG.speed,
      maxResponseTokens: data.maxResponseTokens ?? 220,
      greetingFallbackTemplate:
        typeof data.greetingFallbackTemplate === 'string'
          ? data.greetingFallbackTemplate
          : '',
      // Slider 1-10. Si /api/agent/config n'a pas encore le champ (DB
      // pas migrée ou ancien deploy), fallback sur DEFAULT_NOISE_REDUCTION_LEVEL.
      noiseReductionLevel:
        typeof data.noiseReductionLevel === 'number'
          ? Math.min(
              10,
              Math.max(1, Math.round(data.noiseReductionLevel)),
            )
          : DEFAULT_NOISE_REDUCTION_LEVEL,
      // Si le web n'a pas (encore) déployé le champ features, on ouvre
      // tout par défaut (mode legacy = plan premium implicite).
      features: data.features ?? DEFAULT_FEATURES,
      // Prise de commandes : opt-in, false si absent (ancien deploy web).
      ordersEnabled: data.ordersEnabled === true,
      // The owner gets the call recap: only a literal true is kept; absent /
      // anything else → no key (= false, src/owner-channel.ts).
      ...(data.hasOwnerChannel === true ? { hasOwnerChannel: true } : {}),
      // The owner recap line can be delivered (web, same function as the
      // recap sender): kept only as a boolean; absent / anything else → no
      // key (today's config; the tools then read hasOwnerChannel).
      ...(typeof (data as Record<string, unknown>)['canDeliverOwnerRecap'] === 'boolean'
        ? { canDeliverOwnerRecap: (data as Record<string, unknown>)['canDeliverOwnerRecap'] as boolean }
        : {}),
      // A2b: the caller is the account's owner / an admin. Only a literal
      // true is kept; absent / anything else → no key (= false: the neutral
      // refusal message, src/refusal-message.ts).
      ...((data as Record<string, unknown>)['callerIsAccountStaff'] === true ? { callerIsAccountStaff: true } : {}),
      // BYO-agent : uniquement si le web renvoie une URL exploitable. Une
      // valeur douteuse doit laisser le tenant en mode persona plutôt que
      // de router les tours vers le vide.
      ...(typeof data.agentWebhook?.url === 'string' &&
      data.agentWebhook.url.startsWith('http')
        ? { agentWebhook: data.agentWebhook }
        : {}),
      // T5c: the customer's agent, strictly parsed; invalid → absent (one
      // log line with the reason, never the url or the secret). Absent from
      // the payload → no key at all (today's config, unchanged).
      ...clientAgentField((data as Record<string, unknown>)['clientAgent']),
      // The business tools' data. Strictly inert until the web serves it: copied only when it is an
      // object with a `centres` array; otherwise no key at all (today's cfg).
      ...businessField((data as Record<string, unknown>)['business']),
      // The booking tools' places (G1): served only for accounts with places,
      // behind the web's BOOKING_HOURS switch. Validated; malformed or absent
      // → no key at all (today's cfg). Never feeds the business tools.
      ...calendarPlacesField((data as Record<string, unknown>)['calendarPlaces']),
      // Connectors B3: opaque token, served on connector routes only; echoed
      // unchanged in /api/calls/end. Non-string → absent. Never logged.
      ...connectorRouteField((data as Record<string, unknown>)['connectorRoute']),
      // The account's primary language (agent_configs.primary_language).
      // It was never copied, so every reader fell back to its own default.
      // Only a supported code is kept; absent or anything else → no key at
      // all, i.e. exactly today's config.
      ...primaryLanguageField(data.primaryLanguage),
      // Every language the call may use; absent / invalid → no key at all.
      ...callLanguagesField((data as Record<string, unknown>)['callLanguages']),
      // The account's time zone (users.time_zone), served only when set.
      // Absent / invalid → no key at all: Asia/Jerusalem, today's behaviour.
      ...timeZoneField((data as Record<string, unknown>)['timeZone']),
      // exactOptionalPropertyTypes refuse 'undefined' explicite ; on
      // omet la clé si vide pour ne pas planter le typing.
      ...(data.perCallContextTemplate !== undefined
        ? { perCallContextTemplate: data.perCallContextTemplate }
        : {}),
    };
  } catch (e) {
    if (e instanceof ConfigRefusedError) throw e;
    // Never the query string (phone / caller numbers, userId, voiceTest).
    const message = withoutQuery(String((e as Error)?.message ?? e), path);
    console.warn(`[config] fetch failed (${message}), using the neutral fallback`);
    return fallback(origin, 'fetch_failed', `fetch failed: ${message.slice(0, 120)}`);
  }
}
