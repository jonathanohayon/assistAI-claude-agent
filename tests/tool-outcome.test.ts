// What the calendar / CRM / order tools tell the model for every outcome of
// their web call: DONE (the route's explicit success shape), REFUSED (an
// allow-listed 4xx, unchanged), NOT_KNOWN (everything else) → a fixed
// instruction: the sentence in the call's language, the next step chosen by
// the owner-channel fact, and what the model must not say.
//
// The first commit of this file probed today's outputs on the same harness
// (« RDV annulé. » on {}, « RDV déplacé » without success, « Aucun créneau »
// on {}, « je réessaie plus tard » on a 500); those cases are flipped below.
//
// Mock web only: fetch is replaced, no real host, no real key.
import assert from 'node:assert/strict';
import { foundEvents } from './helpers/found-events.js';
import { test } from 'node:test';

import { withExplicitDay } from './helpers/day-said.js';

process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';

const { makeCalendarTools, AVAILABILITY_NOT_OPENING } = await import('../tools/calendar.js');
const { makeOrdersTools } = await import('../tools/orders.js');
const { notKnownText, toolLanguage, TOOL_SENTENCES } = await import('../src/tool-outcome.js');

// ---- mocked fetch: one scripted answer, every request recorded ----

type Script = { status: number; body: string } | { throws: unknown };
let script: Script = { status: 200, body: '{}' };
const requests: string[] = [];
globalThis.fetch = (async (url: string) => {
  requests.push(new URL(url).pathname);
  if ('throws' in script) throw script.throws;
  return new Response(script.body, { status: script.status });
}) as typeof fetch;
const json = (status: number, body: unknown): Script => ({ status, body: JSON.stringify(body) });

let logs: string[] = [];
const realLog = console.log;
const realError = console.error;
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  logs = [];
  console.log = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
  console.error = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
  try {
    return await fn();
  } finally {
    console.log = realLog;
    console.error = realError;
  }
};

// ---- the tools, one set per simulated call ----

const DAY = '2026-12-01';
type Facts = { language?: string; hasOwnerChannel?: unknown };
const calendarFor = (f: Facts = {}) =>
  makeCalendarTools({
    unconfirmedWrites: foundEvents(),
    dialedPhone: '+15550000000',
    tenantUserId: '',
    getCallerPhone: () => '+15550000001',
    now: () => new Date('2026-11-01T10:00:00Z'),
    ...(f.language !== undefined ? { getLanguage: () => f.language as string } : {}),
    hasOwnerChannel: f.hasOwnerChannel,
  });
const ordersFor = (f: Facts = {}) =>
  makeOrdersTools({
    dialedPhone: '+15550000000',
    tenantUserId: '',
    getCallerPhone: () => '+15550000001',
    ...(f.language !== undefined ? { getLanguage: () => f.language as string } : {}),
    hasOwnerChannel: f.hasOwnerChannel,
  });

const ARGS = {
  check_availability: { date: DAY, duration: 30 },
  list_available_dates: { after: DAY },
  find_appointment: { phone: '+15550000001' },
  book_appointment: { name: 'Mock Client', date: DAY, time: '10:00', duration: 30 },
  cancel_appointment: { event_id: 'evt_mock1' },
  reschedule_appointment: { event_id: 'evt_mock1', new_date: DAY, new_time: '10:00' },
  save_contact: { name: 'Mock Client' },
  record_order: { item: 'Mock item' },
} as const;
type Name = keyof typeof ARGS;
const NAMES = Object.keys(ARGS) as Name[];

/** Runs one tool in a NEW call (fresh tools), unless `tools` is passed. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const runIn = (tools: any, name: Name, s: Script, args: unknown = ARGS[name]): Promise<string> => {
  script = s;
  const tool = tools[name];
  return quiet(() => tool.execute(withExplicitDay(tool, args), {}) as Promise<string>);
};
const toolsFor = (f: Facts = {}) => ({ ...calendarFor(f), ...ordersFor(f) });
const run = (name: Name, s: Script, f: Facts = {}, args?: unknown) => runIn(toolsFor(f), name, s, args);

// ---- the exact NOT_KNOWN outputs (fr call, no owner channel: the defaults) ----

const NEXT_WITHOUT_FR = '«Je vous invite à rappeler un peu plus tard.»';
const NK_FR: Record<Name, string> = {
  check_availability: `Say exactly: «Je n'arrive pas à consulter l'agenda pour le moment.» Then say: ${NEXT_WITHOUT_FR} Do not say there are no slots or no open dates.`,
  list_available_dates: `Say exactly: «Je n'arrive pas à consulter l'agenda pour le moment.» Then say: ${NEXT_WITHOUT_FR} Do not say there are no slots or no open dates.`,
  find_appointment: `Say exactly: «Je n'arrive pas à consulter l'agenda pour le moment.» Then say: ${NEXT_WITHOUT_FR} Do not say there is no appointment.`,
  book_appointment: `Say exactly: «Je ne peux pas vous confirmer ce rendez-vous pour le moment.» Then say: ${NEXT_WITHOUT_FR} Do not say it is done and do not say it failed. Do not try again in this call.`,
  cancel_appointment: `Say exactly: «Je ne peux pas vous confirmer cette annulation pour le moment.» Then say: ${NEXT_WITHOUT_FR} Do not say it is done and do not say it failed. Do not try again in this call.`,
  reschedule_appointment: `Say exactly: «Je ne peux pas vous confirmer ce changement pour le moment.» Then say: ${NEXT_WITHOUT_FR} Do not say it is done and do not say it failed. Do not try again in this call.`,
  save_contact: 'Do not say the details were saved.',
  record_order: `Say exactly: «Je n'ai pas pu enregistrer votre commande.» Then say: ${NEXT_WITHOUT_FR} Do not promise to try again.`,
};

// ---- the failure cases, each tool ----

const timeoutError = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');
const abortError = () => new DOMException('This operation was aborted', 'AbortError');

/** Partial 200s: close to the success shape, but not it. */
const PARTIAL: Record<Name, unknown[]> = {
  check_availability: [{ date: DAY }, { available_slots: [] }, { date: '2026-12-02', available_slots: [] }, { date: DAY, available_slots: 'none' }],
  list_available_dates: [{ location: null }, { dates: [{ weekday: 'mardi' }] }, { dates: 'none' }],
  find_appointment: [{ events: null }, { events: [{ summary: 'RDV Mock' }] }, { error: 'x', events: [] }],
  book_appointment: [{ summary: `RDV confirmé le ${DAY} à 10:00 pour Mock Client` }, { success: 'true' }, { success: false }],
  cancel_appointment: [{ message: 'RDV annulé.' }, { success: false }],
  reschedule_appointment: [{ summary: `RDV déplacé au ${DAY} à 10:00.` }, { summary: null }, { success: 1 }],
  save_contact: [{ message: 'Contact enregistré.' }, { action: 'inserted' }],
  record_order: [{ ok: true }, { success: 'yes' }],
};

/** A not-connected 409, as each route sends it. */
const NOT_CONNECTED = (name: Name): Script =>
  name === 'record_order'
    ? json(409, { error: 'google_not_connected' })
    : name === 'save_contact'
      ? json(409, { error: 'Google Sheet non connecté pour ce compte.' })
      : json(409, { error: 'Google Calendar non connecté pour ce compte.' });

const FAILURES = (name: Name): [string, Script, string][] => [
  ['thrown', { throws: new TypeError('fetch failed') }, 'thrown'],
  ['timeout', { throws: timeoutError() }, 'timeout'],
  ['abort', { throws: abortError() }, 'timeout'],
  ['5xx', json(500, { error: 'invalid_grant for mock.person@example.com' }), '5xx status=500'],
  ['502 non-JSON', { status: 502, body: 'Bad Gateway' }, '5xx status=502'],
  ['401', json(401, { error: 'unauthorized_agent_caller' }), '401 status=401'],
  ['409 not connected', NOT_CONNECTED(name), '4xx status=409'],
  ['404 unknown tenant', json(404, { error: 'Tenant inconnu pour +15550000001' }), '4xx status=404'],
  ['non-JSON 200', { status: 200, body: '<html>ok</html>' }, 'malformed status=200'],
  ['empty 200', json(200, {}), 'malformed status=200'],
  ['null 200', { status: 200, body: 'null' }, 'malformed status=200'],
  ...PARTIAL[name].map((b, i): [string, Script, string] => [`partial 200 #${i + 1}`, json(200, b), 'malformed status=200']),
];

for (const name of NAMES) {
  test(`${name}: every failure → its exact NOT_KNOWN instruction, logged by kind without the body`, async () => {
    for (const [label, s, kind] of FAILURES(name)) {
      const out = await run(name, s);
      assert.equal(out, NK_FR[name], `${name} ${label}`);
      assert.ok(logs.includes(`[tool-outcome] ${name} not_known ${kind}`), `${name} ${label}:\n${logs.join('\n')}`);
      for (const l of logs) {
        assert.ok(!l.includes('example.com') && !l.includes('Tenant inconnu') && !l.includes('5550000001'), `body in log: ${l}`);
      }
    }
  });
}

// ---- the flipped probes (today's false statements are gone) ----

test('cancel_appointment on an empty 200 no longer claims the cancellation', async () => {
  const out = await run('cancel_appointment', json(200, {}));
  assert.equal(out, NK_FR.cancel_appointment);
  assert.ok(!out.includes('RDV annulé'));
});

test('reschedule_appointment on a 200 without success no longer claims the move', async () => {
  const out = await run('reschedule_appointment', json(200, { summary: null }));
  assert.equal(out, NK_FR.reschedule_appointment);
  assert.ok(!out.includes('RDV déplacé'));
});

test('check_availability on an empty 200 no longer says there is no slot', async () => {
  const out = await run('check_availability', json(200, {}));
  assert.equal(out, NK_FR.check_availability);
  assert.ok(!out.includes('Aucun créneau'));
});

test('record_order on a 500 no longer promises a retry', async () => {
  const out = await run('record_order', json(500, { error: 'mock' }));
  assert.equal(out, NK_FR.record_order);
  assert.ok(!out.includes('réessaie'));
});

test('save_contact on an empty 200 no longer claims the save', async () => {
  assert.equal(await run('save_contact', json(200, {})), 'Do not say the details were saved.');
});

// ---- DONE: the routes' explicit success shapes, unchanged texts ----

test('explicit success → today\'s success text, per tool', async () => {
  const CONFIRM = ' Avant de réserver, répète ce jour et cette date à la personne et attends son accord.';
  const cases: [Name, unknown, string][] = [
    ['check_availability', { date: DAY, location: null, available_slots: ['10:00', '11:00'] }, `Le mardi 1er décembre 2026 (${DAY}), créneaux libres : 10:00, 11:00${CONFIRM}`],
    // a well-formed empty answer for the day asked: "no slot that day"
    ['check_availability', { date: DAY, location: null, available_slots: [] }, `Aucun créneau disponible le mardi 1er décembre 2026 (${DAY}).`],
    ['list_available_dates', { location: null, dates: [{ date: '2026-12-02', weekday: 'mercredi' }] }, `Prochaines dates ouvertes : mercredi 2 décembre 2026 (2026-12-02). ${AVAILABILITY_NOT_OPENING}`],
    ['list_available_dates', { location: null, dates: [] }, `Aucune date trouvée. ${AVAILABILITY_NOT_OPENING}`],
    ['find_appointment', { events: [{ eventId: 'evt_mock1', summary: 'RDV Mock', start: '2026-12-01T08:00:00Z', end: '2026-12-01T08:30:00Z' }] }, '1. RDV Mock — mardi 1er décembre 2026, 2026-12-01T08:00:00Z (eventId: evt_mock1)'],
    // an explicit, well-formed "not found"
    ['find_appointment', { events: [] }, 'Aucun rendez-vous trouvé pour +15550000001.'],
    ['book_appointment', { success: true, eventId: 'evt_mock1', summary: `RDV confirmé le ${DAY} à 10:00 pour Mock Client` }, `RDV confirmé le mardi 1er décembre 2026 (${DAY}) à 10:00 pour Mock Client`],
    ['cancel_appointment', { success: true, message: 'RDV annulé.' }, 'RDV annulé.'],
    ['reschedule_appointment', { success: true, eventId: 'evt_mock1', summary: `RDV déplacé au ${DAY} à 10:00.` }, `RDV déplacé au mardi 1er décembre 2026 (${DAY}) à 10:00.`],
    ['save_contact', { success: true, action: 'inserted', message: 'Nouveau client Mock Client ajouté' }, 'Nouveau client Mock Client ajouté'],
    ['record_order', { success: true }, 'Commande enregistrée.'],
  ];
  for (const [name, body, expected] of cases) {
    assert.equal(await run(name, json(200, body)), expected, `${name} ${JSON.stringify(body)}`);
    assert.ok(!logs.some((l) => l.includes('not_known')), `${name}: no not_known line`);
  }
});

// ---- REFUSED: allow-listed 4xx, unchanged ----

test('allow-listed refusal → the web\'s written reason, unchanged', async () => {
  const INVALID = { error: 'date invalide : 2026-02-30 (YYYY-MM-DD attendu)' };
  const CONFLICT = {
    error: 'slot_conflict',
    message: `Le créneau 10:00 (30 min) chevauche un rendez-vous existant le ${DAY}. Créneaux libres : 11:00, 12:00.`,
    available_slots: ['11:00', '12:00'],
  };
  const cases: [Name, Script, string][] = [
    ['check_availability', json(400, INVALID), `Impossible : ${INVALID.error}`],
    ['check_availability', json(409, { error: 'closed_day', message: 'Mock Place A is closed that day.' }), 'Mock Place A is closed that day.'],
    ['list_available_dates', json(400, INVALID), `Erreur : ${INVALID.error}`],
    ['find_appointment', json(400, INVALID), `Impossible : ${INVALID.error}`],
    ['book_appointment', json(409, CONFLICT), CONFLICT.message],
    ['book_appointment', json(409, { error: 'slot_conflict' }), 'Ce créneau chevauche un rendez-vous existant. Propose une autre heure.'],
    ['reschedule_appointment', json(409, CONFLICT), CONFLICT.message],
    ['reschedule_appointment', json(400, { error: 'Date/heure invalide : 2026-13-01 10:00' }), 'Impossible : Date/heure invalide : 2026-13-01 10:00'],
  ];
  for (const [name, s, expected] of cases) {
    assert.equal(await run(name, s), expected, `${name}`);
  }
  // a refusal is not a NOT_KNOWN: the same booking may be asked again (it reaches the web)
  const tools = toolsFor();
  await runIn(tools, 'book_appointment', json(409, CONFLICT));
  requests.length = 0;
  await runIn(tools, 'book_appointment', json(409, CONFLICT));
  assert.deepEqual(requests, ['/api/calendar/book']);
});

// ---- no retry in the tool, keyed on intent, per call ----

test('no retry: the same write intent after a NOT_KNOWN does not reach the web; another intent does', async () => {
  const cases: [Name, unknown, unknown, string][] = [
    ['book_appointment', ARGS.book_appointment, { ...ARGS.book_appointment, time: '11:00' }, '/api/calendar/book'],
    ['cancel_appointment', ARGS.cancel_appointment, { event_id: 'evt_mock2' }, '/api/calendar/cancel'],
    ['reschedule_appointment', ARGS.reschedule_appointment, { ...ARGS.reschedule_appointment, event_id: 'evt_mock2' }, '/api/calendar/reschedule'],
  ];
  for (const [name, same, other, path] of cases) {
    const tools = toolsFor();
    requests.length = 0;
    assert.equal(await runIn(tools, name, { throws: timeoutError() }, same), NK_FR[name]);
    // (a successful booking also sends the CRM auto-save: only `path` is counted)
    const sent = () => requests.filter((p) => p === path);
    assert.deepEqual(sent(), [path], `${name}: first call reaches the web`);

    // same intent, even if the web would now answer: no request, same instruction
    assert.equal(await runIn(tools, name, json(200, { success: true }), same), NK_FR[name]);
    assert.deepEqual(sent(), [path], `${name}: the same intent is not sent again`);
    assert.ok(logs.includes(`[tool-outcome] ${name} not_known repeat`), logs.join('\n'));

    // another intent in the same call reaches the web
    await runIn(tools, name, json(200, { success: true }), other);
    assert.deepEqual(sent(), [path, path], `${name}: another intent is sent`);

    // a new call starts with no memory
    await runIn(toolsFor(), name, json(200, { success: true }), same);
    assert.deepEqual(sent(), [path, path, path], `${name}: a new call is not blocked`);
  }
  // the booking intent includes the duration and the date
  {
    const tools = toolsFor();
    requests.length = 0;
    await runIn(tools, 'book_appointment', json(503, {}));
    await runIn(tools, 'book_appointment', json(200, { success: true }), { ...ARGS.book_appointment, duration: 60 });
    await runIn(tools, 'book_appointment', json(200, { success: true }), { ...ARGS.book_appointment, date: '2026-12-02' });
    assert.equal(requests.filter((p) => p === '/api/calendar/book').length, 3);
  }
});

// ---- the next step by the owner-channel fact ----

test('owner channel: a literal true → NEXT-WITH-CHANNEL; false / absent / anything else → NEXT-WITHOUT', async () => {
  const WITH = "Je transmets votre demande à l'équipe, qui vous rappellera.";
  for (const name of ['check_availability', 'book_appointment', 'record_order'] as const) {
    const withChannel = await run(name, json(500, {}), { hasOwnerChannel: true });
    assert.equal(withChannel, NK_FR[name].replace(NEXT_WITHOUT_FR, `«${WITH}»`), name);
    for (const v of [false, undefined, 'true', 1]) {
      assert.equal(await run(name, json(500, {}), { hasOwnerChannel: v }), NK_FR[name], `${name} ${String(v)}`);
    }
  }
  // save_contact has no sentence and no next step
  assert.equal(await run('save_contact', json(500, {}), { hasOwnerChannel: true }), 'Do not say the details were saved.');
});

// ---- the call's language ----

test('he call: the Hebrew sentences, character for character', async () => {
  const he = { language: 'he' };
  assert.equal(
    await run('check_availability', json(500, {}), he),
    'Say exactly: «כרגע אין לי גישה ליומן.» Then say: «אתם מוזמנים להתקשר שוב קצת מאוחר יותר.» Do not say there are no slots or no open dates.',
  );
  assert.equal(
    await run('book_appointment', json(500, {}), { ...he, hasOwnerChannel: true }),
    'Say exactly: «כרגע אין באפשרותי לאשר את התור הזה.» Then say: «אעביר את הבקשה שלכם לצוות, והם יחזרו אליכם.» Do not say it is done and do not say it failed. Do not try again in this call.',
  );
  assert.equal(
    await run('cancel_appointment', json(500, {}), he),
    'Say exactly: «כרגע אין באפשרותי לאשר את הביטול הזה.» Then say: «אתם מוזמנים להתקשר שוב קצת מאוחר יותר.» Do not say it is done and do not say it failed. Do not try again in this call.',
  );
  assert.equal(
    await run('reschedule_appointment', json(500, {}), he),
    'Say exactly: «כרגע אין באפשרותי לאשר את השינוי הזה.» Then say: «אתם מוזמנים להתקשר שוב קצת מאוחר יותר.» Do not say it is done and do not say it failed. Do not try again in this call.',
  );
  assert.equal(
    await run('record_order', json(500, {}), he),
    'Say exactly: «לא הצלחתי לרשום את ההזמנה שלכם.» Then say: «אתם מוזמנים להתקשר שוב קצת מאוחר יותר.» Do not promise to try again.',
  );
  assert.equal(
    await run('find_appointment', json(500, {}), he),
    'Say exactly: «כרגע אין לי גישה ליומן.» Then say: «אתם מוזמנים להתקשר שוב קצת מאוחר יותר.» Do not say there is no appointment.',
  );
});

test('en call: the English sentences', async () => {
  const en = { language: 'en' };
  assert.equal(
    await run('list_available_dates', json(500, {}), en),
    "Say exactly: «I can't check the calendar right now.» Then say: «Please call back a little later.» Do not say there are no slots or no open dates.",
  );
  assert.equal(
    await run('book_appointment', json(500, {}), { ...en, hasOwnerChannel: true }),
    "Say exactly: «I can't confirm this appointment right now.» Then say: «I'll pass your request on to the team, and they'll call you back.» Do not say it is done and do not say it failed. Do not try again in this call.",
  );
  assert.equal(
    await run('cancel_appointment', json(500, {}), en),
    "Say exactly: «I can't confirm this cancellation right now.» Then say: «Please call back a little later.» Do not say it is done and do not say it failed. Do not try again in this call.",
  );
  assert.equal(
    await run('reschedule_appointment', json(500, {}), en),
    "Say exactly: «I can't confirm this change right now.» Then say: «Please call back a little later.» Do not say it is done and do not say it failed. Do not try again in this call.",
  );
  assert.equal(
    await run('record_order', json(500, {}), en),
    "Say exactly: «I couldn't record your order.» Then say: «Please call back a little later.» Do not promise to try again.",
  );
});

test('another language (ru): the English sentences plus the faithful-translation line', async () => {
  assert.equal(
    await run('check_availability', json(500, {}), { language: 'ru' }),
    "Say exactly: «I can't check the calendar right now.» Then say: «Please call back a little later.» Do not say there are no slots or no open dates. Say this, faithfully, in the language you are speaking; add nothing.",
  );
  assert.equal(
    await run('record_order', json(500, {}), { language: 'ru', hasOwnerChannel: true }),
    "Say exactly: «I couldn't record your order.» Then say: «I'll pass your request on to the team, and they'll call you back.» Do not promise to try again. Say this, faithfully, in the language you are speaking; add nothing.",
  );
  // save_contact: no sentence to translate
  assert.equal(await run('save_contact', json(500, {}), { language: 'ru' }), 'Do not say the details were saved.');
});

test('the language: the live getter wins, else the account language, else fr; a region suffix is ignored', async () => {
  // no getter: the account's language (ToolContext.language)
  const enAccount = makeCalendarTools({ dialedPhone: '+15550000000', tenantUserId: '', language: 'en', now: () => new Date('2026-11-01T10:00:00Z') });
  assert.ok((await runIn(enAccount, 'find_appointment', json(500, {}))).startsWith("Say exactly: «I can't check the calendar right now.»"));
  // the getter is read at each call (a caller switching to Hebrew mid-call)
  let lang = 'fr';
  const live = makeCalendarTools({ dialedPhone: '+15550000000', tenantUserId: '', language: 'fr', getLanguage: () => lang });
  assert.ok((await runIn(live, 'find_appointment', json(500, {}))).startsWith("Say exactly: «Je n'arrive pas"));
  lang = 'he';
  assert.ok((await runIn(live, 'find_appointment', json(500, {}))).startsWith('Say exactly: «כרגע אין לי גישה ליומן.»'));
  assert.equal(toolLanguage(undefined), 'fr');
  assert.equal(toolLanguage(''), 'fr');
  assert.equal(toolLanguage('he-IL'), 'he');
  assert.equal(toolLanguage('EN'), 'en');
  assert.equal(toolLanguage('ru'), null);
  assert.equal(toolLanguage(42), 'fr');
});

test('the sentence table is complete: fr / en / he for each key, none empty', () => {
  for (const [key, row] of Object.entries(TOOL_SENTENCES)) {
    for (const l of ['fr', 'en', 'he'] as const) assert.ok(row[l].trim().length > 0, `${key}.${l}`);
  }
  assert.equal(notKnownText('save_contact', { language: 'he', hasOwnerChannel: true }), 'Do not say the details were saved.');
});

// ---- behavioural guard: no failure output names a status, a system, an error or a retry ----

test('guard: over every failure case, language and channel, no output holds a status code, HTTP, Google, error or a retry', async () => {
  const FORBIDDEN = [/\d{3}/, /HTTP/i, /Google/i, /erreur/i, /error/i, /réessaie/i, /impossible/i];
  let checked = 0;
  for (const facts of [{}, { language: 'he' }, { language: 'en', hasOwnerChannel: true }, { language: 'ru' }]) {
    for (const name of NAMES) {
      for (const [label, s] of FAILURES(name)) {
        const out = await run(name, s, facts);
        checked++;
        for (const re of FORBIDDEN) assert.doesNotMatch(out, re, `${name} ${label} ${JSON.stringify(facts)}: ${out}`);
      }
    }
  }
  // probe: the guard does see a forbidden word when one is present
  assert.match('Impossible pour le moment.', /impossible/i);
  assert.ok(checked > 100, `${checked} outputs checked`);
});
