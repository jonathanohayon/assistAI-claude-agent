// Cancel and reschedule take only an id find_appointment returned in the same
// call, and an incomplete number makes the agent ask for the full one.
// Fake web answers only, made-up ids.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withExplicitDay } from './helpers/day-said.js';

process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';
const { makeCalendarTools, FIND_FIRST } = await import('../tools/calendar.js');
const { buildPerCallContext } = await import('../src/per-call-context.js');
const { callerNumber } = await import('../src/phone.js');
const { sipFromOf } = await import('../src/origin.js');

const posts: string[] = [];
let answers: Record<string, { status: number; body: unknown }> = {};
globalThis.fetch = (async (url: string) => {
  const path = new URL(url).pathname;
  posts.push(path);
  const a = answers[path] ?? { status: 500, body: {} };
  return new Response(JSON.stringify(a.body), { status: a.status });
}) as typeof fetch;

const FOUND = { events: [{ eventId: 'evt_a', summary: 'RDV', start: '2026-12-01T10:00:00+02:00', end: '2026-12-01T10:30:00+02:00' }] };
const newCall = (caller = '0500000123') => {
  posts.length = 0;
  answers = {
    '/api/calendar/find': { status: 200, body: FOUND },
    '/api/calendar/book': { status: 200, body: { success: true, eventId: 'evt_booked', summary: 'RDV confirmé' } },
    '/api/calendar/cancel': { status: 200, body: { success: true, message: 'RDV annulé.' } },
    '/api/calendar/reschedule': { status: 200, body: { success: true } },
    '/api/sheets/contact': { status: 200, body: { success: true } },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tools: any = makeCalendarTools({ dialedPhone: '+15550000000', tenantUserId: '', getCallerPhone: () => caller, now: () => new Date('2026-11-01T10:00:00Z') });
  return (name: string, args: unknown): Promise<string> => tools[name].execute(withExplicitDay(tools[name], args), {});
};
const MOVE = { new_date: '2026-12-03', new_time: '15:30' };

for (const id of ['evt_a', 'evt_other', '']) {
  test(`before any lookup, "${id}" is not cancelled or moved, and nothing is sent`, async () => {
    const run = newCall();
    assert.equal(await run('cancel_appointment', { event_id: id }), FIND_FIRST);
    assert.equal(await run('reschedule_appointment', { event_id: id, ...MOVE }), FIND_FIRST);
    assert.deepEqual(posts, []);
  });
}

test('after a lookup, the ids it returned are accepted and no other', async () => {
  const run = newCall();
  await run('find_appointment', { phone: '0500000123' });
  assert.equal(await run('cancel_appointment', { event_id: 'evt_other' }), FIND_FIRST);
  assert.deepEqual(posts, ['/api/calendar/find']);
  assert.notEqual(await run('reschedule_appointment', { event_id: 'evt_a', ...MOVE }), FIND_FIRST);
  assert.equal(await run('cancel_appointment', { event_id: 'evt_a' }), 'RDV annulé.');
  assert.deepEqual(posts, ['/api/calendar/find', '/api/calendar/reschedule', '/api/calendar/cancel']);
});

test("a lookup in one call opens nothing in another", async () => {
  await newCall()('find_appointment', { phone: '0500000123' });
  assert.equal(await newCall()('cancel_appointment', { event_id: 'evt_a' }), FIND_FIRST);
});

test('a lookup that did not succeed opens nothing', async () => {
  const run = newCall();
  answers['/api/calendar/find'] = { status: 500, body: FOUND };
  await run('find_appointment', { phone: '0500000123' });
  assert.equal(await run('cancel_appointment', { event_id: 'evt_a' }), FIND_FIRST);
});

test('book then cancel: the booking gives the model no id; a lookup does', async () => {
  const run = newCall();
  const said = await run('book_appointment', { name: 'Mock Client', date: '2026-12-01', time: '10:00', duration: 30 });
  assert.ok(!said.includes('evt_booked'), said);
  assert.equal(await run('cancel_appointment', { event_id: 'evt_booked' }), FIND_FIRST);
  answers['/api/calendar/find'] = { status: 200, body: { events: [{ ...FOUND.events[0], eventId: 'evt_booked' }] } };
  assert.match(await run('find_appointment', { phone: '0500000123' }), /evt_booked/);
  assert.equal(await run('cancel_appointment', { event_id: 'evt_booked' }), 'RDV annulé.');
});

test('an incomplete number: the agent is told to ask for the full one', async () => {
  const run = newCall();
  const message = 'Demande à la personne son numéro de téléphone complet.';
  answers['/api/calendar/find'] = { status: 400, body: { error: 'phone_incomplete', message } };
  assert.equal(await run('find_appointment', { phone: '0123' }), `Impossible : ${message}`);
});

// ---- hidden caller number ----

const HIDDEN = [
  { identity: 'sip_anonymous', attributes: { 'sip.phoneNumber': 'anonymous' } },
  { identity: 'sip_anonymous', attributes: {} },
  { identity: 'sip_', attributes: {} },
  { identity: 'other', attributes: {} },
] as const;

for (const p of HIDDEN) {
  test(`hidden number ${JSON.stringify(p)}: the agent is told to ask for it, and it is never used`, async () => {
    const caller = callerNumber(sipFromOf(p as never));
    assert.equal(caller, '');
    const { perCallContext, callerHintBlock } = buildPerCallContext(caller, undefined, 'fr', new Date('2026-11-01T10:00:00Z'), 'Asia/Jerusalem');
    assert.match(callerHintBlock, /Demande-lui son numéro/);
    assert.ok(perCallContext.includes(callerHintBlock));
    assert.ok(!perCallContext.includes('anonymous') && !perCallContext.includes('NE LE DEMANDE PAS'));
    // The model calls the tool anyway, with an empty or a made-up value.
    const message = 'Demande à la personne son numéro de téléphone complet.';
    for (const [phone, body, said] of [
      ['', { error: 'Téléphone requis' }, 'Impossible : Téléphone requis'],
      ['anonymous', { error: 'phone_incomplete', message }, `Impossible : ${message}`],
    ] as const) {
      const run = newCall(caller);
      answers['/api/calendar/find'] = { status: 400, body };
      assert.equal(await run('find_appointment', { phone }), said);
    }
    // Saving a contact without a number asks for it, and sends nothing.
    const run = newCall(caller);
    assert.match(await run('save_contact', { name: 'Mock Client' }), /Demande à la personne son numéro/);
    assert.deepEqual(posts, []);
  });
}

test('a number that is shown is used as before', () => {
  assert.equal(callerNumber('+972500000123'), '0500000123');
  assert.equal(callerNumber('+33600000012'), '+33600000012');
  assert.equal(callerNumber('0500000123'), '0500000123');
});

test('agent.ts gives the prompt and the tools the caller number through callerNumber only', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  assert.equal(src.split('callerNumber(fromNumber)').length - 1, 3);
  assert.ok(!src.includes('toIsraeliLocal('));
});
