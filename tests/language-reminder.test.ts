// The per-turn language reminder (voice v2, VP Q5): the Hebrew reminder only
// with the language unlocked, on a Hebrew-capable engine, for >= 3 Hebrew
// words. The Latin reminder unchanged. Mock data only.
// Run with:  npx tsx tests/language-reminder.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  HEBREW_REMINDER,
  HEBREW_REMINDER_MIN_WORDS,
  LATIN_REMINDER,
  engineSpeaks,
  hebrewReminderGate,
  hebrewWordCount,
  languageReminder,
} from '../src/language-reminder.js';
import { sniffLang } from '../src/lang-sniff.js';
import type { RealtimeProvider } from '../src/realtime-provider.js';

const HE_1 = 'שלום';
const HE_2 = 'כן תודה';
const HE_3 = 'אני רוצה תור';
const HE_5 = 'אני רוצה לקבוע תור למחר';
const FR = 'Bonjour je voudrais un rendez-vous';

// ── Word count: Hebrew-script words only ──
assert.equal(hebrewWordCount(HE_1), 1);
assert.equal(hebrewWordCount(HE_2), 2);
assert.equal(hebrewWordCount(HE_3), 3);
assert.equal(hebrewWordCount(HE_5), 5);
assert.equal(hebrewWordCount(FR), 0);
assert.equal(hebrewWordCount('ok, כן, Tamara, תודה!'), 2);
assert.equal(hebrewWordCount('  אני,רוצה...תור  '), 3);
assert.equal(hebrewWordCount('צה״ל'), 1);
assert.equal(HEBREW_REMINDER_MIN_WORDS, 3);

// ── Engines: Hebrew = OpenAI Realtime only (tamara-voice DEFAULT_ENGINE_LANGUAGES) ──
assert.equal(engineSpeaks('openai', 'gpt-realtime-2.1', 'he'), true);
assert.equal(engineSpeaks('openai', undefined, 'he'), true);
for (const p of ['xai', 'gemini', 'openai_live'] as RealtimeProvider[]) {
  assert.equal(engineSpeaks(p, undefined, 'he'), false, p);
  assert.equal(engineSpeaks(p, undefined, 'fr'), true, `${p}: presence control, French is spoken`);
}

// ── The gate ──
const base = { languageLock: false, provider: 'openai' as RealtimeProvider, model: 'gpt-realtime-2.1', text: HE_5 };
assert.equal(hebrewReminderGate(base), 'sent');
assert.equal(hebrewReminderGate({ ...base, text: HE_3 }), 'sent');
assert.equal(hebrewReminderGate({ ...base, text: HE_2 }), 'short');
assert.equal(hebrewReminderGate({ ...base, text: HE_1 }), 'short');
assert.equal(hebrewReminderGate({ ...base, languageLock: true }), 'lock');
for (const p of ['xai', 'gemini', 'openai_live'] as RealtimeProvider[]) {
  assert.equal(hebrewReminderGate({ ...base, provider: p }), 'engine', p);
}

// ── One turn ──
const turn = (o: Partial<Parameters<typeof languageReminder>[0]> & { text: string }) =>
  languageReminder({
    userLang: sniffLang(o.text) ?? 'lat',
    lastLang: 'lat',
    languageLock: false,
    provider: 'openai',
    model: 'gpt-realtime-2.1',
    ...o,
  });
// Injected for a 5-word Hebrew turn on OpenAI (presence control of every absence below).
assert.deepEqual(turn({ text: HE_5 }), { directive: HEBREW_REMINDER, nextLang: 'he', logLine: '[lang_enforce] transition → he' });
// Not injected: a 1-word turn, under the lock, on Grok / Gemini / GPT-Live.
assert.deepEqual(turn({ text: HE_1 }), { directive: null, nextLang: 'lat', logLine: '[lang_enforce] skipped → he reason=short provider=openai' });
assert.equal(turn({ text: HE_5, languageLock: true }).directive, null);
assert.equal(turn({ text: HE_5, languageLock: true }).logLine, '[lang_enforce] skipped → he reason=lock provider=openai');
for (const provider of ['xai', 'gemini', 'openai_live'] as RealtimeProvider[]) {
  const r = turn({ text: HE_5, provider });
  assert.equal(r.directive, null, provider);
  assert.equal(r.nextLang, 'lat', `${provider}: a gated Hebrew turn is no transition`);
  assert.equal(r.logLine, `[lang_enforce] skipped → he reason=engine provider=${provider}`);
}
// The log line never carries the caller's words.
for (const t of [HE_1, HE_5]) for (const provider of ['openai', 'xai'] as RealtimeProvider[]) {
  assert.ok(!(turn({ text: t, provider }).logLine ?? '').includes(t));
}

// ── A whole conversation ──
function run(texts: string[], o: { provider?: RealtimeProvider; languageLock?: boolean } = {}): Array<string | null> {
  let last: 'he' | 'lat' | null = null;
  const out: Array<string | null> = [];
  for (const text of texts) {
    const r = languageReminder({
      userLang: sniffLang(text) ?? 'lat',
      lastLang: last,
      languageLock: o.languageLock ?? false,
      provider: o.provider ?? 'openai',
      model: 'gpt-realtime-2.1',
      text,
    });
    out.push(r.directive);
    last = r.nextLang;
  }
  return out;
}
// The OLD behaviour, verbatim (agent.ts before v2), as the oracle for calls without a gated turn.
function oldRun(texts: string[]): Array<string | null> {
  let last: 'he' | 'lat' | null = null;
  return texts.map((text) => {
    const userLang = sniffLang(text) ?? 'lat';
    const d = userLang !== last ? (userLang === 'he' ? '🇮🇱 RÉPONDS EN HÉBREU.' : '🇫🇷 RÉPONDS DANS LA LANGUE DE LA PERSONNE QUI APPELLE.') : null;
    last = userLang;
    return d;
  });
}
// Byte-identical texts.
assert.equal(HEBREW_REMINDER, '🇮🇱 RÉPONDS EN HÉBREU.');
assert.equal(LATIN_REMINDER, '🇫🇷 RÉPONDS DANS LA LANGUE DE LA PERSONNE QUI APPELLE.');
// Unlocked calls with no Hebrew, or only full Hebrew sentences on OpenAI: identical to the old code, on every engine for Latin-only.
const latinOnly = [FR, 'oui', '12', FR];
for (const provider of ['openai', 'xai', 'gemini', 'openai_live'] as RealtimeProvider[]) {
  assert.deepEqual(run(latinOnly, { provider }), oldRun(latinOnly));
  assert.deepEqual(run(latinOnly, { provider }), [LATIN_REMINDER, null, null, null], 'presence control: the Latin reminder unlocked');
  // Under the lock: no reminder at all, the Latin one included.
  assert.deepEqual(run(latinOnly, { provider, languageLock: true }), [null, null, null, null], `${provider} locked`);
  assert.deepEqual(run([FR, HE_5, FR, HE_5], { provider, languageLock: true }), [null, null, null, null], `${provider} locked, mixed`);
}
assert.equal(
  languageReminder({ userLang: 'lat', lastLang: null, languageLock: true, provider: 'openai', text: FR }).logLine,
  '[lang_enforce] skipped → lat reason=lock provider=openai',
);
const fullHe = [FR, HE_5, HE_3, FR, HE_5];
assert.deepEqual(run(fullHe), oldRun(fullHe));
assert.deepEqual(run(fullHe), [LATIN_REMINDER, HEBREW_REMINDER, null, LATIN_REMINDER, HEBREW_REMINDER]);
// Grok: the first-turn Latin reminder as before, then nothing (no Hebrew, no Latin back-switch).
assert.deepEqual(oldRun(fullHe), [LATIN_REMINDER, HEBREW_REMINDER, null, LATIN_REMINDER, HEBREW_REMINDER]);
assert.deepEqual(run(fullHe, { provider: 'xai' }), [LATIN_REMINDER, null, null, null, null]);
// Short Hebrew words in a French call (« שלום », a name): no switch, no back-switch.
assert.deepEqual(run([FR, HE_1, FR, HE_2, FR]), [LATIN_REMINDER, null, null, null, null]);
// A short Hebrew first turn: nothing; a full sentence then switches.
assert.deepEqual(run([HE_1, HE_5, FR]), [null, HEBREW_REMINDER, LATIN_REMINDER]);

// ── agent.ts wiring (source guard: agent.ts cannot run in a unit test) ──
const agent = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
assert.equal(agent.match(/const reminder = languageReminder\(\{/g)?.length, 1);
assert.equal(agent.match(/languageLock: profile\.languageLock,\n\s+provider: engine\.provider,\n\s+model: engine\.model,/g)?.length, 1, 'the served engine, live');
const SENSOR = "'🇮🇱 RÉPONDS EN HÉBREU.'";
assert.ok(readFileSync(new URL('../src/language-reminder.ts', import.meta.url), 'utf8').includes(SENSOR), 'presence control: the sensor sees the literal');
assert.ok(!agent.includes(SENSOR), 'no ungated Hebrew reminder left in agent.ts');
assert.equal(agent.match(/this\.lastUserLang = reminder\.nextLang;/g)?.length, 1);

console.log('ALL LANGUAGE REMINDER TESTS PASSED');
