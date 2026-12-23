/** A call process starts whatever the state of the web app: nothing on the network is awaited before it is ready. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { probeRegionsInBackground } from '../src/region-probe.js';

test('a web app that accepts and never answers does not hold the start', async () => {
  let reached: () => void = () => {};
  const asked = new Promise<void>((ok) => (reached = ok));
  const hang = createServer(() => reached());
  await new Promise<void>((ok) => hang.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(hang.address() as AddressInfo).port}/`;
  const abort = new AbortController();
  const started = Date.now();
  assert.equal(probeRegionsInBackground(async () => void (await fetch(url, { signal: abort.signal }))), undefined);
  assert.ok(Date.now() - started < 500);
  await asked;
  abort.abort();
  hang.closeAllConnections();
  hang.close();
});

test('a failing probe, thrown or rejected, stays a log line', async () => {
  const warn = console.warn;
  const lines: string[] = [];
  console.warn = (...a: unknown[]) => void lines.push(a.join(' '));
  try {
    probeRegionsInBackground(() => Promise.reject(new Error('x')));
    probeRegionsInBackground(() => {
      throw new Error('y');
    });
    await new Promise((ok) => setImmediate(ok));
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(lines.sort(), ['[region-probe] failed: x', '[region-probe] failed: y']);
});

test('prewarm awaits nothing', () => {
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('prewarm: async () => {'), src.indexOf('entry: async (ctx'));
  assert.ok(body.includes('probeRegionsInBackground()'));
  assert.ok(!/\bawait\b/.test(body.replace(/\/\/.*$/gm, '')), 'no await before the process is ready');
});
