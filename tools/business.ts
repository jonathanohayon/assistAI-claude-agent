/**
 * Tools structurés depuis `agent_configs.business` (jsonb tenant).
 * Remplace `tools/knowledge.ts` (one-tool-per-business legacy).
 *
 * Expose 5 tools fixes au LLM :
 *   - list_centres()                              → liste centres (noms) + adresses
 *   - get_centre_info(centreId)                   → adresse + résumé hebdo
 *   - get_opening_hours(centreId, day?|isoDate?)  → horaires d'un jour
 *   - list_services(centreId?)                    → services dispo
 *   - find_service(query, centreId?)              → recherche textuelle
 *
 * Les tools sont enregistrés SEULEMENT si la config business contient
 * au moins une donnée — sinon makeBusinessTools renvoie {} et le LLM
 * ne voit aucun tool business (évite hallucinations).
 */

import { llm } from '@livekit/agents';
import { z } from 'zod';

import { logToolCall } from '../src/tool-log.js';
import type { BusinessConfig, BusinessWeekDay } from '../src/types.js';

// Anonymous tool keyed by its model-visible name (agents >= 1.9: a map of
// AnonFunctionTool, since llm.Tool now requires an id).
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tool params differ per tool
type Tool = llm.AnonFunctionTool<any, any, any>;

// Types dérivés de la source de vérité `src/types.ts` (D3 : les interfaces
// locales dupliquées ont été supprimées — knowledge.ts importait déjà
// ses types depuis src/types.ts).
type WeekDay = BusinessWeekDay;
type BusinessCentre = BusinessConfig['centres'][number];
type BusinessService = BusinessConfig['services'][number];

const DAY_LABELS_FR: Record<WeekDay, string> = {
  sun: 'dimanche',
  mon: 'lundi',
  tue: 'mardi',
  wed: 'mercredi',
  thu: 'jeudi',
  fri: 'vendredi',
  sat: 'samedi',
};

const ORDERED_DAYS: WeekDay[] = [
  'sun',
  'mon',
  'tue',
  'wed',
  'thu',
  'fri',
  'sat',
];

// "YYYY-MM-DD" → WeekDay code. Asia/Jerusalem n'a pas d'impact ici car
// on parse le ISO comme un jour calendaire pur (la date string suffit).
const isoDateToWeekDay = (iso: string): WeekDay | null => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  // getUTCDay : 0=Sunday, 1=Monday, …
  return ORDERED_DAYS[d.getUTCDay()] ?? null;
};

// What the model hears when a piece of data is missing. Tool texts are
// written in French today (no tool localises; the model answers in the
// caller's language), so these sentences are French too. None of them
// holds an id, a code or the word "undefined".
export const MISSING = {
  unknownCentre:
    'Je ne trouve pas ce lieu. Appelle list_centres pour voir les lieux disponibles.',
  address: "Je n'ai pas l'adresse de ce lieu.",
  addressInList: 'adresse non communiquée',
  hours: "Je n'ai pas les horaires de ce lieu.",
  dayHours: 'horaires non communiqués',
  serviceName: 'Prestation sans nom',
  duration: 'durée non communiquée',
  price: 'prix non communiqué',
  serviceWhere: 'lieu non communiqué',
  emptyQuery: 'Recherche vide : demande au client quelle prestation il cherche.',
} as const;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

const nonEmpty = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v : null;

/** The name the model hears and passes back for a centre: its own name, or a
 *  positional label for a centre without one. Never its id (#55: the model
 *  may read an id aloud, so the follow-up tools take the name). */
const centreLabel = (business: BusinessConfig, c: BusinessCentre): string =>
  nonEmpty(c.name) ?? `Lieu n°${business.centres.indexOf(c) + 1}`;

type DayState =
  | { kind: 'open'; openTime: string; closeTime: string }
  | { kind: 'closed' }
  | { kind: 'unknown' };

/** One day's hours. Only an explicit `open: false` is "closed": a missing or
 *  malformed day is "unknown", never spoken as closed. */
const dayState = (c: BusinessCentre, d: WeekDay): DayState => {
  const hours: unknown = c.hours;
  if (!isPlainObject(hours)) return { kind: 'unknown' };
  const dh = hours[d];
  if (!isPlainObject(dh)) return { kind: 'unknown' };
  if (dh['open'] === false) return { kind: 'closed' };
  const openTime = nonEmpty(dh['openTime']);
  const closeTime = nonEmpty(dh['closeTime']);
  if (dh['open'] === true && openTime && closeTime) return { kind: 'open', openTime, closeTime };
  return { kind: 'unknown' };
};

const hasHours = (c: BusinessCentre): boolean => isPlainObject(c.hours as unknown);

/** Weekly summary, or null when the centre has no usable hours at all. */
const formatCentreHoursSummary = (c: BusinessCentre): string | null => {
  if (!hasHours(c)) return null;
  const lines: string[] = [];
  for (const d of ORDERED_DAYS) {
    const st = dayState(c, d);
    if (st.kind === 'closed') lines.push(`${DAY_LABELS_FR[d]} : fermé`);
    else if (st.kind === 'open') lines.push(`${DAY_LABELS_FR[d]} : ${st.openTime}–${st.closeTime}`);
    else lines.push(`${DAY_LABELS_FR[d]} : ${MISSING.dayHours}`);
  }
  return lines.join(' · ');
};

/** Resolves what the model passed (a name, a positional label, or an id it
 *  still remembers) to a centre. An empty query resolves to nothing. */
const findCentre = (
  business: BusinessConfig,
  query: string | null | undefined,
): BusinessCentre | null => {
  const lower = (query ?? '').toLowerCase().trim();
  if (!lower) return null;
  const exact = business.centres.find((c) => c.id === query?.trim());
  if (exact) return exact;
  return (
    business.centres.find((c) => centreLabel(business, c).toLowerCase() === lower) ??
    business.centres.find((c) => (nonEmpty(c.name) ?? '').toLowerCase().includes(lower)) ??
    null
  );
};

const servicesForCentre = (
  business: BusinessConfig,
  centre: BusinessCentre | null,
): BusinessService[] => {
  if (!centre) return business.services;
  return business.services.filter(
    (s) =>
      s.centreIds === 'all' ||
      (Array.isArray(s.centreIds) && s.centreIds.includes(centre.id)),
  );
};

const formatService = (s: BusinessService, business: BusinessConfig): string => {
  // C3 : `Array.isArray` — centreIds peut manquer dans un payload partiel.
  // An id with no known centre is dropped, never spoken.
  const where =
    s.centreIds === 'all'
      ? 'tous les centres'
      : (Array.isArray(s.centreIds) ? s.centreIds : [])
          .map((id) => business.centres.find((c) => c.id === id))
          .filter((c): c is BusinessCentre => !!c)
          .map((c) => centreLabel(business, c))
          .join(', ');
  const name = nonEmpty(s.name) ?? MISSING.serviceName;
  const duration =
    typeof s.durationMinutes === 'number' && Number.isFinite(s.durationMinutes) && s.durationMinutes > 0
      ? `${s.durationMinutes} min`
      : MISSING.duration;
  const price =
    typeof s.priceILS === 'number' && Number.isFinite(s.priceILS) && s.priceILS >= 0
      ? `${s.priceILS} ₪`
      : MISSING.price;
  const description = nonEmpty(s.description);
  return `${name} — ${duration}, ${price} (${where ? `dispo à ${where}` : MISSING.serviceWhere})${description ? ` — ${description}` : ''}`;
};

export function makeBusinessTools(
  rawBusiness?: BusinessConfig,
): Record<string, Tool> {
  if (!rawBusiness) return {};
  // C3 : lectures défensives — /api/agent/config peut renvoyer un payload
  // partiel (migration en cours, ancien deploy web, champ jsonb incomplet).
  // On normalise UNE fois ici pour qu'aucun accès propriété ne puisse
  // throw à l'intérieur de entry(). Entries that are not objects are dropped.
  const business: BusinessConfig = {
    ...rawBusiness,
    identity: rawBusiness.identity ?? { name: '', tagline: '', email: '' },
    centres: (Array.isArray(rawBusiness.centres) ? rawBusiness.centres : []).filter(isPlainObject),
    services: (Array.isArray(rawBusiness.services) ? rawBusiness.services : []).filter(isPlainObject),
  };
  const hasCentres = business.centres.length > 0;
  const hasServices = business.services.length > 0;
  if (!hasCentres && !hasServices) return {};

  const tools: Record<string, Tool> = {};

  if (hasCentres) {
    tools['list_centres'] = llm.tool({
      description:
        "Liste tous les centres du business du tenant avec leurs noms et adresses. Appelle ce tool pour aiguiller le client vers le bon centre ou avant d'appeler get_centre_info / get_opening_hours (passe-leur le nom du centre tel que ce tool le donne).",
      parameters: z.object({}),
      execute: async () => {
        logToolCall('list_centres', {});
        const lines = business.centres.map(
          (c, i) =>
            `${i + 1}. ${centreLabel(business, c)} — ${nonEmpty(c.address) ?? MISSING.addressInList}`,
        );
        return `Centres disponibles :\n${lines.join('\n')}`;
      },
    });

    tools['get_centre_info'] = llm.tool({
      description:
        "Renvoie l'adresse complète + résumé des horaires hebdo d'un centre. Passe le nom du centre tel que list_centres le donne (match insensible à la casse).",
      parameters: z.object({
        centreId: z
          .string()
          .describe('Le nom du centre, tel que list_centres le donne.'),
      }),
      execute: async ({ centreId }) => {
        logToolCall('get_centre_info', { centreId });
        const c = findCentre(business, centreId);
        if (!c) return MISSING.unknownCentre;
        const address = nonEmpty(c.address);
        const addrLine = address ? `Adresse : ${address}.` : MISSING.address;
        const hours = formatCentreHoursSummary(c);
        return [
          `Centre ${centreLabel(business, c)}.`,
          addrLine,
          hours ? `Horaires : ${hours}` : MISSING.hours,
        ].join('\n');
      },
    });

    tools['get_opening_hours'] = llm.tool({
      description:
        "Renvoie les horaires d'un centre pour UN JOUR donné. Tu peux passer soit un day code (mon/tue/wed/thu/fri/sat/sun), soit un isoDate au format YYYY-MM-DD (le tool calcule le jour de la semaine). Si rien n'est fourni → renvoie tous les jours.",
      parameters: z.object({
        centreId: z.string().describe('Le nom du centre, tel que list_centres le donne.'),
        day: z
          .enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'])
          .nullish()
          .describe("Code jour de la semaine (3 lettres)."),
        isoDate: z
          .string()
          .nullish()
          .describe(
            "Date YYYY-MM-DD (ex: 2026-06-03). Si fourni, le tool en déduit le jour de la semaine.",
          ),
      }),
      execute: async ({ centreId, day, isoDate }) => {
        logToolCall('get_opening_hours', { centreId, day, isoDate });
        const c = findCentre(business, centreId);
        if (!c) return MISSING.unknownCentre;
        const label = centreLabel(business, c);
        let resolvedDay: WeekDay | null = (day as WeekDay) ?? null;
        if (!resolvedDay && isoDate) resolvedDay = isoDateToWeekDay(isoDate);
        if (!resolvedDay) {
          // Pas de jour → renvoie tout le hebdo
          const summary = formatCentreHoursSummary(c);
          return summary ? `Horaires de ${label} :\n${summary}` : MISSING.hours;
        }
        const st = dayState(c, resolvedDay);
        if (st.kind === 'unknown') {
          return `Je n'ai pas les horaires de ${label} pour le ${DAY_LABELS_FR[resolvedDay]}${isoDate ? ` (date demandée : ${isoDate})` : ''}.`;
        }
        if (st.kind === 'closed') {
          return `${label} est FERMÉ le ${DAY_LABELS_FR[resolvedDay]}${isoDate ? ` (date demandée : ${isoDate})` : ''}.`;
        }
        return `${label} est OUVERT le ${DAY_LABELS_FR[resolvedDay]}${isoDate ? ` (${isoDate})` : ''} de ${st.openTime} à ${st.closeTime}.`;
      },
    });
  }

  if (hasServices) {
    tools['list_services'] = llm.tool({
      description:
        "Liste les prestations dispo (nom, durée, prix). Tu peux filtrer par centre via centreId (le nom du centre), sinon tout le catalogue est renvoyé. Utilise ce tool quand le client demande 'qu'est-ce que vous proposez', 'quels services', etc.",
      parameters: z.object({
        centreId: z
          .string()
          .nullish()
          .describe('Optionnel — le nom du centre, filtre les services dispo à ce centre.'),
      }),
      execute: async ({ centreId }) => {
        logToolCall('list_services', { centreId });
        const filtered = !!centreId?.trim();
        const centre = filtered ? findCentre(business, centreId) : null;
        if (filtered && !centre) return MISSING.unknownCentre;
        const matched = servicesForCentre(business, centre);
        if (matched.length === 0) {
          return centre
            ? `Aucune prestation disponible pour ce centre.`
            : `Aucune prestation définie.`;
        }
        const lines = matched.map(
          (s, i) => `${i + 1}. ${formatService(s, business)}`,
        );
        return `Prestations disponibles${centre ? ` (centre ${centreLabel(business, centre)})` : ''} :\n${lines.join('\n')}`;
      },
    });

    tools['find_service'] = llm.tool({
      description:
        "Recherche textuelle floue dans les noms et descriptions des prestations. Use case : le client nomme ce qu'il veut, tu cherches la prestation correspondante pour confirmer prix/durée avant de proposer.",
      parameters: z.object({
        query: z.string().describe("Texte de recherche (insensible à la casse, partial match)."),
        centreId: z
          .string()
          .nullish()
          .describe('Optionnel — le nom du centre, restreint la recherche à ce centre.'),
      }),
      execute: async ({ query, centreId }) => {
        logToolCall('find_service', { query, centreId });
        const q = (query ?? '').toLowerCase().trim();
        if (!q) return MISSING.emptyQuery;
        const filtered = !!centreId?.trim();
        const centre = filtered ? findCentre(business, centreId) : null;
        if (filtered && !centre) return MISSING.unknownCentre;
        const pool = servicesForCentre(business, centre);
        // C3 : name/description peuvent manquer (payload partiel).
        const matches = pool.filter(
          (s) =>
            (nonEmpty(s.name) ?? '').toLowerCase().includes(q) ||
            (nonEmpty(s.description) ?? '').toLowerCase().includes(q),
        );
        if (matches.length === 0) {
          return `Aucune prestation ne matche "${query}"${centre ? ` au centre ${centreLabel(business, centre)}` : ''}. Appelle list_services pour voir tout le catalogue.`;
        }
        const lines = matches.map((s) => formatService(s, business));
        return `${matches.length} prestation(s) trouvée(s) pour "${query}" :\n${lines.join('\n')}`;
      },
    });
  }

  return tools;
}
