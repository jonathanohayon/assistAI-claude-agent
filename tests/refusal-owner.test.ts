// A2b: the account's owner (or an admin) hears WHY the provider refused.
// The web serves `callerIsAccountStaff` on inbound payloads; only a literal
// true plays the owner variant: owner_credits when #67 classified a refusal
// on this call as credits (credits / team_blocked), owner_generic otherwise.
// {provider} comes from OUR provider field (one file per provider), never
// the plugin's text. A missing owner file → the neutral one, logged.
// Mock audio and a mocked web only, no network.
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { APIError, APIStatusError } from '@livekit/agents';

import type { RealtimeProvider } from '../src/realtime-provider.js';

process.env['INTERNAL_SECRET'] = 'mock';
process.env['APP_URL'] = 'http://web.test';
const { fetchConfig } = await import('../src/config-fetcher.js');
const {
  CREDIT_REASONS,
  PROVIDER_LABEL,
  REFUSAL_AUDIO_DIR,
  REFUSAL_LANGUAGES,
  REFUSAL_PROVIDERS,
  allRefusalAudioFiles,
  callerIsStaff,
  createRefusalMessage,
  isSessionClosingProviderError,
  loadRefusalAudioFile,
  refusalReasonOf,
  refusalVariantFor,
} = await import('../src/refusal-message.js');

type Call = { event: string; message: string; metadata: Record<string, unknown> };

function harness(opts: {
  provider?: RealtimeProvider;
  primaryLanguage?: unknown;
  staff?: unknown;
  agentSpoke?: boolean;
  load?: (file: string) => { pcm: Buffer; durationSec: number };
}) {
  const steps: string[] = [];
  const calls: Call[] = [];
  const lines: string[] = [];
  const msg = createRefusalMessage({
    provider: opts.provider ?? 'xai',
    primaryLanguage: opts.primaryLanguage,
    ...(opts.staff !== undefined ? { callerIsAccountStaff: opts.staff } : {}),
    hasAgentAudio: () => opts.agentSpoke === true,
    load:
      opts.load ??
      ((file) => {
        steps.push(`load:${file}`);
        return { pcm: Buffer.alloc(480), durationSec: 0.01 };
      }),
    play: async (pcm) => {
      steps.push(`play:${pcm.length}`);
    },
    hangup: async () => {
      steps.push('hangup');
    },
    remoteLog: (_source, event, message, _level, metadata) => {
      calls.push({ event, message, metadata });
    },
    log: (l) => lines.push(l),
  });
  return { msg, steps, calls, lines };
}

/** The AgentSession `error` event as the SDK builds it for a realtime model error. */
const sessionError = (error: unknown, recoverable: boolean) => ({
  type: 'error',
  source: {},
  createdAt: Date.now(),
  error: { type: 'realtime_model_error', timestamp: Date.now(), label: 'x', error, recoverable },
});
const status = (code: number) => new APIStatusError({ message: `refused the connection: ${code}`, options: { statusCode: code } });
const credits = () =>
  new APIError('You exceeded your current quota', { body: { code: 'insufficient_quota', message: 'You exceeded your current quota' }, retryable: false });
const teamBlocked = () => new APIError('team blocked', { body: { code: 'team_blocked' }, retryable: false });

/** Mirrors agent.ts's Error listener: observe every event, the message only when closing. */
function wired(h: ReturnType<typeof harness>) {
  const pending: Array<Promise<unknown>> = [];
  const onError = (ev: unknown) => {
    h.msg.observe(ev);
    if (isSessionClosingProviderError(ev)) pending.push(h.msg.onRefusal());
  };
  return { onError, settle: () => Promise.all(pending) };
}

// ── The flag ─────────────────────────────────────────────────────────────
test('callerIsStaff: only a literal true', () => {
  assert.equal(callerIsStaff(true), true);
  for (const v of [false, undefined, null, 'true', 1, {}, []]) assert.equal(callerIsStaff(v), false, JSON.stringify(v));
  assert.equal(refusalVariantFor(false, true), 'neutral');
  assert.equal(refusalVariantFor(true, false), 'owner_generic');
  assert.equal(refusalVariantFor(true, true), 'owner_credits');
  assert.deepEqual([...CREDIT_REASONS].sort(), ['credits', 'team_blocked']);
});

test('the web payload → cfg: only a literal true is kept, absent / false / other → no key', async () => {
  let body: Record<string, unknown> = {};
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const path = new URL(url).pathname;
    if (path === '/api/events') return new Response('{"ok":true}', { status: 200 });
    if (path.startsWith('/api/vox')) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const SIP = { kind: 'sip', calledNumber: '+15550000001', channel: 'pstn' } as const;
    const base = { instructions: 'Mock tenant prompt.', greetingInstructions: 'Bonjour.' };
    body = { ...base, callerIsAccountStaff: true };
    assert.equal((await fetchConfig(SIP, { caller: '+15550000009' })).callerIsAccountStaff, true);
    for (const v of [false, 'true', 1, null]) {
      body = { ...base, callerIsAccountStaff: v };
      assert.ok(!('callerIsAccountStaff' in (await fetchConfig(SIP))), JSON.stringify(v));
    }
    body = { ...base };
    assert.ok(!('callerIsAccountStaff' in (await fetchConfig(SIP))), 'absent → no key');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ── Which file the caller hears ──────────────────────────────────────────
test('staff + a credits refusal → the credits file for THAT provider and language', async () => {
  for (const provider of REFUSAL_PROVIDERS) {
    for (const language of REFUSAL_LANGUAGES) {
      const h = harness({ provider, primaryLanguage: language, staff: true });
      const w = wired(h);
      w.onError(sessionError(credits(), false));
      await w.settle();
      assert.deepEqual(h.steps, [`load:owner.credits.${provider}.${language}.wav`, 'play:480', 'hangup'], `${provider}/${language}`);
      assert.deepEqual(h.calls[0]?.metadata, { provider, language, variant: 'owner_credits' });
    }
  }
});

test('staff + team_blocked (xAI out of credits) → the credits file', async () => {
  const h = harness({ provider: 'xai', primaryLanguage: 'he', staff: true });
  const w = wired(h);
  w.onError(sessionError(teamBlocked(), false));
  await w.settle();
  assert.deepEqual(h.steps, ['load:owner.credits.xai.he.wav', 'play:480', 'hangup']);
});

test('a credits refusal seen EARLIER on the call (recoverable) still makes it owner_credits', async () => {
  const h = harness({ provider: 'openai', primaryLanguage: 'en', staff: true });
  const w = wired(h);
  w.onError(sessionError(credits(), true)); // recoverable: nothing played yet
  assert.deepEqual(h.steps, []);
  w.onError(sessionError(status(403), false)); // the close carries no reason
  await w.settle();
  assert.deepEqual(h.steps, ['load:owner.credits.openai.en.wav', 'play:480', 'hangup']);
});

test('staff + any other reason → the generic file for that provider', async () => {
  for (const ev of [status(401), status(403), status(429), new APIError('socket closed', { body: null, retryable: false })]) {
    const h = harness({ provider: 'gemini', primaryLanguage: 'fr', staff: true });
    const w = wired(h);
    w.onError(sessionError(ev, false));
    await w.settle();
    assert.deepEqual(h.steps, ['load:owner.generic.gemini.fr.wav', 'play:480', 'hangup']);
    assert.equal(h.calls[0]?.metadata['variant'], 'owner_generic');
  }
});

test('the provider in the file is OUR field, never the plugin text', async () => {
  // The error text names another vendor: the file still follows `provider`.
  const h = harness({ provider: 'xai', primaryLanguage: 'fr', staff: true });
  const w = wired(h);
  w.onError(sessionError(new APIError('OpenAI Gemini upstream says no', { body: { code: 'insufficient_quota' }, retryable: false }), false));
  await w.settle();
  assert.deepEqual(h.steps, ['load:owner.credits.xai.fr.wav', 'play:480', 'hangup']);
  assert.match(h.calls[0]!.message, /xAI/);
  assert.doesNotMatch(h.calls[0]!.message, /upstream says no/);
});

test('not staff → neutral, whatever the reason; absent flag → neutral', async () => {
  for (const staff of [false, undefined, 'true', 1]) {
    const h = harness({ provider: 'xai', primaryLanguage: 'fr', staff });
    const w = wired(h);
    w.onError(sessionError(credits(), false));
    await w.settle();
    assert.deepEqual(h.steps, ['load:neutral.fr.wav', 'play:480', 'hangup'], JSON.stringify(staff));
    assert.deepEqual(h.calls[0]?.metadata, { provider: 'xai', language: 'fr', variant: 'neutral' });
  }
});

test('the event carries provider, language and variant only (no number)', async () => {
  const h = harness({ provider: 'openai', primaryLanguage: 'fr', staff: true });
  const w = wired(h);
  w.onError(sessionError(status(401), false));
  await w.settle();
  assert.deepEqual(Object.keys(h.calls[0]!.metadata).sort(), ['language', 'provider', 'variant']);
  assert.doesNotMatch(JSON.stringify(h.calls[0]), /\+\d{6,}/);
});

test('a missing owner file → the NEUTRAL file plays (never silence), one log line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'refowner-'));
  try {
    copyFileSync(join(REFUSAL_AUDIO_DIR, 'neutral.he.wav'), join(dir, 'neutral.he.wav'));
    const plays: number[] = [];
    const lines: string[] = [];
    const calls: Call[] = [];
    let hung = 0;
    const msg = createRefusalMessage({
      provider: 'xai',
      primaryLanguage: 'he',
      callerIsAccountStaff: true,
      hasAgentAudio: () => false,
      load: (f) => loadRefusalAudioFile(f, dir),
      play: async (pcm) => {
        plays.push(pcm.length);
      },
      hangup: async () => {
        hung++;
      },
      remoteLog: (_s, event, message, _l, metadata) => {
        calls.push({ event, message, metadata });
      },
      log: (l) => lines.push(l),
    });
    msg.observe(sessionError(credits(), false));
    assert.equal(await msg.onRefusal(), 'played');
    assert.equal(plays.length, 1);
    assert.equal(plays[0], loadRefusalAudioFile('neutral.he.wav').pcm.length, 'the neutral recording');
    assert.equal(hung, 1);
    const fallbackLine = lines.find((l) => l.includes('owner recording'));
    assert.match(fallbackLine!, /owner\.credits\.xai\.he\.wav unavailable .*playing the neutral message/);
    assert.deepEqual(calls[0]?.metadata, { provider: 'xai', language: 'he', variant: 'neutral' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an owner file AND the neutral one missing → failed, the line still closes, no throw', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'refowner-'));
  try {
    const h = harness({ provider: 'xai', primaryLanguage: 'fr', staff: true, load: (f) => loadRefusalAudioFile(f, dir) });
    assert.equal(await h.msg.onRefusal(), 'failed');
    assert.deepEqual(h.steps, ['hangup']);
    assert.deepEqual(h.calls, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('after the agent spoke: the midcall recording, never an owner one, staff or not', async () => {
  for (const staff of [true, false]) {
    const h = harness({ provider: 'openai', primaryLanguage: 'fr', staff, agentSpoke: true });
    const w = wired(h);
    w.onError(sessionError(credits(), false));
    await w.settle();
    assert.deepEqual(h.steps, ['load:midcall.fr.wav', 'play:480', 'hangup']);
  }
});

test('observe never throws on junk', () => {
  const h = harness({ staff: true });
  for (const ev of [null, undefined, 'x', 42, {}, { error: null }, { error: { type: 'realtime_model_error', error: null } }]) h.msg.observe(ev);
  assert.equal(refusalReasonOf('xai', null), null);
  assert.equal(refusalReasonOf('xai', { error: { type: 'tts_error', error: credits() } }), null);
  assert.equal(refusalReasonOf('openai', sessionError(credits(), true)), 'credits');
});

// ── The 21 committed files and the 18 texts ──────────────────────────────
test('the 21 committed recordings load (24 kHz mono 16-bit)', () => {
  const files = allRefusalAudioFiles();
  assert.equal(files.length, 21);
  for (const f of files) assert.ok(loadRefusalAudioFile(f).durationSec > 0, f);
});

test('texts.json: the 18 owner texts, VP wording, our provider label', () => {
  const t = JSON.parse(readFileSync(join(REFUSAL_AUDIO_DIR, 'texts.json'), 'utf8')) as {
    owner: Record<string, Record<string, Record<string, string>>>;
  };
  const TEMPLATES: Record<string, Record<string, string>> = {
    generic: {
      fr: 'Tamara ne peut pas répondre : le fournisseur de voix {provider} refuse la connexion. Vérifiez les crédits et la clé du fournisseur.',
      en: "Tamara can't answer: the voice provider {provider} is refusing the connection. Check the provider's credits and key.",
      he: 'Tamara לא יכולה לענות: ספק הקול {provider} דוחה את החיבור. נא לבדוק את הקרדיט ואת המפתח אצל הספק.',
    },
    credits: {
      fr: "Tamara ne peut pas répondre : il n'y a plus de crédit chez {provider}. Rechargez le compte.",
      en: "Tamara can't answer: there is no credit left at {provider}. Top up the account.",
      he: 'Tamara לא יכולה לענות: נגמר הקרדיט אצל {provider}. נא לטעון קרדיט לחשבון.',
    },
  };
  // #671: GPT-Live bills the same OpenAI account: its refusals name OpenAI (and reuse OpenAI's owner files).
  assert.deepEqual(PROVIDER_LABEL, { openai: 'OpenAI', xai: 'xAI', gemini: 'Gemini', openai_live: 'OpenAI' });
  let n = 0;
  for (const kind of ['generic', 'credits']) {
    for (const p of REFUSAL_PROVIDERS) {
      for (const l of REFUSAL_LANGUAGES) {
        assert.equal(t.owner[kind]![p]![l], TEMPLATES[kind]![l]!.replace('{provider}', PROVIDER_LABEL[p]), `${kind}.${p}.${l}`);
        n++;
      }
    }
  }
  assert.equal(n, 18);
  const he = Object.values(t.owner).flatMap((k) => Object.values(k).map((p) => p['he']!));
  for (const s of he) assert.doesNotMatch(s, /תמרה/); // the brand is Latin "Tamara" in Hebrew too
});
