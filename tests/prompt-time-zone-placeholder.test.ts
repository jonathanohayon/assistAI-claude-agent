// The per-call context template may write the call's zone as `{timeZone}`
// (the web's default does once the web PR lands); stored templates keep the
// old literal `Asia/Jerusalem`. Both forms are handled: the placeholder is
// always replaced by the call's zone (default included), the literal only for
// a non-default zone. Default zone + literal → byte-identical to main
// (fixtures/per-call-context-main.json); default zone + placeholder →
// byte-identical to the literal version. Fixed clocks only; mock data.
// Run with:  npx tsx tests/prompt-time-zone-placeholder.test.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const { DEFAULT_TIME_ZONE, FALLBACK_PCC_TEMPLATE, TIME_ZONE_PLACEHOLDER, buildPerCallContext } = await import(
  '../src/per-call-context.js'
);

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const at = (iso: string) => new Date(iso);
const JLM = 'Asia/Jerusalem';
const PARIS = 'Europe/Paris';
const NOW = at('2026-12-05T22:30:00Z'); // Jerusalem 00:30 Sun · Paris 23:30 Sat

assert.equal(TIME_ZONE_PLACEHOLDER, '{timeZone}');
assert.equal(DEFAULT_TIME_ZONE, JLM);

// The literal fallback and its placeholder twin (what the web default becomes).
const LITERAL = FALLBACK_PCC_TEMPLATE;
const PLACEHOLDER = LITERAL.replaceAll(JLM, '{timeZone}');
assert.equal(LITERAL.split(JLM).length - 1, 2, 'the fallback states the zone twice');
assert.equal(PLACEHOLDER.split('{timeZone}').length - 1, 2);
assert.ok(!PLACEHOLDER.includes(JLM));

// ── 1. Byte-identical to main: literal + default, and placeholder + default ──
const main = JSON.parse(readFileSync(new URL('./fixtures/per-call-context-main.json', import.meta.url), 'utf8')) as {
  contexts: Record<string, string>;
};
const literalTemplates: Record<string, string | undefined> = {
  fallback: undefined,
  custom: '**Heure** {date_fr} {iso_date} {time}\n──────\nFin\n{caller_hint_block}',
  withDays: 'Jours :\n{days_ahead}\n{date_fr} / {time} / {caller_hint_block}',
};
let checked = 0;
for (const [key, hash] of Object.entries(main.contexts)) {
  const [iso, lang, tn, caller] = key.split('|') as [string, string, string, string];
  const c = caller === 'nocaller' ? '' : caller;
  const l = lang === 'none' ? undefined : lang;
  for (const zone of [undefined, JLM]) {
    // Literal (stored templates): unchanged.
    assert.equal(sha(buildPerCallContext(c, literalTemplates[tn], l, at(iso), zone).perCallContext), hash, `${key} literal`);
    if (tn === 'fallback') {
      // Served as an override (trimmed, as the web's template is), the
      // placeholder twin renders the same bytes as the literal.
      assert.equal(
        buildPerCallContext(c, PLACEHOLDER, l, at(iso), zone).perCallContext,
        buildPerCallContext(c, LITERAL, l, at(iso), zone).perCallContext,
        `${key} placeholder = literal`,
      );
    }
    checked++;
  }
}
assert.ok(checked >= 120 * 2, 'every captured context checked');

// ── 2. Placeholder × {default, Paris}; literal × {default, Paris} ──
for (const [name, tpl] of [
  ['placeholder', PLACEHOLDER],
  ['literal', LITERAL],
] as const) {
  for (const zone of [undefined, JLM, PARIS]) {
    const want = zone ?? JLM;
    const out = buildPerCallContext('0585001007', tpl, 'fr', NOW, zone).perCallContext;
    assert.ok(out.includes(`**CONTEXTE TEMPOREL (${want})**`), `${name} ${String(zone)}: header`);
    assert.ok(out.includes(`- Fuseau de référence : ${want} (`), `${name} ${String(zone)}: reference line`);
    assert.ok(!out.includes('{timeZone}'), `${name} ${String(zone)}: no raw placeholder`);
    if (want === PARIS) assert.ok(!out.includes(JLM), `${name} Paris: no Jerusalem left`);
  }
  // Same output whichever form, in Paris too.
  assert.equal(
    buildPerCallContext('0585001007', tpl, 'he', NOW, PARIS).perCallContext,
    buildPerCallContext('0585001007', LITERAL, 'he', NOW, PARIS).perCallContext,
    `${name}: Paris output identical to the literal's`,
  );
}

// ── 3. Both forms in one template, every occurrence replaced ──
{
  const tpl = 'A {timeZone} B Asia/Jerusalem C {timeZone}{timeZone} — {iso_date} {time}\n──\n{caller_hint_block}';
  const paris = buildPerCallContext('', tpl, 'fr', NOW, PARIS).perCallContext;
  assert.ok(paris.startsWith('A Europe/Paris B Europe/Paris C Europe/ParisEurope/Paris — 2026-12-05 23:30'), paris.slice(0, 80));
  const jlm = buildPerCallContext('', tpl, 'fr', NOW).perCallContext;
  assert.ok(jlm.startsWith('A Asia/Jerusalem B Asia/Jerusalem C Asia/JerusalemAsia/Jerusalem — 2026-12-06 00:30'), jlm.slice(0, 80));
}

// ── 4. Unknown / near-miss placeholders are left untouched ──
{
  const tpl = '{timezone} {time_zone} {TimeZone} { timeZone } {timeZone — {time}';
  const out = buildPerCallContext('', tpl, 'fr', NOW, PARIS).perCallContext;
  assert.ok(out.startsWith('{timezone} {time_zone} {TimeZone} { timeZone } {timeZone — 23:30'), out.slice(0, 80));
}

// ── 5. The caller block is never rewritten by the placeholder pass ──
{
  const tpl = '{timeZone}\n{caller_hint_block}';
  const a = buildPerCallContext('0585001007', tpl, 'fr', NOW, PARIS);
  assert.ok(a.perCallContext.startsWith(`Europe/Paris\n${a.callerHintBlock}`));
}

console.log('prompt-time-zone-placeholder: OK');
