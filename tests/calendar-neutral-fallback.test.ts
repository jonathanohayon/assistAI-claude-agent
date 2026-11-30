import assert from 'node:assert/strict';

// Mock web env only — no real host, no real secret.
process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';

const { makeCalendarTools, formatListDates, formatRefusal, NEUTRAL_REFUSAL } = await import('../tools/calendar.js');

// A refusal without a speakable message must reach the model as the neutral
// sentence, never as a raw code; the code goes to the log line only.

let nextStatus = 200;
let nextBody = '{}';
globalThis.fetch = (async () => new Response(nextBody, { status: nextStatus })) as typeof fetch;
const answer = (status: number, body: unknown) => {
  nextStatus = status;
  nextBody = JSON.stringify(body);
};

const realLog = console.log;
const realError = console.error;
let logs: string[] = [];
const quiet = async <T>(fn: () => Promise<T> | T): Promise<T> => {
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (tool: any, args: unknown) => quiet(() => tool.execute(args, {}) as Promise<string>);

const cal = makeCalendarTools({
  dialedPhone: '+15550000000',
  tenantUserId: '',
  getCallerPhone: () => '+15550000001',
});

const CODE_TOKEN = /[a-z]+_[a-z_]+/;
const assertNeutral = (out: string, code: string, label: string) => {
  assert.equal(out, NEUTRAL_REFUSAL, label);
  assert.ok(!CODE_TOKEN.test(out), `code-shaped token reached the model: ${out} (${label})`);
  assert.ok(!out.includes(code), `code reached the model: ${out} (${label})`);
  assert.ok(
    logs.includes(`[calendar] unspeakable refusal ${code}`),
    `code missing from the log (${label}):\n${logs.join('\n')}`,
  );
};

const TOOLS = {
  check_availability: [cal.check_availability, { date: '2026-12-01', duration: 30 }],
  book_appointment: [cal.book_appointment, { name: 'Mock Client', date: '2026-12-01', time: '10:00', duration: 30 }],
  reschedule_appointment: [
    cal.reschedule_appointment,
    { event_id: 'evt_mock1', new_date: '2026-12-01', new_time: '10:00' },
  ],
  find_appointment: [cal.find_appointment, { phone: '+15550000001' }],
  cancel_appointment: [cal.cancel_appointment, { event_id: 'evt_mock1' }],
  save_contact: [cal.save_contact, { name: 'Mock Client' }],
  list_available_dates: [cal.list_available_dates, {}],
} as const;

// ---- slot_conflict over HTTP 409 without a message: tools with no dedicated branch ----

for (const name of ['check_availability', 'find_appointment', 'cancel_appointment', 'save_contact'] as const) {
  const [tool, args] = TOOLS[name];
  answer(409, { error: 'slot_conflict' });
  assertNeutral(await run(tool, args), 'slot_conflict', `${name} 409 slot_conflict`);
}

// ---- an HTTP-200 reply carrying { error: "<code>" } without a message, every tool ----

for (const code of ['slot_conflict', 'calendar_busy', 'some_internal_code']) {
  for (const [name, [tool, args]] of Object.entries(TOOLS)) {
    // book / reschedule keep their own slot_conflict sentence (checked below)
    if (code === 'slot_conflict' && (name === 'book_appointment' || name === 'reschedule_appointment')) continue;
    answer(200, { success: false, error: code });
    assertNeutral(await run(tool, args), code, `${name} 200 ${code}`);
  }
}

// ---- wrong_day_for_center without a message: the neutral text, never the code ----

for (const status of [200, 400]) {
  for (const name of ['check_availability', 'book_appointment', 'reschedule_appointment'] as const) {
    const [tool, args] = TOOLS[name];
    answer(status, { error: 'wrong_day_for_center' });
    assertNeutral(await run(tool, args), 'wrong_day_for_center', `${name} ${status} wrong_day_for_center`);
    // with suggested dates, they still follow the neutral lead
    answer(status, {
      error: 'wrong_day_for_center',
      suggested_dates: [{ date: '2026-12-07', weekday: 'lundi' }],
    });
    const out = await run(tool, args);
    assert.equal(out, `${NEUTRAL_REFUSAL} Propose plutôt : lundi 2026-12-07.`, `${name} ${status}`);
    assert.ok(!CODE_TOKEN.test(out), out);
  }
}

// ---- formatListDates / formatRefusal directly ----

assertNeutral(await quiet(() => formatListDates({ dates: [], error: 'slot_conflict' })), 'slot_conflict', 'formatListDates');
assertNeutral(await quiet(() => formatRefusal({ error: 'slot_conflict' })), 'slot_conflict', 'formatRefusal');
// a non-string error never leaks either
assert.equal(await quiet(() => formatRefusal({ error: true })), NEUTRAL_REFUSAL);
assert.ok(logs.includes('[calendar] unspeakable refusal unrecognized'));

// ---- unchanged: a speakable message, the dedicated slot_conflict wordings, allowlisted prose ----

answer(409, { error: 'slot_conflict', message: 'Ce créneau est pris. Créneaux libres : 11:00.' });
assert.equal(
  await run(...TOOLS.check_availability),
  'Impossible : Ce créneau est pris. Créneaux libres : 11:00.',
);
answer(409, { error: 'slot_conflict' });
assert.equal(
  await run(...TOOLS.book_appointment),
  'Ce créneau chevauche un rendez-vous existant. Propose une autre heure.',
);
answer(200, { success: false, error: 'slot_conflict' });
assert.equal(
  await run(...TOOLS.reschedule_appointment),
  'Ce créneau chevauche un rendez-vous existant. Propose une autre heure.',
);
answer(200, { error: 'wrong_day_for_center', message: 'Ashdod est ouvert le lundi uniquement.' });
assert.equal(
  await run(...TOOLS.check_availability),
  'Ashdod est ouvert le lundi uniquement. Propose une de ces dates à la personne.',
);
answer(200, { error: 'date invalide : 2026-02-30 (YYYY-MM-DD attendu)' });
assert.equal(
  await run(...TOOLS.find_appointment),
  'Impossible : date invalide : 2026-02-30 (YYYY-MM-DD attendu)',
);
assert.equal(
  formatListDates({ dates: [], error: 'date invalide : 2026-02-30 (YYYY-MM-DD attendu)' }),
  'Erreur : date invalide : 2026-02-30 (YYYY-MM-DD attendu)',
);

console.log('calendar-neutral-fallback.test.ts OK');
