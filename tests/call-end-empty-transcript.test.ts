// postCallEnd with an EMPTY transcript: skipped as today, unless this call
// recorded an unconfirmed write (then the owner's "to check" line must go).
//
// PROBE (first commit): today the POST is skipped even with a write recorded.
//
// Mock web only: fetch is replaced, no real host, no real key.
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';

const { postCallEnd } = await import('../src/post-call.js');

const bodies: { path: string; body: string }[] = [];
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  bodies.push({ path: new URL(url).pathname, body: String(init?.body ?? '') });
  return new Response('{}', { status: 200 });
}) as typeof fetch;

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const l = console.log;
  console.log = () => undefined;
  try {
    return await fn();
  } finally {
    console.log = l;
  }
};

const WRITE = { tool: 'book' as const, outcome: 'not_known' as const, date: '2026-12-01', time: '10:00' };

test('probe: today an empty transcript skips the POST even with an unconfirmed write', async () => {
  bodies.length = 0;
  await quiet(() =>
    postCallEnd([], '+15550000001', '+15550000002', undefined, 'pstn', 5, undefined, {
      ...({ unconfirmedWrites: [WRITE] } as Record<string, unknown>),
    }),
  );
  assert.equal(bodies.length, 0);
});

test('empty transcript + no write → skipped exactly as today', async () => {
  bodies.length = 0;
  await quiet(() => postCallEnd([], '+15550000001', '+15550000002', undefined, 'pstn', 5));
  assert.equal(bodies.length, 0);
});
