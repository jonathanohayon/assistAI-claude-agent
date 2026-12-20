// Every date the agent speaks or reasons about follows the call's time zone
// (`timeZone` in the session config, served only when an admin set the
// account's zone). Absent / invalid → Asia/Jerusalem, byte-identical to the
// output before the change (fixtures/per-call-context-main.json, captured on
// main on fixed instants). Fixed clocks only; mock data; stubbed fetch.
// Run with:  npx tsx tests/call-time-zone.test.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

process.env['INTERNAL_SECRET'] = 'mock';
process.env['APP_URL'] = 'http://web.test';

const {
  DEFAULT_TIME_ZONE,
  buildPerCallContext,
  callTimeZone,
  daysAheadHeader,
  renderDaysAhead,
  validTimeZone,
} = await import('../src/per-call-context.js');
const { clientProfileLine, parseClientProfile } = await import('../src/client-profile.js');
const { fetchConfig, timeZoneField } = await import('../src/config-fetcher.js');

const at = (iso: string) => new Date(iso);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const PARIS = 'Europe/Paris';
const JLM = 'Asia/Jerusalem';

assert.equal(DEFAULT_TIME_ZONE, 'Asia/Jerusalem');

// ── 1. Validation: invalid / absent → the default, never a throw ──
assert.equal(callTimeZone(undefined), JLM);
assert.equal(callTimeZone(PARIS), PARIS);
assert.equal(callTimeZone(' Europe/Paris '), PARIS, 'trimmed');
for (const bad of [null, '', '   ', 'Mars/Olympus', 'Europe/Pariss', 42, {}, [], true, 'x'.repeat(5000)]) {
  assert.equal(callTimeZone(bad), JLM, `invalid ${JSON.stringify(bad)?.slice(0, 20)} → default`);
  assert.equal(validTimeZone(bad), null);
}

// ── 2. Today / tomorrow / weekday around midnight, both zones, fr / en / he ──
// Saturday 5 Dec 2026. Jerusalem = UTC+2, Paris = UTC+1 (winter).
const T_JLM_2330 = at('2026-12-05T21:30:00Z'); // Jerusalem 23:30 Sat · Paris 22:30 Sat
const T_JLM_0030 = at('2026-12-05T22:30:00Z'); // Jerusalem 00:30 Sun · Paris 23:30 Sat
const T_PAR_0030 = at('2026-12-05T23:30:00Z'); // Jerusalem 01:30 Sun · Paris 00:30 Sun

const DAY = {
  fr: { 5: 'samedi 5 décembre 2026', 6: 'dimanche 6 décembre 2026', 7: 'lundi 7 décembre 2026' },
  en: { 5: 'Saturday, December 5, 2026', 6: 'Sunday, December 6, 2026', 7: 'Monday, December 7, 2026' },
  he: { 5: 'יום שבת, 5 בדצמבר 2026', 6: 'יום ראשון, 6 בדצמבר 2026', 7: 'יום שני, 7 בדצמבר 2026' },
} as const;
const PREFIX = {
  fr: { today: "Aujourd'hui : ", tomorrow: 'Demain : ' },
  en: { today: 'Today: ', tomorrow: 'Tomorrow: ' },
  he: { today: 'היום: ', tomorrow: 'מחר: ' },
} as const;

const cases: Array<{ name: string; now: Date; zone: string; today: 5 | 6; time: string }> = [
  { name: 'Jerusalem 23:30', now: T_JLM_2330, zone: JLM, today: 5, time: '23:30' },
  { name: 'Paris 22:30 (Jerusalem 23:30)', now: T_JLM_2330, zone: PARIS, today: 5, time: '22:30' },
  { name: 'Jerusalem 00:30', now: T_JLM_0030, zone: JLM, today: 6, time: '00:30' },
  { name: 'Paris 23:30 (Jerusalem 00:30)', now: T_JLM_0030, zone: PARIS, today: 5, time: '23:30' },
  { name: 'Paris 00:30', now: T_PAR_0030, zone: PARIS, today: 6, time: '00:30' },
  { name: 'Jerusalem 01:30 (Paris 00:30)', now: T_PAR_0030, zone: JLM, today: 6, time: '01:30' },
];

for (const c of cases) {
  const tomorrow = (c.today + 1) as 6 | 7;
  const iso = (d: number) => `2026-12-0${d}`;
  for (const lang of ['fr', 'en', 'he'] as const) {
    const lines = renderDaysAhead(c.now, lang, c.zone).split('\n');
    assert.equal(lines.length, 9, `${c.name} ${lang}: 8 days + rule`);
    assert.equal(lines[0], `- ${PREFIX[lang].today}${DAY[lang][c.today]} (\`${iso(c.today)}\`)`, `${c.name} ${lang}: today`);
    assert.equal(lines[1], `- ${PREFIX[lang].tomorrow}${DAY[lang][tomorrow]} (\`${iso(tomorrow)}\`)`, `${c.name} ${lang}: tomorrow`);

    // The full per-call context (fallback template) in that zone.
    const { perCallContext } = buildPerCallContext('', undefined, lang, c.now, c.zone);
    assert.ok(perCallContext.includes(`- Aujourd'hui : ${DAY.fr[c.today]} (\`${iso(c.today)}\`)`), `${c.name} ${lang}: date_fr / iso_date`);
    assert.ok(perCallContext.includes(`- Heure locale : ${c.time}`), `${c.name} ${lang}: time`);
    assert.ok(perCallContext.includes(`**CONTEXTE TEMPOREL (${c.zone})**`), `${c.name} ${lang}: zone in the time header`);
    assert.ok(perCallContext.includes(`- Fuseau de référence : ${c.zone} (`), `${c.name} ${lang}: zone in the reference line`);
    assert.ok(perCallContext.includes(daysAheadHeader(lang, c.zone)), `${c.name} ${lang}: days-ahead header`);
    assert.ok(daysAheadHeader(lang, c.zone).includes(`(${c.zone})`));
    if (c.zone === PARIS) {
      assert.ok(!perCallContext.includes(JLM), `${c.name} ${lang}: no Jerusalem left in a Paris call`);
    }
  }
}

// The two zones disagree on the date at Jerusalem 00:30 / Paris 23:30.
assert.notEqual(
  buildPerCallContext('', undefined, 'fr', T_JLM_0030, PARIS).perCallContext,
  buildPerCallContext('', undefined, 'fr', T_JLM_0030).perCallContext,
);

// The days after today are consecutive calendar days even far from UTC
// (UTC+14: noon UTC is the next day there).
for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'America/Los_Angeles']) {
  for (const now of [T_JLM_2330, T_JLM_0030, T_PAR_0030, at('2026-03-29T00:30:00Z'), at('2026-11-01T09:30:00Z')]) {
    const isos = renderDaysAhead(now, 'en', zone)
      .split('\n')
      .slice(0, 8)
      .map((l) => /`(\d{4}-\d{2}-\d{2})`/.exec(l)![1]!);
    const todayThere = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    assert.equal(isos[0], todayThere, `${zone} ${now.toISOString()}: today`);
    for (let i = 1; i < 8; i++) {
      assert.equal(Date.parse(isos[i]!) - Date.parse(isos[i - 1]!), 86_400_000, `${zone} ${now.toISOString()}: day ${i} follows`);
    }
  }
}

// ── 3. Absent / default / invalid → byte-identical to main ──
const main = JSON.parse(readFileSync(new URL('./fixtures/per-call-context-main.json', import.meta.url), 'utf8')) as {
  contexts: Record<string, string>;
  profiles: unknown[];
  loyalty: string[];
};
const templates: Record<string, string | undefined> = {
  fallback: undefined,
  custom: '**Heure** {date_fr} {iso_date} {time}\n──────\nFin\n{caller_hint_block}',
  withDays: 'Jours :\n{days_ahead}\n{date_fr} / {time} / {caller_hint_block}',
};
let checked = 0;
for (const [key, hash] of Object.entries(main.contexts)) {
  const [iso, lang, tn, caller] = key.split('|') as [string, string, string, string];
  const args = [caller === 'nocaller' ? '' : caller, templates[tn], lang === 'none' ? undefined : lang, at(iso)] as const;
  for (const zone of [undefined, JLM, null, '', 'Mars/Olympus', 42]) {
    assert.equal(sha(buildPerCallContext(...args, zone).perCallContext), hash, `${key} zone=${String(zone)}: identical to main`);
    checked++;
  }
  // The 4-argument call (no zone at all) as well.
  assert.equal(sha(buildPerCallContext(...args).perCallContext), hash, `${key}: identical to main`);
}
assert.ok(checked >= 120 * 6, 'every captured context checked');

// A custom template stating the zone gets the call's zone name; the caller block is untouched.
{
  const tpl = 'Fuseau : Asia/Jerusalem — {iso_date} {time}\n──\n{caller_hint_block}';
  const paris = buildPerCallContext('0585001007', tpl, 'fr', T_JLM_0030, PARIS);
  assert.ok(paris.perCallContext.startsWith('Fuseau : Europe/Paris — 2026-12-05 23:30'));
  assert.ok(paris.perCallContext.includes(paris.callerHintBlock));
  assert.equal(paris.callerHintBlock, buildPerCallContext('0585001007', tpl, 'fr', T_JLM_0030).callerHintBlock);
}

// ── 4. The loyalty line's visit days follow the zone too ──
main.profiles.forEach((raw, i) => {
  const p = parseClientProfile(raw);
  assert.equal(clientProfileLine(p), main.loyalty[i], `profile ${i}: identical to main`);
  for (const zone of [undefined, JLM, null, 'Nowhere/Land']) {
    assert.equal(clientProfileLine(p, zone), main.loyalty[i], `profile ${i} zone=${String(zone)}: identical to main`);
  }
});
{
  // Last visit Jerusalem 00:30 Sun 6 Dec = Paris 23:30 Sat 5 Dec.
  const p = parseClientProfile({ visits: 2, lastVisitAt: '2026-12-05T22:30:00.000Z', regular: false, name: '' });
  assert.ok(clientProfileLine(p).includes('dernière visite le 6 décembre'));
  assert.ok(clientProfileLine(p, PARIS).includes('dernière visite le 5 décembre'));
}

// ── 5. The session config: kept only when valid, absent → no key ──
assert.deepEqual(timeZoneField(undefined), {});
assert.deepEqual(timeZoneField(null), {});
assert.deepEqual(timeZoneField(PARIS), { timeZone: PARIS });
assert.deepEqual(timeZoneField(JLM), { timeZone: JLM });
{
  const warn = console.warn;
  const lines: string[] = [];
  console.warn = (...a: unknown[]) => void lines.push(a.join(' '));
  try {
    for (const bad of ['', 'Mars/Olympus', 42, {}]) assert.deepEqual(timeZoneField(bad), {}, `invalid ${JSON.stringify(bad)} → no key`);
  } finally {
    console.warn = warn;
  }
  assert.equal(lines.length, 4, 'one log line per invalid value');
}

let payload: Record<string, unknown> = {};
globalThis.fetch = (async (url: string) => {
  const path = new URL(url).pathname;
  if (path.startsWith('/api/vox')) return new Response('{}', { status: 404 });
  if (path === '/api/events') return new Response('{"ok":true}', { status: 200 });
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
const BASE = { instructions: 'Mock tenant prompt.', agentName: 'Mock', voice: 'marin', speed: 1 };
const ORIGIN = { kind: 'sip', calledNumber: '+97220000000', channel: 'pstn' };
const load = async (extra: Record<string, unknown>) => {
  payload = { ...BASE, ...extra };
  return fetchConfig(ORIGIN as never);
};
const absent = await load({});
assert.equal('timeZone' in absent, false, 'absent key → no key');
const paris = await load({ timeZone: PARIS });
assert.equal(paris.timeZone, PARIS);
{
  const { timeZone: _z, ...rest } = paris;
  assert.deepEqual(rest, absent, 'only that key differs');
}
{
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(await load({ timeZone: 'Mars/Olympus' }), absent, 'invalid → today\'s config');
  } finally {
    console.warn = warn;
  }
}

console.log('call-time-zone: OK');
