// PROBE: list_available_dates has no notion of a week today.
//  - day_said "next_week" / "this_week" are not accepted: the tool answers
//    with the resend sentence and makes no web call;
//  - a list call returns the model's `count` dates, not bounded to a week.
// (Which start / count the model picks for the same sentence is MODEL
// behaviour and cannot be unit-tested.)
// Run with:  npx tsx tests/week-range.test.ts
import assert from 'node:assert/strict';

// Mock web env only — no real host, no real secret.
process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'mock';

const { makeCalendarTools, DAY_REPLIES } = await import('../tools/calendar.js');

type Sent = { url: string; body: string };
let sent: Sent[] = [];
let reply: unknown = {};
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  sent.push({ url, body: String(init?.body ?? '') });
  return new Response(JSON.stringify(reply), { status: 200 });
}) as typeof fetch;

const realLog = console.log;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = async (tool: any, args: unknown): Promise<string> => {
  console.log = () => {};
  try {
    return (await tool.execute(args, {})) as string;
  } finally {
    console.log = realLog;
  }
};

// Thursday 10 December 2026, 10:00 Jerusalem.
const NOW = new Date('2026-12-10T08:00:00Z');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const cal: any = makeCalendarTools({
  dialedPhone: '+15550000000',
  tenantUserId: '',
  features: { calendar: true, crm: false },
  language: 'fr',
  timeZone: 'Asia/Jerusalem',
  now: () => NOW,
});

const isoPlus = (iso: string, n: number) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const TEN = Array.from({ length: 10 }, (_, i) => ({ date: isoPlus('2026-12-13', i), weekday: 'x' }));

// "next_week" / "this_week": not accepted today.
for (const day_said of ['next_week', 'this_week']) {
  sent = [];
  const out = await run(cal.list_available_dates, { day_said, next_said: false });
  assert.equal(out, DAY_REPLIES.resendList, `${day_said}: resend today`);
  assert.equal(sent.length, 0, `${day_said}: no web call today`);
}

// A list call returns `count` dates, not bounded to a week.
sent = [];
reply = { location: null, dates: TEN };
const out = await run(cal.list_available_dates, { day_said: 'sun', next_said: false, count: 10 });
assert.equal(JSON.parse(sent[0]!.body).count, 10);
assert.equal(JSON.parse(sent[0]!.body).after, '2026-12-13');
for (const d of TEN) assert.ok(out.includes(`(${d.date})`), `unbounded today: ${d.date} listed`);

console.log('week-range probe: OK (today: no week values, list unbounded)');
