import assert from 'node:assert/strict';

import { makeBusinessTools, MISSING } from '../tools/business.js';
import type { BusinessConfig } from '../src/types.js';

// The five business tools must never let the model hear "undefined", an empty
// sentence, an id or a code when the account's data is incomplete. Mock data
// only. Tool texts are French (no tool localises), so are the expectations.

const realLog = console.log;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = async (biz: any, tool: string, args: unknown): Promise<string> => {
  const t = makeBusinessTools(biz as BusinessConfig)[tool];
  assert.ok(t, `${tool} is registered`);
  console.log = () => {};
  try {
    return (await t.execute(args as never, {} as never)) as string;
  } finally {
    console.log = realLog;
  }
};

const H = (o = '09:00', c = '18:00') => ({ open: true, openTime: o, closeTime: c });
const week = () => ({
  sun: H(), mon: H(), tue: H(), wed: H(), thu: H(),
  fri: { open: false, openTime: '09:00', closeTime: '13:00' },
  sat: { open: false, openTime: '00:00', closeTime: '00:00' },
});
const FULL = {
  identity: { name: 'Demo', tagline: '', email: '' },
  centres: [
    { id: 'ctr_north', name: 'North', address: '1 Demo Street', hours: week() },
    { id: 'ctr_south', name: 'South', address: '2 Demo Avenue', hours: week() },
  ],
  services: [
    { id: 'svc_a', name: 'Massage', durationMinutes: 60, priceILS: 300, centreIds: 'all', description: 'Relaxing' },
    { id: 'svc_b', name: 'Facial', durationMinutes: 30, priceILS: 200, centreIds: ['ctr_south'], description: '' },
  ],
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const clone = (): any => JSON.parse(JSON.stringify(FULL));

const WEEK =
  'dimanche : 09:00–18:00 · lundi : 09:00–18:00 · mardi : 09:00–18:00 · mercredi : 09:00–18:00 · jeudi : 09:00–18:00 · vendredi : fermé · samedi : fermé';

/** Every spoken output: non-empty, no "undefined"/"null"/"NaN", no id from
 *  the mock data, no code-shaped token. */
const assertSpeakable = (out: string, label: string) => {
  assert.equal(typeof out, 'string', label);
  assert.ok(out.trim().length > 0, `${label}: empty`);
  assert.doesNotMatch(out, /undefined|\bnull\b|NaN/, `${label}: ${out}`);
  assert.doesNotMatch(out, /\b(ctr|svc)_[a-z]+/, `${label}: id in ${out}`);
  // Tool names (list_centres, list_services) are instructions to the model,
  // documented in the tool descriptions: the only allowed snake_case tokens.
  const codes = (out.match(/[a-z]+_[a-z_]+/g) ?? []).filter(
    (t) => t !== 'list_centres' && t !== 'list_services',
  );
  assert.deepEqual(codes, [], `${label}: code-shaped token in ${out}`);
};

const cases: { label: string; biz: unknown; tool: string; args: unknown; want: string }[] = [];
const add = (label: string, biz: unknown, tool: string, args: unknown, want: string) =>
  cases.push({ label, biz, tool, args, want });

// Complete data: identical to the previous outputs, except that list_centres
// and get_centre_info no longer carry the centre id (the follow-up tools take
// the name, as the calendar places did in #55).
add('complete: list_centres', FULL, 'list_centres', {}, 'Centres disponibles :\n1. North — 1 Demo Street\n2. South — 2 Demo Avenue');
add('complete: get_centre_info', FULL, 'get_centre_info', { centreId: 'North' }, `Centre North.\nAdresse : 1 Demo Street.\nHoraires : ${WEEK}`);
add('complete: get_opening_hours open day', FULL, 'get_opening_hours', { centreId: 'North', day: 'mon' }, 'North est OUVERT le lundi de 09:00 à 18:00.');
add('complete: get_opening_hours closed day', FULL, 'get_opening_hours', { centreId: 'North', day: 'fri' }, 'North est FERMÉ le vendredi.');
add('complete: get_opening_hours closed isoDate', FULL, 'get_opening_hours', { centreId: 'north', isoDate: '2026-12-04' }, 'North est FERMÉ le vendredi (date demandée : 2026-12-04).');
add('complete: get_opening_hours isoDate', FULL, 'get_opening_hours', { centreId: 'North', isoDate: '2026-12-01' }, 'North est OUVERT le mardi (2026-12-01) de 09:00 à 18:00.');
add('complete: get_opening_hours whole week', FULL, 'get_opening_hours', { centreId: 'North' }, `Horaires de North :\n${WEEK}`);
add('complete: list_services', FULL, 'list_services', {}, 'Prestations disponibles :\n1. Massage — 60 min, 300 ₪ (dispo à tous les centres) — Relaxing\n2. Facial — 30 min, 200 ₪ (dispo à South)');
add('complete: list_services by centre', FULL, 'list_services', { centreId: 'South' }, 'Prestations disponibles (centre South) :\n1. Massage — 60 min, 300 ₪ (dispo à tous les centres) — Relaxing\n2. Facial — 30 min, 200 ₪ (dispo à South)');
add('complete: find_service', FULL, 'find_service', { query: 'massage' }, '1 prestation(s) trouvée(s) pour "massage" :\nMassage — 60 min, 300 ₪ (dispo à tous les centres) — Relaxing');
add('complete: find_service no match at centre', FULL, 'find_service', { query: 'zzz', centreId: 'South' }, 'Aucune prestation ne matche "zzz" au centre South. Appelle list_services pour voir tout le catalogue.');
add('complete: find_service no match', FULL, 'find_service', { query: 'pedicure' }, 'Aucune prestation ne matche "pedicure". Appelle list_services pour voir tout le catalogue.');
add('complete: an id still resolves (older prompts)', FULL, 'get_opening_hours', { centreId: 'ctr_north', day: 'mon' }, 'North est OUVERT le lundi de 09:00 à 18:00.');

// No address (empty string and absent key).
const noAddr = clone();
noAddr.centres[0].address = '';
delete noAddr.centres[1].address;
add('no address: list_centres', noAddr, 'list_centres', {}, 'Centres disponibles :\n1. North — adresse non communiquée\n2. South — adresse non communiquée');
add('no address (empty): get_centre_info', noAddr, 'get_centre_info', { centreId: 'North' }, `Centre North.\n${MISSING.address}\nHoraires : ${WEEK}`);
add('no address (absent): get_centre_info', noAddr, 'get_centre_info', { centreId: 'South' }, `Centre South.\n${MISSING.address}\nHoraires : ${WEEK}`);

// Empty / absent centre name: a positional label, never the id.
const noName = clone();
noName.centres[0].name = '';
delete noName.centres[1].name;
add('no name: list_centres', noName, 'list_centres', {}, 'Centres disponibles :\n1. Lieu n°1 — 1 Demo Street\n2. Lieu n°2 — 2 Demo Avenue');
add('no name: get_centre_info by label', noName, 'get_centre_info', { centreId: 'Lieu n°1' }, `Centre Lieu n°1.\nAdresse : 1 Demo Street.\nHoraires : ${WEEK}`);
add('no name: get_opening_hours by label', noName, 'get_opening_hours', { centreId: 'lieu n°2', day: 'mon' }, 'Lieu n°2 est OUVERT le lundi de 09:00 à 18:00.');
add('no name: list_services by label', noName, 'list_services', { centreId: 'Lieu n°2' }, 'Prestations disponibles (centre Lieu n°2) :\n1. Massage — 60 min, 300 ₪ (dispo à tous les centres) — Relaxing\n2. Facial — 30 min, 200 ₪ (dispo à Lieu n°2)');

// Hours: null, malformed, a day missing, a day open without times.
const badHours = clone();
badHours.centres[0].hours = null;
badHours.centres[1].hours = 'garbage';
add('hours null: get_centre_info', badHours, 'get_centre_info', { centreId: 'North' }, `Centre North.\nAdresse : 1 Demo Street.\n${MISSING.hours}`);
add('hours null: get_opening_hours day', badHours, 'get_opening_hours', { centreId: 'North', day: 'mon' }, 'Je n\'ai pas les horaires de North pour le lundi.');
add('hours null: get_opening_hours isoDate', badHours, 'get_opening_hours', { centreId: 'North', isoDate: '2026-11-30' }, 'Je n\'ai pas les horaires de North pour le lundi (date demandée : 2026-11-30).');
add('hours malformed: get_opening_hours week', badHours, 'get_opening_hours', { centreId: 'South' }, MISSING.hours);
add('hours malformed: get_centre_info', badHours, 'get_centre_info', { centreId: 'South' }, `Centre South.\nAdresse : 2 Demo Avenue.\n${MISSING.hours}`);
const missDay = clone();
delete missDay.centres[0].hours.mon;
missDay.centres[0].hours.tue = { open: true };
missDay.centres[0].hours.wed = { open: true, openTime: '', closeTime: '18:00' };
add('day missing: get_opening_hours', missDay, 'get_opening_hours', { centreId: 'North', day: 'mon' }, 'Je n\'ai pas les horaires de North pour le lundi.');
add('day open without times: get_opening_hours', missDay, 'get_opening_hours', { centreId: 'North', day: 'tue' }, 'Je n\'ai pas les horaires de North pour le mardi.');
add('day open with an empty time: get_opening_hours', missDay, 'get_opening_hours', { centreId: 'North', day: 'wed' }, 'Je n\'ai pas les horaires de North pour le mercredi.');
add('days missing: get_centre_info', missDay, 'get_centre_info', { centreId: 'North' },
  'Centre North.\nAdresse : 1 Demo Street.\nHoraires : dimanche : 09:00–18:00 · lundi : horaires non communiqués · mardi : horaires non communiqués · mercredi : horaires non communiqués · jeudi : 09:00–18:00 · vendredi : fermé · samedi : fermé');

// Unknown or empty centre: never echoed, never resolved to the first centre.
for (const tool of ['get_centre_info', 'get_opening_hours'] as const) {
  add(`unknown centre: ${tool}`, FULL, tool, { centreId: 'ctr_gone' }, MISSING.unknownCentre);
  add(`empty centre: ${tool}`, FULL, tool, { centreId: '  ' }, MISSING.unknownCentre);
}
add('unknown centre: list_services', FULL, 'list_services', { centreId: 'Nowhere' }, MISSING.unknownCentre);
add('unknown centre: find_service', FULL, 'find_service', { query: 'massage', centreId: 'ctr_gone' }, MISSING.unknownCentre);
add('empty centre filter: list_services lists all', FULL, 'list_services', { centreId: ' ' }, 'Prestations disponibles :\n1. Massage — 60 min, 300 ₪ (dispo à tous les centres) — Relaxing\n2. Facial — 30 min, 200 ₪ (dispo à South)');

// Service query.
add('empty query: find_service', FULL, 'find_service', { query: '  ' }, MISSING.emptyQuery);

// No centres: services that point at centres no longer name their ids.
const noCtr = clone();
noCtr.centres = [];
add('no centres: list_services', noCtr, 'list_services', {}, 'Prestations disponibles :\n1. Massage — 60 min, 300 ₪ (dispo à tous les centres) — Relaxing\n2. Facial — 30 min, 200 ₪ (lieu non communiqué)');

// Service fields missing or malformed.
const badSvc = clone();
badSvc.services = [
  { id: 'svc_x', centreIds: ['ctr_gone'] },
  { id: 'svc_y', name: '', durationMinutes: null, priceILS: Number.NaN, centreIds: [], description: 'Soin a' },
  { id: 'svc_z', name: 'Scrub', durationMinutes: 45, priceILS: 0, centreIds: ['ctr_gone', 'ctr_north'] },
];
add('service fields missing: list_services', badSvc, 'list_services', {},
  'Prestations disponibles :\n1. Prestation sans nom — durée non communiquée, prix non communiqué (lieu non communiqué)\n2. Prestation sans nom — durée non communiquée, prix non communiqué (lieu non communiqué) — Soin a\n3. Scrub — 45 min, 0 ₪ (dispo à North)');
add('service fields missing: find_service by description', badSvc, 'find_service', { query: 'soin' },
  '1 prestation(s) trouvée(s) pour "soin" :\nPrestation sans nom — durée non communiquée, prix non communiqué (lieu non communiqué) — Soin a');

let n = 0;
for (const c of cases) {
  const out = await run(c.biz, c.tool, c.args);
  assert.equal(out, c.want, c.label);
  assertSpeakable(out, c.label);
  n++;
}

// Registration: no services → no service tools; no centres → no centre tools;
// non-object entries are dropped instead of throwing inside a tool.
const noSvc = clone();
noSvc.services = [];
assert.deepEqual(Object.keys(makeBusinessTools(noSvc)).sort(), ['get_centre_info', 'get_opening_hours', 'list_centres']);
assert.deepEqual(Object.keys(makeBusinessTools(noCtr)).sort(), ['find_service', 'list_services']);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
assert.deepEqual(makeBusinessTools({ centres: [null, 'x'], services: 'nope' } as any), {});
const junk = clone();
junk.centres.push(null);
assert.equal(await run(junk, 'list_centres', {}), 'Centres disponibles :\n1. North — 1 Demo Street\n2. South — 2 Demo Avenue');

// No missing-data sentence carries an id or a code.
for (const [k, v] of Object.entries(MISSING)) assertSpeakable(v, `MISSING.${k}`);

realLog(`business-tools-missing-data: ${n} cases OK`);
