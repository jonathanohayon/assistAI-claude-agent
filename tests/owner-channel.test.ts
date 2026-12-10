// hasOwnerChannel (web inbound payload) → what the agent may say about a
// message the caller wants to leave (src/owner-channel.ts):
//   true → nothing added (the tenant's instructions, as today);
//   false / ABSENT (an older web, the neutral fallback) → the plain-truth
//   block: noted in the call log for the team, no transmission, no call
//   back, no delay promised.
// Receptionist calls only; outbound calls get nothing.
// The web is MOCKED (fetch stub). Mock data only (+1555).
// Run with:  npx tsx tests/owner-channel.test.ts
import assert from 'node:assert/strict';

process.env['INTERNAL_SECRET'] = 'mock';
process.env['APP_URL'] = 'http://web.test';
const { fetchConfig } = await import('../src/config-fetcher.js');
const { NO_OWNER_CHANNEL_BLOCK, ownerChannelBlock, ownerChannelOf, ownerChannelLogLine, ownerChannelServed } = await import('../src/owner-channel.js');
const { FALLBACK_INSTRUCTIONS } = await import('../src/fallback-persona.js');

// ── 1. The block: plain truth, vous, fr / he / en, no promise ───────────
assert.match(NO_OWNER_CHANNEL_BLOCK, /Je note votre demande pour l'équipe\./);
assert.match(NO_OWNER_CHANNEL_BLOCK, /he « .+ »/);
assert.match(NO_OWNER_CHANNEL_BLOCK, /en « I'm noting your request for the team\. »/);
assert.match(NO_OWNER_CHANNEL_BLOCK, /Ne propose PAS de prendre un message/);
assert.match(NO_OWNER_CHANNEL_BLOCK, /prime sur toute autre instruction/);
// The caller-facing examples never promise a call back or a delay, and say "vous".
const examples = [...NO_OWNER_CHANNEL_BLOCK.matchAll(/«([^»]*)»/g)].map((m) => m[1]!);
assert.equal(examples.length, 3);
for (const e of examples) {
  assert.doesNotMatch(e, /rappel|call (you )?back|ASAP|minutes?|heures?|hours?|bientôt|soon|transmi|pass(ed)? on/i, e);
  assert.doesNotMatch(e, /(?<!\p{L})(tu|te|toi|ton|ta|tes)(?!\p{L})/iu, `vous, not tu: ${e}`);
}

// ── 2. The switch, both ways ────────────────────────────────────────────
for (const kind of ['sip', 'web', 'unknown'] as const) {
  assert.equal(ownerChannelBlock({ originKind: kind, hasOwnerChannel: true }), '', `${kind}: channel → as today`);
  assert.equal(ownerChannelBlock({ originKind: kind, hasOwnerChannel: false }), NO_OWNER_CHANNEL_BLOCK, `${kind}: no channel`);
  assert.equal(ownerChannelBlock({ originKind: kind, hasOwnerChannel: undefined }), NO_OWNER_CHANNEL_BLOCK, `${kind}: absent = false`);
  for (const odd of ['true', 1, null, {}]) {
    assert.equal(ownerChannelBlock({ originKind: kind, hasOwnerChannel: odd }), NO_OWNER_CHANNEL_BLOCK, `${kind}: ${JSON.stringify(odd)} is not true`);
  }
}
// Outbound calls: nothing, whatever the flag.
for (const kind of ['campaign', 'outbound_test'] as const) {
  for (const flag of [true, false, undefined]) assert.equal(ownerChannelBlock({ originKind: kind, hasOwnerChannel: flag }), '');
}
assert.equal(ownerChannelOf(true), true);
assert.equal(ownerChannelOf(undefined), false);

// ── 3. The web payload → cfg (absent → no key) ──────────────────────────
let body: Record<string, unknown> = {};
globalThis.fetch = (async (url: string) => {
  const path = new URL(url).pathname;
  if (path === '/api/events') return new Response('{"ok":true}', { status: 200 });
  if (path.startsWith('/api/vox')) return new Response('{}', { status: 404 });
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
const SIP = { kind: 'sip', calledNumber: '+15550000001', channel: 'pstn' } as const;
const base = { instructions: 'Mock tenant prompt. Proposez de prendre un message.', greetingInstructions: 'Bonjour.' };

body = { ...base, hasOwnerChannel: true };
const withChannel = await fetchConfig(SIP);
assert.equal(withChannel.hasOwnerChannel, true);
assert.equal(ownerChannelBlock({ originKind: 'sip', hasOwnerChannel: withChannel.hasOwnerChannel }), '', 'a channel set → it offers (as today)');

body = { ...base, hasOwnerChannel: false };
const without = await fetchConfig(SIP);
assert.ok(!('hasOwnerChannel' in without), 'false → no key');
assert.equal(ownerChannelBlock({ originKind: 'sip', hasOwnerChannel: without.hasOwnerChannel }), NO_OWNER_CHANNEL_BLOCK, 'none → the plain truth');

body = { ...base };
const older = await fetchConfig(SIP);
assert.ok(!('hasOwnerChannel' in older), 'an older web (key absent) → no key');
assert.equal(ownerChannelBlock({ originKind: 'sip', hasOwnerChannel: older.hasOwnerChannel }), NO_OWNER_CHANNEL_BLOCK);

body = { ...base, hasOwnerChannel: 'true' };
assert.ok(!('hasOwnerChannel' in (await fetchConfig(SIP))), 'only a literal true is kept');

// canDeliverOwnerRecap: kept only as a boolean (true AND false), absent → no key.
body = { ...base, hasOwnerChannel: true, canDeliverOwnerRecap: false };
assert.equal((await fetchConfig(SIP)).canDeliverOwnerRecap, false, 'a served false is kept (it overrides hasOwnerChannel)');
body = { ...base, canDeliverOwnerRecap: true };
assert.equal((await fetchConfig(SIP)).canDeliverOwnerRecap, true);
assert.ok(!('canDeliverOwnerRecap' in older), 'an older web (key absent) → no key');
body = { ...base, canDeliverOwnerRecap: 'true' };
assert.ok(!('canDeliverOwnerRecap' in (await fetchConfig(SIP))), 'not a boolean → no key');

// ── 4. The neutral fallback promises no call back either ────────────────
assert.doesNotMatch(FALLBACK_INSTRUCTIONS, /rappellera/);
assert.match(FALLBACK_INSTRUCTIONS, /tu notes sa demande pour l'équipe/);

// ── The per-call log line: what was served, the origin, the block; no personal data ──
assert.equal(ownerChannelServed(true), 'true');
assert.equal(ownerChannelServed(false), 'false');
assert.equal(ownerChannelServed(undefined), 'absent');
assert.equal(ownerChannelServed('true'), 'invalid');
// The decided value (the one predicate canPromiseOwnerRecap) is logged too.
for (const [raw, deliver, origin, expected] of [
  [true, undefined, 'sip', '[owner-channel] has=true deliver=absent promise=true origin=sip block=none'],
  [false, undefined, 'sip', '[owner-channel] has=false deliver=absent promise=false origin=sip block=added'],
  [undefined, undefined, 'web', '[owner-channel] has=absent deliver=absent promise=false origin=web block=added'],
  [undefined, undefined, 'campaign', '[owner-channel] has=absent deliver=absent promise=false origin=campaign block=none'],
  [true, false, 'sip', '[owner-channel] has=true deliver=false promise=false origin=sip block=added'],
  [false, true, 'sip', '[owner-channel] has=false deliver=true promise=true origin=sip block=none'],
] as const) {
  const block = ownerChannelBlock({ originKind: origin, hasOwnerChannel: raw, canDeliverOwnerRecap: deliver });
  const line = ownerChannelLogLine({ originKind: origin, hasOwnerChannel: raw, canDeliverOwnerRecap: deliver, block });
  assert.equal(line, expected);
  assert.doesNotMatch(line, /\+?\d{6,}|@/, 'no phone number or e-mail in the line');
}
// agent.ts logs it once per call, right after the per-call context is assembled.
{
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  const at = src.indexOf("const PER_CALL_CONTEXT = [basePerCallContext, loyaltyLine, ownerBlock]");
  assert.ok(at > 0 && src.indexOf('ownerChannelLogLine({', at) > at, 'agent.ts logs the owner-channel line after building the per-call context');
}

console.log('ALL OWNER-CHANNEL TESTS PASSED');
