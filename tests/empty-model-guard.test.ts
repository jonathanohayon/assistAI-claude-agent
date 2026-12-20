// The realtime model from the web is never "" (or blank / a non-string):
// fetchConfig falls back to the configured default (REALTIME_CONFIG.model).
// Since LiveKit Agents 1.12 the plugins fall back with `??` (was `||`), so an
// empty model would reach the provider as is.
// Run with:  npx tsx tests/empty-model-guard.test.ts
import assert from 'node:assert/strict';

process.env['INTERNAL_SECRET'] = 'mock';
process.env['APP_URL'] = 'http://web.test';
const { fetchConfig, realtimeModelField } = await import('../src/config-fetcher.js');
const { REALTIME_CONFIG } = await import('../config.js');

const DEFAULT = REALTIME_CONFIG.model;
assert.ok(typeof DEFAULT === 'string' && DEFAULT.length > 0, 'presence: the configured default is a real model');

// ── The pure field ────────────────────────────────────────────────────────
for (const raw of ['', '   ', '\t', undefined, null, 0, false, {}, []]) {
  assert.equal(realtimeModelField(raw), DEFAULT, `${JSON.stringify(raw)} → the default`);
}
assert.equal(realtimeModelField('gpt-realtime-mock'), 'gpt-realtime-mock', 'a real model is kept');
assert.equal(realtimeModelField('  gpt-realtime-mock  '), 'gpt-realtime-mock', 'trimmed');
console.log('  ok - realtimeModelField: blank / non-string → the default; a model kept');

// ── Through fetchConfig, the web's 200 answer stubbed (no network) ─────────
let body: Record<string, unknown> = {};
globalThis.fetch = (async (url: string) => {
  const path = new URL(url).pathname;
  if (path === '/api/events') return new Response('{"ok":true}', { status: 200 });
  if (path.startsWith('/api/vox')) return new Response('{}', { status: 404 });
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
const SIP = { kind: 'sip', calledNumber: '+15550000000', channel: 'pstn' } as const;
const base = { instructions: 'Mock tenant instructions.' };

body = { ...base, model: 'gpt-realtime-mock' };
assert.equal((await fetchConfig(SIP)).model, 'gpt-realtime-mock', 'presence control: the web model reaches the config');
body = { ...base, model: '' };
assert.equal((await fetchConfig(SIP)).model, DEFAULT, 'an EMPTY model from the web → the default, never ""');
body = { ...base, model: '  ' };
assert.equal((await fetchConfig(SIP)).model, DEFAULT, 'a blank model → the default');
body = { ...base };
assert.equal((await fetchConfig(SIP)).model, DEFAULT, 'no model → the default (as before)');
console.log('  ok - fetchConfig: "" / blank / absent → the default; a web model kept');

console.log('empty-model-guard: all assertions passed (2 groups)');
