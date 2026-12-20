// A voice_test scoped to the RECEPTION product (src/voice-test.ts, src/origin.ts):
//   metadata { source:"voice_test", userId, scope:"reception", profile }
// `scope` is a closed enum (exactly "reception", anything else dropped); it is
// forwarded inside the existing voiceTest param and gives the session the
// account's own cap (the profile's maxDurationMs) instead of the 2-minute test
// cap. A session without scope is byte-identical to before (literal values
// below were produced by the code before this change). Mock ids and data only;
// fetch is replaced by a recorder (no network).
// Run with:  npx tsx tests/voice-test-scope.test.ts
import assert from 'node:assert/strict';

import type { JobContext } from '@livekit/agents';

process.env['INTERNAL_SECRET'] = 'mock-internal-secret';
process.env['APP_URL'] = 'http://web.test';

const { fetchConfig } = await import('../src/config-fetcher.js');
const { detectOrigin, voiceTestOf } = await import('../src/origin.js');
const {
  isVoiceTestScope,
  sessionMaxDurationMs,
  splitVoiceTest,
  voiceTestConfigParam,
  VOICE_TEST_PARAM_MAX_BYTES,
} = await import('../src/voice-test.js');
import type { ProcessUserData, SessionOrigin } from '../src/types.js';

const USER = '11111111-2222-4333-8444-555555555555';
const CONNECTOR = '66666666-7777-4888-9999-000000000000';
const PROFILE = { voiceId: 'mock-voice', language: { preferred: 'he' } };
const ACCOUNT_CAP_MS = 30 * 60_000; // the profile's maxDurationMs (baseMs)

const say = console.log;
const quiet = { log: console.log, warn: console.warn, error: console.error };
console.log = () => {};
console.warn = () => {};
console.error = () => {};
const ok = (name: string) => say(`  ok - ${name}`);

const requested: string[] = [];
globalThis.fetch = (async (url: string) => {
  const u = new URL(url);
  if (u.pathname.startsWith('/api/agent/')) requested.push(u.pathname + u.search);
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

const metaWith = (extra: Record<string, unknown>) =>
  JSON.stringify({ source: 'voice_test', userId: USER, profile: PROFILE, ...extra });

async function sessionFrom(extra: Record<string, unknown>) {
  return splitVoiceTest(await detectOrigin(ctxWith(metaWith(extra)), 50));
}

const decode = (path: string) => {
  const param = new URL(path, 'http://x').searchParams.get('voiceTest');
  assert.ok(param, 'the voiceTest param is present');
  return JSON.parse(Buffer.from(param, 'base64url').toString('utf8'));
};

// ── 1. The enum: exactly "reception" is kept; anything else is dropped (still a test).
{
  assert.deepEqual(voiceTestOf({ metadata: metaWith({ scope: 'reception' }) }), {
    userId: USER,
    profile: PROFILE,
    scope: 'reception',
  });
  const { origin, voiceTest } = await sessionFrom({ scope: 'reception' });
  assert.deepEqual(origin, { kind: 'web', userId: USER }, 'runs as the tenant web call');
  assert.deepEqual(voiceTest, { userId: USER, profile: PROFILE, scope: 'reception' }, 'carried on the session');

  const DROPPED: Array<[string, unknown]> = [
    ['"x"', 'x'],
    ['""', ''],
    ['"RECEPTION"', 'RECEPTION'],
    ['"Reception"', 'Reception'],
    ['" reception"', ' reception'],
    ['1', 1],
    ['null', null],
    ['true', true],
    ['{}', {}],
    ['["reception"]', ['reception']],
  ];
  for (const [label, scope] of DROPPED) {
    assert.deepEqual(
      voiceTestOf({ metadata: metaWith({ scope }) }),
      { userId: USER, profile: PROFILE },
      `scope ${label}: dropped, still a test`,
    );
    assert.equal(isVoiceTestScope(scope), false, `isVoiceTestScope(${label})`);
    const s = await sessionFrom({ scope });
    assert.deepEqual(s.voiceTest, { userId: USER, profile: PROFILE }, `scope ${label}: no scope on the session`);
  }
  // Absent: today's parse.
  assert.deepEqual(voiceTestOf({ metadata: metaWith({}) }), { userId: USER, profile: PROFILE });
  // splitVoiceTest re-checks (a bad value reaching it directly is dropped).
  const forged = splitVoiceTest({ kind: 'voice_test', userId: USER, scope: 'x' as 'reception' });
  assert.deepEqual(forged.voiceTest, { userId: USER });
  ok('scope enum: "reception" kept and carried; x, "", RECEPTION, 1, null, absent … dropped');
}

// ── 2. The cap: scope reception → the account's own cap (baseMs); no scope → today.
{
  const reception = (await sessionFrom({ scope: 'reception' })).voiceTest;
  assert.equal(sessionMaxDurationMs(ACCOUNT_CAP_MS, reception), ACCOUNT_CAP_MS, 'reception: 30 min, not 120 s');
  // A minted maxSeconds does not shorten a reception test either.
  const receptionMinted = (await sessionFrom({ scope: 'reception', maxSeconds: 60 })).voiceTest;
  assert.deepEqual(receptionMinted, { userId: USER, profile: PROFILE, maxSeconds: 60, scope: 'reception' });
  assert.equal(sessionMaxDurationMs(ACCOUNT_CAP_MS, receptionMinted), ACCOUNT_CAP_MS, 'reception: maxSeconds ignored');
  // The account cap is the ceiling: a shorter profile cap still applies.
  assert.equal(sessionMaxDurationMs(5 * 60_000, reception), 5 * 60_000);

  // Without scope (or a dropped one): today's literal values.
  const plain = (await sessionFrom({})).voiceTest;
  assert.equal(sessionMaxDurationMs(ACCOUNT_CAP_MS, plain), 120000, 'no scope: 120 s');
  const minted = (await sessionFrom({ maxSeconds: 60 })).voiceTest;
  assert.equal(sessionMaxDurationMs(ACCOUNT_CAP_MS, minted), 60000, 'no scope: the minted 60 s');
  const upper = (await sessionFrom({ scope: 'RECEPTION' })).voiceTest;
  assert.equal(sessionMaxDurationMs(ACCOUNT_CAP_MS, upper), 120000, 'a dropped scope: 120 s');
  assert.equal(sessionMaxDurationMs(ACCOUNT_CAP_MS, null), 1800000, 'not a test: baseMs');
  ok('cap: reception → the account cap (30 min, maxSeconds ignored); no scope → 120 s / minted 60 s, as today');
}

// ── 3. Forwarding: scope rides inside the same voiceTest JSON, last key.
{
  const path = await pathFor(...(await (async () => {
    const { origin, voiceTest } = await sessionFrom({ scope: 'reception', connectorId: CONNECTOR });
    return [origin, { caller: '', voiceTest }] as const;
  })()));
  const expected = Buffer.from(
    JSON.stringify({ connectorId: CONNECTOR, profile: PROFILE, scope: 'reception' }),
    'utf8',
  ).toString('base64url');
  assert.equal(path, `/api/agent/config?userId=${USER}&voiceTest=${expected}`);
  assert.deepEqual(decode(path), { connectorId: CONNECTOR, profile: PROFILE, scope: 'reception' });

  // The byte cap counts the scope: at the cap forwarded, one byte over dropped.
  const sized = (bytes: number) => {
    const bare = JSON.stringify({ profile: { pad: '' }, scope: 'reception' });
    return { pad: 'a'.repeat(bytes - Buffer.byteLength(bare, 'utf8')) };
  };
  assert.equal(VOICE_TEST_PARAM_MAX_BYTES, 2048);
  const at = voiceTestConfigParam({ userId: USER, profile: sized(2048), scope: 'reception' });
  assert.ok(at, 'at the cap: forwarded');
  assert.equal(Buffer.from(at, 'base64url').length, 2048);
  assert.equal(voiceTestConfigParam({ userId: USER, profile: sized(2049), scope: 'reception' }), null, 'over: dropped');
  // Presence control for the over-cap line: the same profile WITHOUT scope fits (2049 - 20 bytes).
  assert.ok(voiceTestConfigParam({ userId: USER, profile: sized(2049) }), 'the scope bytes are what tip it over');
  ok('scope forwarded inside the voiceTest JSON (last key); the 2048-byte cap counts it');
}

// ── 4. BYTE-IDENTICAL: no scope / a dropped scope / not a test → today's literal requests.
{
  // Literals produced by the code BEFORE this change (worker main 4a7d5c5) for these inputs.
  const TODAY_WITH_CONNECTOR =
    'eyJjb25uZWN0b3JJZCI6IjY2NjY2NjY2LTc3NzctNDg4OC05OTk5LTAwMDAwMDAwMDAwMCIsInByb2ZpbGUiOnsidm9pY2VJZCI6Im1vY2stdm9pY2UiLCJsYW5ndWFnZSI6eyJwcmVmZXJyZWQiOiJoZSJ9fX0';
  const TODAY_NO_CONNECTOR =
    'eyJwcm9maWxlIjp7InZvaWNlSWQiOiJtb2NrLXZvaWNlIiwibGFuZ3VhZ2UiOnsicHJlZmVycmVkIjoiaGUifX19';
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['no scope, connector', { connectorId: CONNECTOR }, TODAY_WITH_CONNECTOR],
    ['no scope', {}, TODAY_NO_CONNECTOR],
    ['scope "RECEPTION" (dropped)', { scope: 'RECEPTION' }, TODAY_NO_CONNECTOR],
    ['scope 1 (dropped)', { scope: 1 }, TODAY_NO_CONNECTOR],
  ];
  for (const [label, extra, literal] of cases) {
    const { origin, voiceTest } = await sessionFrom(extra);
    assert.equal(voiceTestConfigParam(voiceTest), literal, `${label}: param`);
    assert.equal(
      await pathFor(origin, { caller: '', voiceTest }),
      `/api/agent/config?userId=11111111-2222-4333-8444-555555555555&voiceTest=${literal}`,
      `${label}: request`,
    );
  }
  // A non-test web call: no param, today's request, today's cap.
  const web = splitVoiceTest(
    await detectOrigin(ctxWith(JSON.stringify({ source: 'web', userId: USER, scope: 'reception' })), 50),
  );
  assert.equal(web.voiceTest, null);
  assert.equal(
    await pathFor(web.origin, { caller: '', voiceTest: web.voiceTest }),
    '/api/agent/config?userId=11111111-2222-4333-8444-555555555555',
  );
  assert.equal(sessionMaxDurationMs(ACCOUNT_CAP_MS, web.voiceTest), 1800000);
  ok('no scope / dropped scope / non-test web call: param, request and cap byte-identical to today');
}

Object.assign(console, quiet);
say('voice-test-scope: all ok');
