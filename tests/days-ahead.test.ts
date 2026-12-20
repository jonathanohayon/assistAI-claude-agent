import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  FALLBACK_PCC_TEMPLATE,
  buildPerCallContext,
  daysAheadHeader,
  daysAheadLanguage,
  renderDaysAhead,
} from '../src/per-call-context.js';

// All clocks are fixed instants; nothing here reads the real time.
const at = (iso: string) => new Date(iso);

// ── 1. The exact block per language, Monday 30 Nov 2026 at 10:00 Jerusalem (UTC+2) ──
const NOV30 = at('2026-11-30T08:00:00Z');

assert.equal(
  renderDaysAhead(NOV30, 'fr'),
  [
    "- Aujourd'hui : lundi 30 novembre 2026 (`2026-11-30`)",
    '- Demain : mardi 1er décembre 2026 (`2026-12-01`)',
    '- mercredi 2 décembre 2026 (`2026-12-02`)',
    '- jeudi 3 décembre 2026 (`2026-12-03`)',
    '- vendredi 4 décembre 2026 (`2026-12-04`)',
    '- samedi 5 décembre 2026 (`2026-12-05`)',
    '- dimanche 6 décembre 2026 (`2026-12-06`)',
    '- lundi 7 décembre 2026 (`2026-12-07`)',
    'Pour dire une date à voix haute, recopie-la de cette liste ; ne la recalcule jamais.',
  ].join('\n'),
);
assert.equal(
  renderDaysAhead(NOV30, 'en'),
  [
    '- Today: Monday, November 30, 2026 (`2026-11-30`)',
    '- Tomorrow: Tuesday, December 1, 2026 (`2026-12-01`)',
    '- Wednesday, December 2, 2026 (`2026-12-02`)',
    '- Thursday, December 3, 2026 (`2026-12-03`)',
    '- Friday, December 4, 2026 (`2026-12-04`)',
    '- Saturday, December 5, 2026 (`2026-12-05`)',
    '- Sunday, December 6, 2026 (`2026-12-06`)',
    '- Monday, December 7, 2026 (`2026-12-07`)',
    'To say a date aloud, copy it from this list; never compute it.',
  ].join('\n'),
);
assert.equal(
  renderDaysAhead(NOV30, 'he'),
  [
    '- היום: יום שני, 30 בנובמבר 2026 (`2026-11-30`)',
    '- מחר: יום שלישי, 1 בדצמבר 2026 (`2026-12-01`)',
    '- יום רביעי, 2 בדצמבר 2026 (`2026-12-02`)',
    '- יום חמישי, 3 בדצמבר 2026 (`2026-12-03`)',
    '- יום שישי, 4 בדצמבר 2026 (`2026-12-04`)',
    '- יום שבת, 5 בדצמבר 2026 (`2026-12-05`)',
    '- יום ראשון, 6 בדצמבר 2026 (`2026-12-06`)',
    '- יום שני, 7 בדצמבר 2026 (`2026-12-07`)',
    'כדי לומר תאריך בקול, יש להעתיק אותו מהרשימה הזאת; אסור לחשב אותו.',
  ].join('\n'),
);

// ── 2. Language: unknown, missing or null → fr ──
for (const raw of [undefined, null, '', 'de', 'FR', 42]) {
  assert.equal(daysAheadLanguage(raw), 'fr', `language ${String(raw)} → fr`);
  assert.equal(renderDaysAhead(NOV30, raw), renderDaysAhead(NOV30, 'fr'));
}

// ── 3. Boundaries, in each language: the ISO list ──
const isoList = (now: Date, lang: string) =>
  [...renderDaysAhead(now, lang).matchAll(/\(`(\d{4}-\d{2}-\d{2})`\)/g)].map((m) => m[1]);
const consecutive = (from: string, n: number) => {
  const [y, m, d] = from.split('-').map(Number) as [number, number, number];
  return Array.from({ length: n }, (_, i) => new Date(Date.UTC(y, m - 1, d + i)).toISOString().slice(0, 10));
};
const cases: Array<[string, string, string]> = [
  // [what, instant, Jerusalem today]
  ['month end', '2026-11-30T08:00:00Z', '2026-11-30'],
  ['year end', '2026-12-31T10:00:00Z', '2026-12-31'],
  // Israel DST starts on the Friday before the last Sunday of March (26 Mar 2027).
  ['DST start week (last Friday of March)', '2027-03-25T10:00:00Z', '2027-03-25'],
  ['on the DST start day', '2027-03-26T01:30:00Z', '2027-03-26'],
  // DST ends on the last Sunday of October (25 Oct 2026).
  ['DST end week (last Sunday of October)', '2026-10-24T10:00:00Z', '2026-10-24'],
  ['on the DST end day', '2026-10-25T00:30:00Z', '2026-10-25'],
  // Winter (UTC+2): 21:59Z = 23:59 Jerusalem, 22:01Z = 00:01 the next day.
  ['winter, just before Jerusalem midnight', '2026-11-30T21:59:00Z', '2026-11-30'],
  ['winter, just after Jerusalem midnight', '2026-11-30T22:01:00Z', '2026-12-01'],
  // Summer (UTC+3): 20:59Z = 23:59 Jerusalem, 21:01Z = 00:01 the next day.
  ['summer, just before Jerusalem midnight', '2027-06-30T20:59:00Z', '2027-06-30'],
  ['summer, just after Jerusalem midnight', '2027-06-30T21:01:00Z', '2027-07-01'],
];
for (const [what, instant, today] of cases) {
  for (const lang of ['fr', 'he', 'en']) {
    assert.deepEqual(isoList(at(instant), lang), consecutive(today, 8), `${what} (${lang})`);
  }
}
// The year-end line itself, in each language.
const NEW_YEAR = at('2026-12-31T10:00:00Z');
assert.match(renderDaysAhead(NEW_YEAR, 'fr'), /^- Demain : vendredi 1er janvier 2027 \(`2027-01-01`\)$/m);
assert.match(renderDaysAhead(NEW_YEAR, 'en'), /^- Tomorrow: Friday, January 1, 2027 \(`2027-01-01`\)$/m);
assert.match(renderDaysAhead(NEW_YEAR, 'he'), /^- מחר: יום שישי, 1 בינואר 2027 \(`2027-01-01`\)$/m);
// The live bug: on Monday 30 Nov the line for tomorrow says Tuesday 1 December.
assert.match(renderDaysAhead(NOV30, 'fr'), /^- Demain : mardi 1er décembre 2026 \(`2026-12-01`\)$/m);

// ── 4. The weekday on each line is the one the tools derive from its ISO ──
// tools/business.ts reads an ISO date as a pure calendar day: new Date(`${iso}T00:00:00Z`).getUTCDay().
const WEEKDAYS: Record<string, string[]> = {
  fr: ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'],
  en: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  he: ['יום ראשון', 'יום שני', 'יום שלישי', 'יום רביעי', 'יום חמישי', 'יום שישי', 'יום שבת'],
};
for (const [, instant] of cases) {
  for (const lang of ['fr', 'he', 'en']) {
    const lines = renderDaysAhead(at(instant), lang).split('\n').filter((l) => l.startsWith('- '));
    assert.equal(lines.length, 8, 'today + 7 days');
    for (const line of lines) {
      const iso = /\(`(\d{4}-\d{2}-\d{2})`\)$/.exec(line)?.[1];
      assert.ok(iso, line);
      const toolDay = new Date(`${iso}T00:00:00Z`).getUTCDay();
      const [y, , d] = iso.split('-').map(Number) as [number, number, number];
      assert.ok(line.includes(WEEKDAYS[lang]![toolDay]!), `${line}: weekday = tools' weekday`);
      // and the day of month and year printed are the ISO's
      assert.ok(line.includes(String(y)), `${line}: year`);
      assert.match(line, new RegExp(`(^|[^0-9])${d}(er)?[^0-9]`), `${line}: day ${d}`);
    }
  }
}

// ── 5. Auto-append and in-place substitution ──
const CALLER = '0500000000';
const MAIN_FALLBACK_SHA256 = '9d04a3e71e679afdb0143e1e74eaf7067f17d27a72a86a4b6361fef43c115dee';
assert.equal(
  createHash('sha256').update(FALLBACK_PCC_TEMPLATE).digest('hex'),
  MAIN_FALLBACK_SHA256,
  'the fallback template is pinned (changed on purpose: caller-neutral wording, fix/caller-neutral-wording; the day-param date line, feat/day-resolver; the day_said date line, feat/day-said-required)',
);

/** main's assembly (verbatim replace chain) with main's clock formats, for a fixed instant. */
function mainOutput(template: string, now: Date, callerHintBlock: string): string {
  const fmt = (o: Intl.DateTimeFormatOptions, l = 'fr-FR') =>
    new Intl.DateTimeFormat(l, { timeZone: 'Asia/Jerusalem', ...o }).format(now);
  return (template.trim() || FALLBACK_PCC_TEMPLATE)
    .replaceAll('{date_fr}', fmt({ weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }))
    .replaceAll('{iso_date}', fmt({ year: 'numeric', month: '2-digit', day: '2-digit' }, 'en-CA'))
    .replaceAll('{time}', fmt({ hour: '2-digit', minute: '2-digit', hour12: false }))
    .replaceAll('{caller_hint_block}', callerHintBlock);
}

for (const lang of ['fr', 'he', 'en', undefined]) {
  // (a) The fallback (an "old" template: no {days_ahead}) → inserted after the time block.
  const fb = buildPerCallContext(CALLER, undefined, lang, NOV30);
  const inserted = `\n\n${daysAheadHeader(lang)}\n${renderDaysAhead(NOV30, lang)}`;
  assert.equal(fb.perCallContext.split(inserted).length, 2, 'the block appears exactly once');
  assert.equal(
    fb.perCallContext.replace(inserted, ''),
    mainOutput('', NOV30, fb.callerHintBlock),
    'minus the new block, byte-identical to main',
  );
  // placed right after the time block's closing separator, before the caller block
  const timeLine = fb.perCallContext.indexOf('- Heure locale : 10:00');
  const blockAt = fb.perCallContext.indexOf(inserted);
  const callerAt = fb.perCallContext.indexOf('**NUMÉRO DU CLIENT');
  assert.ok(timeLine >= 0 && timeLine < blockAt && blockAt < callerAt, 'after the time block, before the caller block');
  assert.ok(fb.perCallContext.slice(0, blockAt).endsWith('──────────────────────────────────────────'));
  // today's line in French is unchanged: {date_fr} still French, whatever the language
  assert.ok(fb.perCallContext.includes("- Aujourd'hui : lundi 30 novembre 2026 (`2026-11-30`)"));

  // (b) An admin template with no separator → appended at the end.
  const plain = 'Date: {date_fr} ({iso_date}) {time}\n{caller_hint_block}';
  const out = buildPerCallContext('', plain, lang, NOV30).perCallContext;
  assert.ok(out.endsWith(inserted), 'no separator after {time} → at the end');
  assert.equal(out.replace(inserted, ''), mainOutput(plain, NOV30, buildPerCallContext('', plain).callerHintBlock));

  // (c) A template with no {time} at all → at the end.
  const noTime = 'Rules only.';
  assert.equal(buildPerCallContext('', noTime, lang, NOV30).perCallContext, `Rules only.${inserted}`);

  // (d) A new template holding {days_ahead} → substituted in place, no header, no duplicate.
  const withPh = `${FALLBACK_PCC_TEMPLATE.trim()}\n\nJOURS :\n{days_ahead}`;
  const sub = buildPerCallContext(CALLER, withPh, lang, NOV30).perCallContext;
  const block = renderDaysAhead(NOV30, lang);
  assert.equal(sub.split(block).length, 2, 'block once');
  assert.ok(!sub.includes(daysAheadHeader(lang)), 'no auto header');
  assert.ok(!sub.includes('{days_ahead}'));
  assert.ok(sub.endsWith(`JOURS :\n${block}`));
  assert.equal(
    sub.replace(block, '{days_ahead}'),
    mainOutput(withPh, NOV30, fb.callerHintBlock),
    'the rest of a new template renders as main would',
  );
}

// The default clock still works (no fixed instant passed) and two-arg callers are unchanged in shape.
const live = buildPerCallContext('', undefined);
assert.ok(live.perCallContext.includes(daysAheadHeader('fr')));

console.log('days-ahead: all assertions passed');

// The per-call context never assumes the caller is a woman ("la cliente"):
// the caller is "la personne qui appelle", with or without a caller number.
for (const caller of [CALLER, '']) {
  const { perCallContext, callerHintBlock } = buildPerCallContext(caller, undefined, 'fr', NOV30);
  assert.doesNotMatch(`${perCallContext}\n${callerHintBlock}`, /la cliente/i, 'no "la cliente" in the per-call context');
}
