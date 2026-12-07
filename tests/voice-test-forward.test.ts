// The test microphone forwards the participant metadata's connectorId + profile to
// the web's session-config, opaque, as ONE query param:
//   /api/agent/config?userId=<uuid>&voiceTest=<base64url(JSON {connectorId?, profile})>
// Every other origin's request is byte-identical to before. Mock ids and data
// only; fetch is replaced by a recorder (no network).
// Run with:  npx tsx tests/voice-test-forward.test.ts
import assert from 'node:assert/strict';

import type { JobContext } from '@livekit/agents';

process.env['INTERNAL_SECRET'] = 'mock-internal-secret';
process.env['APP_URL'] = 'http://web.test';
delete process.env['TAMARAVOX_URL'];

const { fetchConfig } = await import('../src/config-fetcher.js');
const { detectOrigin, voiceTestOf } = await import('../src/origin.js');
const { splitVoiceTest, voiceTestConfigParam, VOICE_TEST_PARAM_MAX_BYTES } = await import(
  '../src/voice-test.js'
);
import type { ProcessUserData, SessionOrigin } from '../src/types.js';

const USER = '11111111-2222-4333-8444-555555555555';
const CONNECTOR = '66666666-7777-4888-9999-000000000000';
const PROFILE = {
  voiceId: 'mock-voice',
  style: { speed: 1.1, warmth: 0.4, emotion: 'calm' },
  language: { preferred: 'he' },
  engine: 'mock-engine',
  model: 'mock-model',
};

const say = console.log;
const quiet = { log: console.log, warn: console.warn, error: console.error };
console.log = () => {};
console.warn = () => {};
console.error = () => {};
const ok = (name: string) => say(`  ok - ${name}`);

// Records the path + query of every config request (exact string).
// `webAnswer` switches the fake web's answer to a config request (section 4).
const requested: string[] = [];
let webAnswer: number | 'throw-with-url' = 200;
globalThis.fetch = (async (url: string) => {
  const u = new URL(url);
  if (u.pathname.startsWith('/api/agent/')) {
    requested.push(u.pathname + u.search);
    if (webAnswer === 'throw-with-url') throw new TypeError(`Failed to parse URL from ${url}`);
    return new Response('{}', { status: webAnswer, headers: { 'content-type': 'application/json' } });
  }
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

async function pathFor(origin: SessionOrigin, opts?: Parameters<typeof fetchConfig>[1]): Promise<string> {
  requested.length = 0;
  await fetchConfig(origin, opts).catch(() => undefined);
  assert.equal(requested.length, 1, 'one config request');
  return requested[0]!;
}

function ctxWith(metadata: string) {
  const participants = new Map([['p1', { identity: 'web-user', attributes: {}, metadata }]]);
  return { job: {}, room: { name: 'room-mock', remoteParticipants: participants } } as unknown as JobContext<ProcessUserData>;
}

const decode = (path: string) => {
  const param = new URL(path, 'http://x').searchParams.get('voiceTest');
  assert.ok(param, 'the voiceTest param is present');
  assert.match(param, /^[A-Za-z0-9_-]+$/, 'base64url, no padding');
  return JSON.parse(Buffer.from(param, 'base64url').toString('utf8'));
};

// From the participant metadata (set inside our LiveKit token) to the session-config request.
async function pathFromMetadata(meta: Record<string, unknown>): Promise<string> {
  const { origin, voiceTest } = splitVoiceTest(await detectOrigin(ctxWith(JSON.stringify(meta)), 50));
  assert.ok(voiceTest, 'a voice_test session');
  return pathFor(origin, { caller: '', voiceTest });
}

// ── 1. A voice_test carries the param (exact string), decoding gives the metadata back.
{
  const meta = { source: 'voice_test', userId: USER, connectorId: CONNECTOR, profile: PROFILE };
  const path = await pathFromMetadata(meta);
  const expected = Buffer.from(JSON.stringify({ connectorId: CONNECTOR, profile: PROFILE }), 'utf8').toString('base64url');
  assert.equal(path, `/api/agent/config?userId=${USER}&voiceTest=${expected}`);
  assert.deepEqual(decode(path), { connectorId: CONNECTOR, profile: PROFILE });
  ok('voice_test with connector: exact path, decodes to connectorId + profile');
}
{
  const meta = { source: 'voice_test', userId: USER, profile: PROFILE };
  const path = await pathFromMetadata(meta);
  const expected = Buffer.from(JSON.stringify({ profile: PROFILE }), 'utf8').toString('base64url');
  assert.equal(path, `/api/agent/config?userId=${USER}&voiceTest=${expected}`);
  assert.deepEqual(decode(path), { profile: PROFILE }, 'no connectorId key');
  ok('voice_test without connector: connectorId omitted from the JSON');
}
{
  // Verbatim: unknown keys, non-ASCII, odd values pass through untouched.
  const odd = { voiceId: 'קול', style: { speed: 0.95 }, extra: [1, 'two', null], language: { preferred: 'fr' } };
  const path = await pathFromMetadata({ source: 'voice_test', userId: USER, profile: odd });
  assert.deepEqual(decode(path), { profile: odd });
  ok('the profile is forwarded verbatim (opaque, never interpreted)');
}

// ── 2. Not forwarded: no profile / not a plain object / too large → plain web request.
const WEB_PATH = `/api/agent/config?userId=${USER}`;
{
  for (const profile of [undefined, null, 'x', 42, true, [PROFILE], []]) {
    const meta: Record<string, unknown> = { source: 'voice_test', userId: USER, connectorId: CONNECTOR };
    if (profile !== undefined) meta['profile'] = profile;
    // Still a test session (test end, 2-minute cap), with no profile kept.
    const parsed = voiceTestOf({ metadata: JSON.stringify(meta) });
    assert.deepEqual(parsed, { userId: USER, connectorId: CONNECTOR }, `still a test: ${JSON.stringify(profile)}`);
    assert.equal(await pathFromMetadata(meta), WEB_PATH, `no param: ${JSON.stringify(profile)}`);
  }
  ok('missing / non-object profile → no param (still a test session)');
}
{
  // Boundary on the JSON's UTF-8 bytes BEFORE encoding: 2048 passes, 2049 is dropped.
  const sized = (bytes: number) => {
    const bare = JSON.stringify({ connectorId: CONNECTOR, profile: { pad: '' } });
    return { pad: 'a'.repeat(bytes - Buffer.byteLength(bare, 'utf8')) };
  };
  assert.equal(VOICE_TEST_PARAM_MAX_BYTES, 2048);
  const atCap = sized(2048);
  assert.equal(Buffer.byteLength(JSON.stringify({ connectorId: CONNECTOR, profile: atCap })), 2048);
  const atCapPath = await pathFromMetadata({ source: 'voice_test', userId: USER, connectorId: CONNECTOR, profile: atCap });
  assert.deepEqual(decode(atCapPath), { connectorId: CONNECTOR, profile: atCap });
  const over = sized(2049);
  assert.equal(
    await pathFromMetadata({ source: 'voice_test', userId: USER, connectorId: CONNECTOR, profile: over }),
    WEB_PATH,
  );
  // Multi-byte characters count as bytes, not characters.
  const hebrew = { pad: 'ק'.repeat(1100) }; // 2200 bytes, 1100 chars
  assert.equal(voiceTestConfigParam({ userId: USER, profile: hebrew }), null);
  ok('2048-byte cap (UTF-8 bytes, before encoding): at cap forwarded, over cap dropped');
}

// ── 3. Every other origin: byte-identical to before, even if a voiceTest were passed.
{
  const vt = { userId: USER, connectorId: CONNECTOR, profile: PROFILE };
  const cases: Array<[SessionOrigin, string]> = [
    [{ kind: 'web', userId: USER }, `/api/agent/config?userId=${USER}`],
    [
      { kind: 'sip', calledNumber: '+15550000002', channel: 'pstn' },
      '/api/agent/config?phone=%2B15550000002',
    ],
    [
      { kind: 'campaign', campaignId: 'camp-mock', contactId: 'contact-mock', userId: '' },
      '/api/agent/campaign-config?campaignId=camp-mock&contactId=contact-mock',
    ],
    [
      { kind: 'outbound_test', agentId: 'agent-mock', userId: USER },
      '/api/agent/outbound-test-config?agentId=agent-mock',
    ],
    [{ kind: 'unknown' }, '/api/agent/config'],
  ];
  for (const [origin, expected] of cases) {
    assert.equal(await pathFor(origin), expected, `${origin.kind}: no opts`);
    assert.equal(await pathFor(origin, { caller: '' }), expected, `${origin.kind}: no voiceTest`);
    assert.equal(await pathFor(origin, { caller: '', voiceTest: null }), expected, `${origin.kind}: voiceTest null`);
    if (origin.kind !== 'web') {
      assert.equal(await pathFor(origin, { caller: '', voiceTest: vt }), expected, `${origin.kind}: never forwarded`);
    }
  }
  // SIP with a caller keeps its caller param exactly.
  assert.equal(
    await pathFor({ kind: 'sip', calledNumber: '+15550000002', channel: 'pstn' }, { caller: '+15550000009', voiceTest: vt }),
    '/api/agent/config?phone=%2B15550000002&caller=%2B15550000009',
  );
  // A web participant's metadata (not a test) → today's web request.
  const { origin, voiceTest } = splitVoiceTest(
    await detectOrigin(ctxWith(JSON.stringify({ source: 'web', userId: USER, profile: PROFILE })), 50),
  );
  assert.equal(voiceTest, null);
  assert.equal(await pathFor(origin, { caller: '', voiceTest }), WEB_PATH);
  ok('web / sip / campaign / outbound_test / unknown requests byte-identical');
}

// ── 4. Logs: the config path is logged WITHOUT its query string, for every origin.
// A query-shaped '?': right after a route, or before `key=` (the 401 line's
// prose ends a question with '?', which is not a query string).
const hasQuery = (l: string) => /\/api\/agent\/[\w-]+\?|\?[\w-]+=/.test(l);
assert.ok(hasQuery('[config] /api/agent/config?userId=x → 502'));
assert.ok(hasQuery('[config] fetch failed (http://w/a?voiceTest=abc)'));
assert.ok(!hasQuery('[config_auth_failed] /api/agent/config → 401: mismatch between worker and web? Calls'));
{
  const lines: string[] = [];
  const capture = (...a: unknown[]) => void lines.push(a.map(String).join(' '));
  console.warn = capture;
  console.error = capture;
  const vtMeta = { source: 'voice_test', userId: USER, connectorId: CONNECTOR, profile: PROFILE };
  const SIP_NUMBER = '15550000002';
  const CALLER = '15550000009';
  const sip = { kind: 'sip', calledNumber: `+${SIP_NUMBER}`, channel: 'pstn' } as const;
  for (const answer of [502, 401, 500, 'throw-with-url'] as const) {
    webAnswer = answer;
    // A voice_test whose web answer is an error: the request itself is unchanged.
    lines.length = 0;
    const path = await pathFromMetadata(vtMeta);
    assert.match(path, /^\/api\/agent\/config\?userId=[^&]+&voiceTest=[A-Za-z0-9_-]+$/, `${answer}: request unchanged`);
    const vtLog = lines.filter((l) => l.startsWith('[config'));
    assert.ok(vtLog.length >= 1, `${answer}: a config log line`);
    for (const l of vtLog) {
      assert.ok(!l.includes('voiceTest'), `${answer}: no voiceTest in ${l}`);
      assert.ok(!l.includes('userId='), `${answer}: no userId= in ${l}`);
      assert.ok(!l.includes(USER), `${answer}: no user id in ${l}`);
      assert.ok(!hasQuery(l), `${answer}: no query string in ${l}`);
    }
    // A SIP call's log line: no dialed number, no caller number.
    lines.length = 0;
    assert.equal(
      await pathFor(sip, { caller: `+${CALLER}` }),
      `/api/agent/config?phone=%2B${SIP_NUMBER}&caller=%2B${CALLER}`,
      `${answer}: SIP request unchanged`,
    );
    const sipLog = lines.filter((l) => l.startsWith('[config'));
    assert.ok(sipLog.length >= 1, `${answer}: a SIP config log line`);
    for (const l of sipLog) {
      assert.ok(!l.includes(SIP_NUMBER) && !l.includes(CALLER), `${answer}: no phone number in ${l}`);
      assert.ok(!hasQuery(l), `${answer}: no query string in ${l}`);
    }
  }
  webAnswer = 200;
  console.warn = () => {};
  console.error = () => {};
  ok('error logs (HTTP 401/500/502, fetch throwing with the URL): route only, no query, no numbers');
}

Object.assign(console, quiet);
say('voice-test-forward: all ok');
