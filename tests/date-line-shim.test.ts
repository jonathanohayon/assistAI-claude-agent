// The per-call context's "compute the date yourself" line is replaced at
// render time by the "day_said" line (TEMPORARY shim in
// src/per-call-context.ts, until the stored templates are edited in admin).
//
//  - exact-sentence match only, for the two known wordings (web default /
//    stored, and the worker's former default copy) AND the previous
//    replacement (feat/day-resolver's "pass `day`" line), all → the newest;
//  - a template holding neither sentence (or an edited variant) renders
//    byte-identical to main (fixtures/date-line-shim-main.json, captured from
//    main's buildPerCallContext);
//  - a template holding one: main's output with exactly that sentence
//    replaced, nothing else;
//  - silent: no console output while rendering.
// Fixed clocks; mock data. Run with:  npx tsx tests/date-line-shim.test.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const { buildPerCallContext, COMPUTE_DATE_SENTENCES, DAY_PARAM_SENTENCE, DAY_SAID_SENTENCE, FALLBACK_PCC_TEMPLATE, REPLACED_DATE_SENTENCES, withDaySaidSentence } = await import(
  '../src/per-call-context.js'
);

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const WEB_SENTENCE =
  'Quand ton interlocuteur dit "demain", "lundi prochain", "dans 2 semaines", etc. → calcule la date YYYY-MM-DD à partir d\'aujourd\'hui ci-dessus AVANT d\'appeler un tool. Ne demande JAMAIS la date complète, ce serait étrange ("c\'est quel jour aujourd\'hui ?").';
const WORKER_SENTENCE =
  'Quand la personne qui appelle dit "demain", "lundi prochain", "dans 2 semaines", etc. → calcule la date YYYY-MM-DD à partir d\'aujourd\'hui ci-dessus AVANT d\'appeler un tool. Ne demande JAMAIS la date complète à la personne qui appelle, ce serait étrange ("c\'est quel jour aujourd\'hui ?").';
// feat/day-resolver's replacement line: now replaced in its turn.
const DAY_PARAM_LINE =
  'Pour un jour dit par la personne (aujourd\'hui, demain, un jour de la semaine), passe `day` au tool au lieu de calculer une date ; ne passe `date` que si la personne a dit une date précise. Ne demande JAMAIS la date complète, ce serait étrange ("c\'est quel jour aujourd\'hui ?").';
// The newest line (also the web default line to copy verbatim).
const NEW_SENTENCE =
  'Pour un jour dit par la personne, indique dans day_said ce que la personne a dit (today, tomorrow, day_after_tomorrow, mon…sun ; next_said = true si elle a dit « prochain ») au lieu de calculer une date ; ne passe `date` qu\'avec day_said = explicit_date, quand la personne a dit une date précise. Ne demande JAMAIS la date complète, ce serait étrange ("c\'est quel jour aujourd\'hui ?").';

assert.deepEqual([...COMPUTE_DATE_SENTENCES], [WEB_SENTENCE, WORKER_SENTENCE]);
assert.equal(DAY_PARAM_SENTENCE, DAY_PARAM_LINE);
assert.deepEqual([...REPLACED_DATE_SENTENCES], [WEB_SENTENCE, WORKER_SENTENCE, DAY_PARAM_LINE]);
assert.equal(DAY_SAID_SENTENCE, NEW_SENTENCE);
// The worker's own default already holds the new sentence, none of the old ones.
assert.ok(FALLBACK_PCC_TEMPLATE.includes(NEW_SENTENCE));
assert.ok(!FALLBACK_PCC_TEMPLATE.includes('calcule la date'));
assert.ok(!FALLBACK_PCC_TEMPLATE.includes(DAY_PARAM_LINE));
// A template holding feat/day-resolver's line (a template copied from it):
// exactly that sentence replaced by the newest, nothing else.
{
  const tpl = `Avant\n${DAY_PARAM_LINE}\nAprès ${DAY_PARAM_LINE}`;
  assert.equal(withDaySaidSentence(tpl), `Avant\n${NEW_SENTENCE}\nAprès ${NEW_SENTENCE}`);
  // Each old sentence alone → the newest, and the newest is a fixed point.
  for (const old of [WEB_SENTENCE, WORKER_SENTENCE, DAY_PARAM_LINE]) assert.equal(withDaySaidSentence(`x ${old} y`), `x ${NEW_SENTENCE} y`);
  assert.equal(withDaySaidSentence(`x ${NEW_SENTENCE} y`), `x ${NEW_SENTENCE} y`);
  // A trailing-character edit of feat/day-resolver's line is not matched.
  const edited = `x ${DAY_PARAM_LINE.slice(0, -1)} y`;
  assert.equal(withDaySaidSentence(edited), edited);
  // Rendered through buildPerCallContext: only the sentence differs.
  const at = new Date('2026-12-08T03:52:00Z');
  const withOld = buildPerCallContext('', `Heure {time}\n${DAY_PARAM_LINE}\n{caller_hint_block}`, 'fr', at).perCallContext;
  const withNew = buildPerCallContext('', `Heure {time}\n${NEW_SENTENCE}\n{caller_hint_block}`, 'fr', at).perCallContext;
  assert.equal(withOld, withNew);
}

const fx = JSON.parse(readFileSync(new URL('./fixtures/date-line-shim-main.json', import.meta.url), 'utf8')) as {
  templates: Record<string, string | null>;
  renders: Record<string, string>;
};
// The captured templates are what this test says they are.
assert.ok(fx.templates['webDefault']!.includes(WEB_SENTENCE));
assert.ok(fx.templates['workerVariantStored']!.includes(WORKER_SENTENCE));
assert.equal(fx.templates['bothSentences']!.split(WEB_SENTENCE).length - 1, 2);
for (const name of ['neither', 'neitherLong', 'editedVariant', 'sentenceTrailingEdit']) {
  const t = fx.templates[name]!;
  assert.ok(!REPLACED_DATE_SENTENCES.some((s: string) => t.includes(s)), `${name} holds none of the sentences`);
  assert.equal(withDaySaidSentence(t), t, `${name}: untouched`);
}
assert.ok(fx.templates['editedVariant']!.includes('Quand ton interlocutrice dit'), 'an edited variant');
assert.ok(fx.templates['sentenceTrailingEdit']!.includes(WEB_SENTENCE.slice(0, -1)), 'the sentence minus its last character');

// Silent: nothing written while rendering.
const sinks = ['log', 'info', 'warn', 'error', 'debug'] as const;
const saved = sinks.map((k) => console[k]);
const realWrite = process.stdout.write.bind(process.stdout);
const realErrWrite = process.stderr.write.bind(process.stderr);
let written = 0;
const render = (tpl: string | null, lang: string, iso: string, zone: string | undefined): string => {
  sinks.forEach((k) => {
    console[k] = () => {
      written++;
    };
  });
  process.stdout.write = (() => {
    written++;
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = (() => {
    written++;
    return true;
  }) as typeof process.stderr.write;
  try {
    return buildPerCallContext('0500000000', tpl ?? undefined, lang, new Date(iso), zone).perCallContext;
  } finally {
    sinks.forEach((k, i) => {
      console[k] = saved[i]!;
    });
    process.stdout.write = realWrite;
    process.stderr.write = realErrWrite;
  }
};

let identical = 0;
let rewritten = 0;
for (const [key, mainHash] of Object.entries(fx.renders)) {
  const [name, iso, lang, zone] = key.split('|') as [string, string, string, string];
  const tpl = fx.templates[name]!;
  const out = render(tpl, lang, iso, zone === 'none' ? undefined : zone);
  if (['neither', 'neitherLong', 'editedVariant', 'sentenceTrailingEdit'].includes(name)) {
    assert.equal(sha(out), mainHash, `${key}: byte-identical to main`);
    identical++;
    continue;
  }
  // A template with a sentence: main's output with exactly those sentences replaced.
  assert.ok(!out.includes('calcule la date YYYY-MM-DD'), `${key}: no compute-the-date line left`);
  let back = out;
  if (name === 'fallback') back = out.replace(NEW_SENTENCE, WORKER_SENTENCE);
  else if (name === 'webDefault') back = out.replace(NEW_SENTENCE, WEB_SENTENCE);
  else if (name === 'workerVariantStored') back = out.replace(NEW_SENTENCE, WORKER_SENTENCE);
  else if (name === 'bothSentences') {
    // Template order: web, worker, then web again.
    const parts = out.split(NEW_SENTENCE);
    assert.equal(parts.length, 4, `${key}: three replacements`);
    back = parts[0]! + WEB_SENTENCE + parts[1]! + WORKER_SENTENCE + parts[2]! + WEB_SENTENCE + parts[3]!;
  } else assert.fail(`unexpected template ${name}`);
  assert.equal(sha(back), mainHash, `${key}: main with the sentence replaced`);
  rewritten++;
}
assert.equal(written, 0, 'no log line while rendering');
assert.ok(identical >= 48 && rewritten >= 48, `${identical} identical, ${rewritten} rewritten`);

console.log('date-line-shim: all assertions passed');
