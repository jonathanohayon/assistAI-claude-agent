// No caller or agent speech in any log line: the per-turn `[lang_sniff]` line
// and the post-call recovery dumps are driven with a PLANTED sentence while
// every console method is captured.
//
// The first commit of this file probed the old behaviour (the planted words
// DID reach the console); the fix flipped every case below.
//
// Mock web only: fetch is replaced, no real host, no real key, no real number.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';

const { logLangSniff } = await import('../src/lang-sniff.js');
const { postCallEnd, postCampaignResult } = await import('../src/post-call.js');

const PLANTED_USER = 'planted-sentence-7731 please book Monday';
const PLANTED_AGENT = 'planted-reply-4419 your slot works fine';
const PLANTED_HE = 'planted-he-5521 שלום אני רוצה תור למחר';

const METHODS = ['log', 'warn', 'error', 'info', 'debug'] as const;

/** Runs fn with every console method captured; returns all printed text. */
async function capture(fn: () => Promise<void> | void): Promise<string[]> {
  const lines: string[] = [];
  const saved = METHODS.map((m) => console[m]);
  for (const m of METHODS) {
    console[m] = (...args: unknown[]) => {
      lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };
  }
  try {
    await fn();
  } finally {
    METHODS.forEach((m, i) => {
      console[m] = saved[i]!;
    });
  }
  return lines;
}

/** Whether any 6+ char slice of `planted` appears in `out`. */
function leaks(out: string, planted: string): boolean {
  for (let i = 0; i + 6 <= planted.length; i++) {
    if (out.includes(planted.slice(i, i + 6))) return true;
  }
  return false;
}

test('lang_sniff: one line per turn with language and length, no caller words', async () => {
  const lines = await capture(() => {
    logLangSniff(PLANTED_USER);
    logLangSniff(PLANTED_HE);
  });
  assert.equal(lines.length, 2, 'one line per turn');
  assert.equal(lines[0], `[lang_sniff] user turn: lat | ${PLANTED_USER.length} chars`);
  assert.equal(lines[1], `[lang_sniff] user turn: he | ${PLANTED_HE.length} chars`);
  assert.ok(!leaks(lines[0]!, PLANTED_USER), 'no slice of the latin turn');
  assert.ok(!leaks(lines[1]!, PLANTED_HE), 'no slice of the hebrew turn');
});

// The web answers 500 on every attempt: the recovery dump path runs.
globalThis.fetch = (async () => new Response('{}', { status: 500 })) as typeof fetch;

const TRANSCRIPT = [
  { role: 'user' as const, text: PLANTED_USER },
  { role: 'assistant' as const, text: PLANTED_AGENT },
];

test('call end recovery dump: transcript counts only, no speech', async () => {
  const lines = await capture(() =>
    postCallEnd(TRANSCRIPT, '+15550000001', '+15550000002', undefined, 'pstn', 30, undefined, {
      connectorRoute: 'route-token-mock',
    }),
  );
  const out = lines.join('\n');
  assert.ok(out.includes('[post-call]'), 'the recovery dump still runs');
  assert.ok(out.includes('"transcript":{"redacted":true,"entries":2,"user":1,"assistant":1}'), 'counts kept');
  assert.ok(!out.includes('route-token-mock'), 'connector token still masked');
  assert.ok(!leaks(out, PLANTED_USER), 'no caller words');
  assert.ok(!leaks(out, PLANTED_AGENT), 'no agent words');
});

test('campaign result recovery dump: transcript counts only, no speech', async () => {
  const lines = await capture(() => postCampaignResult('camp-mock-1', 'contact-mock-1', TRANSCRIPT, 30));
  const out = lines.join('\n');
  assert.ok(out.includes('[post-call]'), 'the recovery dump still runs');
  assert.ok(out.includes('"transcript":{"redacted":true,"entries":2,"user":1,"assistant":1}'), 'counts kept');
  assert.ok(out.includes('"campaignId":"camp-mock-1"'), 'ids kept for recovery');
  assert.ok(!leaks(out, PLANTED_USER), 'no caller words');
  assert.ok(!leaks(out, PLANTED_AGENT), 'no agent words');
});

test('agent.ts logs the user turn only through logLangSniff, once', () => {
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  assert.equal(src.match(/logLangSniff\(text\)/g)?.length, 1);
  assert.ok(!src.includes('[lang_sniff] user turn'), 'no inline lang_sniff line left in agent.ts');
});
