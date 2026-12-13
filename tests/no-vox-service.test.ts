// The decommissioned external vox service is gone: the worker no longer looks
// up a config by phone there, nor posts turn reports to it.
//
// 1. fetchConfig, for every origin (sip with / without a caller, web,
//    voice_test, outbound_test, campaign, unknown) and every web answer
//    (rich 200, 200 without instructions, 404, 500, network error), returns the
//    SAME config, and requests the SAME web URLs, as main did with
//    TAMARAVOX_URL unset (fixtures/no-vox-config-main.json, captured on main),
//    except ONE declared transform: the worker's own default model (fallback,
//    or a web answer without `model`) is the offered latest, not the marker.
// 2. With TAMARAVOX_URL and TAMARAVOX_WORKER_SECRET set, not one request leaves
//    for that host and the config equals the unset case.
// 3. No source file reads TAMARAVOX_* or posts to /api/v1/turns anymore.
// Mock data only; every HTTP call is a stubbed fetch.
// Re-capture (only on main, never to make a change pass):
//   CAPTURE_NO_VOX_FIXTURE=1 npx tsx tests/no-vox-service.test.ts
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env['INTERNAL_SECRET'] = 'mock';
process.env['APP_URL'] = 'http://web.test';
delete process.env['TAMARAVOX_URL'];
delete process.env['TAMARAVOX_WORKER_SECRET'];

const CAPTURE = process.env['CAPTURE_NO_VOX_FIXTURE'] === '1';
const FIXTURE = new URL('./fixtures/no-vox-config-main.json', import.meta.url);
const VOX_HOST = 'vox.test';

const { fetchConfig } = await import('../src/config-fetcher.js');

// ── The stubbed network: records every URL, answers per scenario ──
type Answer = 'rich' | 'no_instructions' | 'http_404' | 'http_500' | 'network_error';
let answer: Answer = 'rich';
let requested: string[] = [];
const RICH = {
  instructions: 'Mock tenant prompt.',
  greetingInstructions: 'Mock greeting.',
  agentName: 'Mock Agent',
  realtimeProvider: 'openai',
  voice: 'marin',
  speed: 1.1,
  maxResponseTokens: 300,
  noiseReductionLevel: 7,
  features: { calendar: true, crm: false, whatsapp_confirm: true, whatsapp_recap: false },
  ordersEnabled: true,
  hasOwnerChannel: true,
  transferNumber: '+15550000001',
  agentWebhook: { url: 'https://agent.example.test/hook', secret: 'mock-secret' },
  clientAgent: { url: 'https://client.example.test/agent', secret: 'mock-secret-2', mode: 'lead' },
  primaryLanguage: 'he',
  timeZone: 'Europe/Paris',
  perCallContextTemplate: 'Mock context {{date}}',
};
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  requested.push(url);
  const u = new URL(url);
  // main's by-phone lookup, when it ran: the number is unknown there.
  if (u.host === VOX_HOST) return new Response('{}', { status: 404 });
  if (u.pathname === '/api/events') return new Response('{"ok":true}', { status: 200 });
  if (answer === 'network_error') throw new TypeError('mock network down');
  if (answer === 'http_404') return new Response('{}', { status: 404 });
  if (answer === 'http_500') return new Response('{}', { status: 500 });
  const body = answer === 'rich' ? RICH : { agentName: 'Mock' };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const CASES: Array<[string, unknown, Record<string, unknown>]> = [
  ['sip', { kind: 'sip', calledNumber: '+15550000000', channel: 'pstn' }, {}],
  ['sip+caller', { kind: 'sip', calledNumber: '+15550000000', channel: 'pstn' }, { caller: '+15550000002' }],
  ['web', { kind: 'web', userId: 'mock-user' }, {}],
  ['voice_test', { kind: 'web', userId: 'mock-user' }, { voiceTest: { userId: 'mock-user', connectorId: 'mock-conn', profile: { a: 1 } } }],
  ['outbound_test', { kind: 'outbound_test', agentId: 'mock-a', userId: 'mock-user' }, {}],
  ['campaign', { kind: 'campaign', campaignId: 'mock-c', contactId: 'mock-k', userId: 'mock-user' }, {}],
  ['unknown', { kind: 'unknown' }, {}],
];
const ANSWERS: Answer[] = ['rich', 'no_instructions', 'http_404', 'http_500', 'network_error'];

async function runAll(): Promise<Record<string, { config: string; requests: string[] }>> {
  const out: Record<string, { config: string; requests: string[] }> = {};
  for (const [name, origin, opts] of CASES) {
    for (const a of ANSWERS) {
      answer = a;
      requested = [];
      let config: string;
      try {
        config = JSON.stringify(await fetchConfig(origin as never, opts as never));
      } catch (e) {
        // Outbound origins refuse instead of falling back: the refusal is the result.
        config = `throws ${(e as Error).name}: ${(e as Error).message}`;
      }
      out[`${name}|${a}`] = { config, requests: [...requested] };
    }
  }
  return out;
}

// ── 1. TAMARAVOX_URL unset: identical to main ──
const unset = await runAll();
if (CAPTURE) {
  writeFileSync(FIXTURE, `${JSON.stringify({ cases: unset }, null, 1)}\n`);
  console.log(`captured ${Object.keys(unset).length} cases`);
  process.exit(0);
}
const main = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { cases: typeof unset };
assert.equal(Object.keys(main.cases).length, CASES.length * ANSWERS.length, 'every case captured on main');
assert.deepEqual(Object.keys(unset).sort(), Object.keys(main.cases).sort(), 'same case set as main');
// ONE declared transform of main's captured fixture (the fixture itself stays
// untouched): where the worker's OWN default model is served (every fallback
// answer, and the mock "rich" answer, which carries no `model`, unlike the
// web), main served the default marker as-is; this branch serves the
// catalogue's offered latest (src/default-realtime-model.ts). Outbound
// origins refuse instead of falling back: only their "rich" case moves.
// Every other byte, and every request, is identical to main.
const { LEGACY_DEFAULT_OPENAI_MODEL, resolveOpenaiModel } = await import('tamara-voice/catalogue');
const OFFERED = resolveOpenaiModel(undefined);
assert.notEqual(OFFERED, LEGACY_DEFAULT_OPENAI_MODEL, 'the catalogue offers a model newer than the marker');
const OWN_DEFAULT_CASES = new Set<string>([
  ...['sip', 'sip+caller', 'web', 'voice_test', 'unknown'].flatMap((o) => ANSWERS.map((a) => `${o}|${a}`)),
  'outbound_test|rich',
  'campaign|rich',
]);
assert.equal(OWN_DEFAULT_CASES.size, 27, 'the declared cases');
const expectedFromMain = (key: string, mainConfig: string): string => {
  if (!OWN_DEFAULT_CASES.has(key)) return mainConfig;
  const c = JSON.parse(mainConfig) as { model?: unknown };
  assert.equal(c.model, LEGACY_DEFAULT_OPENAI_MODEL, `${key}: main served the marker as-is`);
  return JSON.stringify({ ...c, model: OFFERED });
};
for (const [key, m] of Object.entries(main.cases)) {
  assert.equal(unset[key]!.config, expectedFromMain(key, m.config), `${key}: config = main's, model transform only on the declared cases`);
  assert.deepEqual(unset[key]!.requests, m.requests, `${key}: same requests as main`);
}

// ── 2. TAMARAVOX_URL + secret set: no request for that host, same config ──
process.env['TAMARAVOX_URL'] = `http://${VOX_HOST}`;
process.env['TAMARAVOX_WORKER_SECRET'] = 'mock-vox-secret';
const set = await runAll();
for (const [key, s] of Object.entries(set)) {
  for (const url of s.requests) {
    assert.notEqual(new URL(url).host, VOX_HOST, `${key}: no request to the vox host (${url})`);
    assert.equal(new URL(url).host, 'web.test', `${key}: only the web is called`);
  }
  assert.equal(s.config, unset[key]!.config, `${key}: config identical to the unset case`);
  assert.deepEqual(s.requests, unset[key]!.requests, `${key}: requests identical to the unset case`);
}
// The rich sip case did reach the web's config route (the recorder works).
assert.ok(
  set['sip|rich']!.requests.some((u) => u.startsWith('http://web.test/api/agent/config?phone=')),
  'the web config URL is the one called',
);
delete process.env['TAMARAVOX_URL'];
delete process.env['TAMARAVOX_WORKER_SECRET'];

// ── 3. Source scan: nothing reads TAMARAVOX_* or posts to /api/v1/turns ──
const root = fileURLToPath(new URL('..', import.meta.url));
const SKIP = new Set(['node_modules', '.git', 'tests', 'docs']);
const sources: string[] = [];
const walk = (dir: string) => {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(ts|mts|js|mjs|json|toml)$/.test(name) || name === 'Dockerfile') sources.push(p);
  }
};
walk(root);
assert.ok(sources.some((p) => p.endsWith('agent.ts')) && sources.some((p) => p.endsWith('config-fetcher.ts')), 'scan covers the sources');
for (const p of sources) {
  if (p.endsWith('package-lock.json')) continue;
  const src = readFileSync(p, 'utf8');
  assert.doesNotMatch(src, /TAMARAVOX_/, `${p} reads no TAMARAVOX_* variable`);
  assert.doesNotMatch(src, /\/api\/v1\/turns/, `${p} posts no turn report`);
  assert.doesNotMatch(src, /\/api\/v1\/agent-config/, `${p} makes no by-phone lookup`);
}

console.log('no-vox-service: all assertions passed');
