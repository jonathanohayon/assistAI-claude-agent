// The account's primary language reaches the call. fetchConfig used to drop
// `primaryLanguage` from the web payload, so every reader fell back to its own
// default ('fr' everywhere since #46). Now a supported code is
// copied; absent or invalid → no key, i.e. today's config byte for byte.
// Mock data only; every HTTP call is a stubbed fetch.
// Run with:  npx tsx tests/primary-language.test.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { CALL_START_LANGUAGES } from 'tamara-voice/catalogue';
import { languageRule } from 'tamara-voice/engine';

process.env['INTERNAL_SECRET'] = 'mock';
process.env['APP_URL'] = 'http://web.test';

const { fetchConfig, primaryLanguageField } = await import('../src/config-fetcher.js');
const { DEFAULT_VOICE_PROFILE, mapGemini, mapGrok, mapOpenAI, profileInstructions } = await import('../src/voice-profile.js');
const { geminiLiveOptions, providerLanguageWarning } = await import('../src/realtime-provider.js');
const { stallLine } = await import('../src/agent-webhook.js');
const { apologyLine } = await import('../src/brain-mode.js');
const { buildClientAgentRequest } = await import('../src/client-agent.js');
const { callerLanguageOf } = await import('../src/caller-turn.js');
type FetchedConfig = Awaited<ReturnType<typeof fetchConfig>>;

// ── 1. primaryLanguageField: valid → copied, anything else → no key ──
for (const l of ['fr', 'he', 'en'] as const) assert.deepEqual(primaryLanguageField(l), { primaryLanguage: l }, l);
for (const bad of [undefined, null, '', 'de', 'FR', 'he-IL', ' fr', 1, {}, ['fr']]) {
  assert.deepEqual(primaryLanguageField(bad), {}, `invalid ${JSON.stringify(bad)} → no key`);
}

// ── 2. fetchConfig copies it from the tenant payload ──
let payload: Record<string, unknown> = {};
globalThis.fetch = (async (url: string) => {
  const path = new URL(url).pathname;
  if (path.startsWith('/api/vox')) return new Response('{}', { status: 404 });
  if (path === '/api/events') return new Response('{"ok":true}', { status: 200 });
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const BASE = { instructions: 'Mock tenant prompt.', agentName: 'Mock', voice: 'marin', speed: 1 };
const ORIGINS = [
  { kind: 'sip', calledNumber: '+97220000000', channel: 'pstn' },
  { kind: 'web', userId: 'mock-user' },
  { kind: 'campaign', campaignId: 'mock-c', contactId: 'mock-k', userId: '' },
  { kind: 'outbound_test', agentId: 'mock-a' },
] as const;
const load = async (lang: unknown, origin: (typeof ORIGINS)[number] = ORIGINS[0]): Promise<FetchedConfig> => {
  payload = lang === ABSENT ? { ...BASE } : { ...BASE, primaryLanguage: lang };
  return fetchConfig(origin as never);
};
const ABSENT = Symbol('absent');

// Today's config: the payload without the field. The fix must leave it as is.
const today = await load(ABSENT);
assert.equal('primaryLanguage' in today, false, 'absent field → no key');

for (const origin of ORIGINS) {
  for (const l of ['fr', 'he', 'en'] as const) {
    const cfg = await load(l, origin);
    assert.equal(cfg.primaryLanguage, l, `${origin.kind} ${l}: copied`);
    // Only that key differs from the absent-field config.
    const { primaryLanguage: _l, ...rest } = cfg;
    assert.deepEqual(rest, await load(ABSENT, origin), `${origin.kind} ${l}: nothing else changes`);
  }
  for (const bad of [ABSENT, null, '', 'de', 'FR']) {
    const cfg = await load(bad, origin);
    assert.equal('primaryLanguage' in cfg, false, `${origin.kind} ${String(bad)}: no key`);
    // Byte-identical to today's config for this origin.
    assert.equal(JSON.stringify(cfg), JSON.stringify(await load(ABSENT, origin)), `${origin.kind} ${String(bad)}: identical`);
  }
}

// ── 3. Every language-dependent setting of a call, from the config ──
// The mapping functions are the real ones agent.ts calls. The inline reads in
// agent.ts (`cfg.primaryLanguage ?? 'fr'`) are mirrored here; section 4
// pins them to the source so this table cannot drift from the code.
const D = DEFAULT_VOICE_PROFILE;
function settings(cfg: FetchedConfig) {
  const ctx = { model: cfg.model, speed: cfg.speed, primaryLanguage: cfg.primaryLanguage, webhookMode: false };
  const fr = cfg.primaryLanguage ?? 'fr'; // agent.ts: speakVerbatim, legacy webhook, client-agent opening
  // agent.ts callerLanguage(): T5c voice turns AND the lead tool (caller not speaking Hebrew).
  const caller = callerLanguageOf('Bonjour, une question.', cfg.primaryLanguage);
  return {
    openaiTranscriptionLanguage: mapOpenAI(D, ctx).transcriptionLanguage,
    geminiLanguage: mapGemini(D, ctx).language,
    geminiLiveOptionsLanguage: geminiLiveOptions(cfg, {}).language,
    grokMapped: mapGrok(D, ctx),
    grokHebrewWarning: providerLanguageWarning('xai', cfg.primaryLanguage),
    languageLockLine: profileInstructions({ ...D, languageLock: true }, 'openai', ctx),
    defaultProfileInstructions: profileInstructions(D, 'openai', ctx),
    speakVerbatimTtsLanguage: fr,
    legacyWebhookLanguage: fr,
    legacyWebhookStall: stallLine(fr),
    clientAgentOpeningLanguage: fr,
    clientAgentVoiceLanguage: caller,
    clientAgentVoiceRequest: buildClientAgentRequest({ callId: 'mock', turnId: 1, language: caller, question: 'q', callerSaid: 'q', history: [] }).language,
    clientAgentVoiceStall: stallLine(caller),
    clientAgentVoiceApology: apologyLine(caller),
    leadToolLanguage: caller,
    leadToolStall: stallLine(caller),
    leadToolTtsLanguage: caller,
    // A Hebrew-speaking caller switches to 'he' whatever the account language.
    callerSpeaksHebrew: callerLanguageOf('שלום, יש לי שאלה', cfg.primaryLanguage),
  };
}

// BEFORE: what EVERY tenant call got until now (the field was never copied).
const BEFORE = {
  openaiTranscriptionLanguage: 'fr',
  geminiLanguage: 'fr-FR',
  geminiLiveOptionsLanguage: 'fr-FR',
  grokMapped: {},
  grokHebrewWarning: null,
  // Voice v2 (tamara-voice 0.6.0): the lock line is block B's lock text in the call language.
  languageLockLine:
    "### Voice profile\n- Langue : parle uniquement en français pendant tout l'appel, même si ton interlocuteur parle une autre langue ou te demande de changer.\n  - Si ton interlocuteur parle une autre langue ou te demande de changer, dis-lui une seule fois, poliment, que tu ne peux répondre qu'en français, puis continue en français.",
  defaultProfileInstructions: '',
  speakVerbatimTtsLanguage: 'fr',
  legacyWebhookLanguage: 'fr',
  legacyWebhookStall: 'Un instant, je vérifie.',
  clientAgentOpeningLanguage: 'fr',
  clientAgentVoiceLanguage: 'fr',
  clientAgentVoiceRequest: 'fr',
  clientAgentVoiceStall: 'Un instant, je vérifie.',
  clientAgentVoiceApology: "Désolée, je n'arrive pas à vérifier pour le moment. Pouvez-vous répéter ?",
  leadToolLanguage: 'fr',
  leadToolStall: 'Un instant, je vérifie.',
  leadToolTtsLanguage: 'fr',
  callerSpeaksHebrew: 'he',
};
const STALL = { fr: 'Un instant, je vérifie.', he: 'רגע אחד, אני בודקת.', en: 'One moment, let me check.' };
const APOLOGY = {
  fr: "Désolée, je n'arrive pas à vérifier pour le moment. Pouvez-vous répéter ?",
  he: 'סליחה, אני לא מצליחה לבדוק כרגע. אפשר לחזור על זה?',
  en: "Sorry, I can't check that right now. Could you say it again?",
};
const NAME = { fr: 'French', he: 'Hebrew', en: 'English' };
const BCP = { fr: 'fr-FR', he: 'he-IL', en: 'en-US' };
const after = (l: 'fr' | 'he' | 'en') => ({
  openaiTranscriptionLanguage: l,
  geminiLanguage: BCP[l],
  geminiLiveOptionsLanguage: BCP[l],
  grokMapped: {},
  grokHebrewWarning: l === 'he' ? 'Grok Voice does not list Hebrew as a supported language; quality may be poor' : null,
  languageLockLine: `### Voice profile\n${languageRule({ call: l, supported: [l], lock: true, lang: l }).split('\n').map((x, i) => (i === 0 ? `- ${x}` : `  ${x}`)).join('\n')}`,
  defaultProfileInstructions: '',
  speakVerbatimTtsLanguage: l,
  legacyWebhookLanguage: l,
  legacyWebhookStall: STALL[l],
  clientAgentOpeningLanguage: l,
  clientAgentVoiceLanguage: l,
  clientAgentVoiceRequest: l,
  clientAgentVoiceStall: STALL[l],
  clientAgentVoiceApology: APOLOGY[l],
  leadToolLanguage: l,
  leadToolStall: STALL[l],
  leadToolTtsLanguage: l,
  callerSpeaksHebrew: 'he',
});

// Absent / invalid: byte-identical to BEFORE (the snapshot of today's call).
for (const bad of [ABSENT, null, 'de']) {
  assert.equal(JSON.stringify(settings(await load(bad))), JSON.stringify(BEFORE), `${String(bad)}: settings unchanged`);
}
for (const l of ['fr', 'he', 'en'] as const) assert.deepEqual(settings(await load(l)), after(l), `${l}: settings`);

// fr accounts: no change anywhere (every reader already defaults to 'fr').
const frBefore = BEFORE as Record<string, unknown>;
const frAfter = settings(await load('fr')) as Record<string, unknown>;
const changedForFr = Object.keys(frAfter).filter((k) => JSON.stringify(frAfter[k]) !== JSON.stringify(frBefore[k]));
assert.deepEqual(changedForFr, [], 'fr: no setting changes');

// ── 4. Source guards: the readers and their fallbacks are the ones above ──
const agentSrc = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
const count = (s: string) => agentSrc.split(s).length - 1;
// Six since the turn reports to the decommissioned vox service were removed
// (their `language` field was the seventh reader; it reached no call setting).
assert.equal(count("cfg.primaryLanguage ?? 'fr'"), 6, "agent.ts: six 'fr' fallbacks");
assert.equal(count("cfg.primaryLanguage ?? 'en'"), 0, "agent.ts: no 'en' fallback");
assert.equal(count('callerLanguageOf('), 1, 'agent.ts: one callerLanguage source (voice + lead)');
// + 1 (#671): the GPT-Live Hebrew net, gptLiveHebrewFallback(provider, cfg.primaryLanguage): GPT-Live never takes a Hebrew call.
// + 1 (voice v2, VP Q10): the prompt's language for the voice-profile lock line,
// promptLanguage(cfg.primaryLanguage || 'fr') (tests/voice-v2-wiring.test.ts).
assert.equal(count("promptLanguage: promptLanguage(cfg.primaryLanguage || 'fr'),"), 1, 'agent.ts: the prompt language');
assert.equal(count('cfg.primaryLanguage'), 16, 'agent.ts: no reader outside this table');
// The 14th: the calendar tools read every date back in the days-ahead list's
// language (src/date-readback.ts, its own 'fr' fallback, tests/date-readback.test.ts).
assert.equal(count('language: cfg.primaryLanguage,\n      timeZone: cfg.timeZone,\n    });'), 1, 'agent.ts: calendar read-back language');
// The 13th: the provider-refusal message picks its recording with its own
// 'fr' fallback (src/refusal-message.ts refusalLanguage, tests/refusal-message.test.ts).
// B: built per provider (the one that refused last), same language reader.
assert.equal(count('createRefusalMessage({\n        provider,\n        primaryLanguage: cfg.primaryLanguage,'), 1, 'agent.ts: refusal message language');
// The per-call context reads it for the days-ahead list only (its own 'fr' fallback,
// tests/days-ahead.test.ts); the rest of that context stays language-blind.
// The call's zone follows it (tests/call-time-zone.test.ts).
assert.equal(count('buildPerCallContext(localFromNumber, cfg.perCallContextTemplate, cfg.primaryLanguage, new Date(), cfg.timeZone)'), 1, 'agent.ts: days-ahead language');
// The pre-rendered opener and the lang_enforce directive do not read it.
for (const f of ['../src/greeting-player.ts']) {
  assert.doesNotMatch(readFileSync(new URL(f, import.meta.url), 'utf8'), /primaryLanguage/, `${f} does not read it`);
}
// Voice v2: the directive moved to src/language-reminder.ts (gated by lock / engine / length, never by the primary language).
const reminderSrc = readFileSync(new URL('../src/language-reminder.ts', import.meta.url), 'utf8');
assert.match(reminderSrc, /'🇮🇱 RÉPONDS EN HÉBREU\.'/, 'presence control: the Hebrew directive is there');
assert.match(reminderSrc, /'🇫🇷 RÉPONDS DANS LA LANGUE DE LA PERSONNE QUI APPELLE\.'/, 'presence control: the Latin directive is there');
assert.doesNotMatch(reminderSrc, /primaryLanguage/, 'lang_enforce is sniffed, not configured');
assert.match(agentSrc, /const userLang: 'he' \| 'lat' = sniffLang\(text\) \?\? 'lat';\n[\s\S]{0,800}languageReminder\(\{\n\s+userLang,/, 'lang_enforce reads the sniffed turn');

// ── 5. The accepted set IS tamara-voice's CALL_START_LANGUAGES ──
// primaryLanguageField reads the shared constant (no local copy): exactly the
// languages a call can start in are accepted, everything else gives no key.
assert.deepEqual([...CALL_START_LANGUAGES], ['fr', 'he', 'en'], 'CALL_START_LANGUAGES is fr / he / en');
for (const l of CALL_START_LANGUAGES) assert.deepEqual(primaryLanguageField(l), { primaryLanguage: l }, `${l} accepted`);
for (const bad of ['es', 'ar', 'ru', '', 'FR', 'He', ' en', null, undefined, 0, 1, NaN, true, {}, ['fr']]) {
  assert.deepEqual(primaryLanguageField(bad), {}, `${JSON.stringify(bad)} refused → no key`);
}
const cfSrc = readFileSync(new URL('../src/config-fetcher.ts', import.meta.url), 'utf8');
assert.match(cfSrc, /import \{ isCallStartLanguage, type CallStartLanguage \} from 'tamara-voice\/catalogue';/, 'config-fetcher imports the shared constant');
assert.doesNotMatch(cfSrc, /\[\s*'fr',\s*'he',\s*'en'\s*\]/, 'config-fetcher keeps no local copy of the list');

// ── 6. The served config is byte-identical to main for every input ──
// fixtures/primary-language-config-main.json: sha256 of JSON.stringify(fetchConfig())
// per origin × primaryLanguage input, captured with main's config-fetcher (the
// local list) before the switch to the shared constant. Re-capture only on main:
//   CAPTURE_PRIMARY_LANGUAGE_FIXTURE=1 npx tsx tests/primary-language.test.ts
const PL_FIXTURE = new URL('./fixtures/primary-language-config-main.json', import.meta.url);
const PL_ORIGINS = [
  { kind: 'sip', calledNumber: '+15550000000', channel: 'pstn' },
  { kind: 'web', userId: 'mock-user' },
  { kind: 'campaign', campaignId: 'mock-c', contactId: 'mock-k', userId: '' },
  { kind: 'outbound_test', agentId: 'mock-a' },
] as const;
const PL_INPUTS: Array<[string, unknown]> = [
  ['absent', ABSENT], ['fr', 'fr'], ['he', 'he'], ['en', 'en'], ['es', 'es'], ['ar', 'ar'], ['ru', 'ru'],
  ['empty', ''], ['FR', 'FR'], [' fr', ' fr'], ['he-IL', 'he-IL'], ['null', null], ['n0', 0], ['n1', 1],
  ['true', true], ['obj', {}], ['arr', ['fr']],
];
const CAPTURE_PL = process.env['CAPTURE_PRIMARY_LANGUAGE_FIXTURE'] === '1';
const { LEGACY_DEFAULT_OPENAI_MODEL, resolveOpenaiModel } = await import('tamara-voice/catalogue');
const OFFERED = resolveOpenaiModel(undefined);
assert.notEqual(OFFERED, LEGACY_DEFAULT_OPENAI_MODEL, 'the catalogue offers a model newer than the marker');
assert.equal('model' in BASE, false, 'the mock payload carries no model (so the worker default is served)');
const served: Record<string, string> = {};
for (const origin of PL_ORIGINS) {
  for (const [name, value] of PL_INPUTS) {
    const cfg = await load(value, origin as never);
    // ONE declared transform (the fixture stays untouched): the mock payload
    // (BASE) carries no `model`, so every case serves the worker's OWN default
    // model. Main served the default marker as-is; this branch serves the
    // catalogue's offered latest (src/default-realtime-model.ts). Undo exactly
    // that one leaf before hashing; every other byte must equal main's.
    assert.equal(cfg.model, OFFERED, `${origin.kind}|${name}: the worker's default = the offered latest`);
    const asMain = CAPTURE_PL ? cfg : { ...cfg, model: LEGACY_DEFAULT_OPENAI_MODEL };
    served[`${origin.kind}|${name}`] = createHash('sha256').update(JSON.stringify(asMain)).digest('hex');
  }
}
if (process.env['CAPTURE_PRIMARY_LANGUAGE_FIXTURE'] === '1') {
  writeFileSync(PL_FIXTURE, `${JSON.stringify({ cases: served }, null, 1)}\n`);
  console.log(`captured ${Object.keys(served).length} cases`);
} else {
  const plMain = JSON.parse(readFileSync(PL_FIXTURE, 'utf8')) as { cases: Record<string, string> };
  assert.deepEqual(Object.keys(served).sort(), Object.keys(plMain.cases).sort(), 'same case set as main');
  for (const [key, hash] of Object.entries(plMain.cases)) assert.equal(served[key], hash, `${key}: served config = main's, model transform only`);
  assert.equal(Object.keys(plMain.cases).length, PL_ORIGINS.length * PL_INPUTS.length);
}

console.log('primary-language: all assertions passed');
