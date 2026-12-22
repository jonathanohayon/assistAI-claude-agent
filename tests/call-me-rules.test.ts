// The rules of a "call me" (the receptionist calls the account's owner):
//   1. voice, language and engine are the account's own (config by userId);
//   2. no recap: ONE marked test end (no transcript), so the minutes count;
//   3. transfer_call is not offered; and neither is ever promised.
// Controls: an ordinary inbound phone call keeps its call end and transfer.
// Mock data only, no network. Run with: npx tsx tests/call-me-rules.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env['APP_URL'] = 'https://example.test';
process.env['INTERNAL_SECRET'] = 'test-secret';
const USER = '00000000-0000-0000-0000-00000000000a';
const LINE = '+15550000002';

// What the mocked web serves: an account WITH a recap channel and a transfer number.
const SERVED = {
  instructions: 'Mock persona',
  voice: 'mock-voice',
  speed: 1.1,
  model: 'mock-model',
  realtimeProvider: 'openai',
  primaryLanguage: 'en',
  transferNumber: '+15550000009',
  hasOwnerChannel: true,
  canDeliverOwnerRecap: true,
};
const requests: { url: string; body: Record<string, unknown> | null }[] = [];
globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
  requests.push({ url: String(url), body: typeof init?.body === 'string' ? JSON.parse(init.body) : null });
  return new Response(JSON.stringify(String(url).includes('/api/agent/config') ? SERVED : { ok: true }), { status: 200 });
}) as typeof fetch;

const { callEndSkipped, callMeConfig } = await import('../src/call-me.js');
const { fetchConfig } = await import('../src/config-fetcher.js');
const { CALL_ME_BLOCK, canPromiseOwnerRecap, ownerChannelBlock } = await import('../src/owner-channel.js');
const { postCallEnd, postVoiceTestEnd } = await import('../src/post-call.js');
const { transferToolFor } = await import('../src/transfer.js');
const { inboundTestEndOf, sendInboundCallEnd } = await import('../src/voice-test.js');
type Origin = Parameters<typeof callEndSkipped>[0];

const CALL_ME: Origin = { kind: 'call_me', userId: USER };
const INBOUND: Origin = { kind: 'sip', calledNumber: LINE, channel: 'pstn' };
const quiet = async <T>(f: () => Promise<T>): Promise<T> => {
  const { log, warn } = console;
  console.log = console.warn = () => {};
  try {
    return await f();
  } finally {
    console.log = log;
    console.warn = warn;
  }
};

const real = { callEndSkipped, callMeConfig, inboundTestEndOf, transferToolFor, ownerChannelBlock };

/** Every rule and control, as failure lines (empty = green). Same steps as agent.ts. */
async function failures(impl: typeof real): Promise<string[]> {
  const out: string[] = [];
  const check = (ok: boolean, line: string) => void (ok || out.push(line));

  const run = (origin: Origin) =>
    quiet(async () => {
      requests.length = 0;
      const fetched = await fetchConfig(origin);
      const url = requests.find((r) => r.url.includes('/api/agent/config'))!.url;
      const cfg = impl.callMeConfig(origin, fetched);
      requests.length = 0;
      if (!impl.callEndSkipped(origin)) {
        await sendInboundCallEnd(impl.inboundTestEndOf(origin, null), {
          transcript: [{ role: 'user', text: 'Hello' }],
          fromNumber: '+15550000001',
          toNumber: LINE,
          userId: undefined,
          channel: 'pstn',
          durationSeconds: 61,
          engine: { provider: 'openai', model: 'mock-model' },
        } as Parameters<typeof sendInboundCallEnd>[1], { postCallEnd, postVoiceTestEnd });
      }
      const ends = requests.filter((r) => r.url.endsWith('/api/calls/end')).map((r) => r.body!);
      const block = impl.ownerChannelBlock({
        originKind: origin.kind,
        hasOwnerChannel: cfg.hasOwnerChannel,
        canDeliverOwnerRecap: cfg.canDeliverOwnerRecap,
      });
      return { url, fetched, cfg, ends, block, tools: Object.keys(impl.transferToolFor(origin, 'tool')) };
    });

  const me = await run(CALL_ME);
  check(me.url === `https://example.test/api/agent/config?userId=${USER}`, `rule 1: config url ${me.url}`);
  for (const k of ['voice', 'speed', 'model', 'realtimeProvider', 'primaryLanguage', 'instructions'] as const) {
    const got = (me.cfg as unknown as Record<string, unknown>)[k];
    check(got === SERVED[k], `rule 1: ${k} = ${JSON.stringify(got)}`);
  }
  check(me.ends.length === 1, `rule 2: ${me.ends.length} ends posted, want 1`);
  const end = me.ends[0] ?? {};
  check(end['isTest'] === true, 'rule 2: the end is not marked (a recap would be sent)');
  check(end['durationSeconds'] === 61 && end['userId'] === USER, 'rule 2: the minutes or the account are missing');
  check(JSON.stringify(end['transcript']) === '[]', 'rule 2: the transcript left the worker');
  check(me.tools.length === 0, `rule 3: tools ${me.tools.join()}`);
  check(me.cfg.transferNumber === '', 'rule 3: a transfer number is left');
  check(!canPromiseOwnerRecap(me.cfg.canDeliverOwnerRecap, me.cfg.hasOwnerChannel), 'promise: recap');
  check(!me.cfg.hasOwnerChannel, 'promise: owner channel');
  check(me.block === CALL_ME_BLOCK, 'promise: no call-me block');

  const phone = await run(INBOUND);
  check(phone.url.includes('?phone='), 'control: config by the line number');
  check(phone.cfg === phone.fetched, 'control: the config was changed');
  check(phone.cfg.transferNumber === SERVED.transferNumber, 'control: transfer number');
  check(phone.ends.length === 1 && !('isTest' in phone.ends[0]!), 'control: the ordinary call end (recap)');
  check((phone.ends[0]?.['transcript'] as unknown[] | undefined)?.length === 1, 'control: transcript');
  check(phone.tools.join() === 'transfer_call', 'control: transfer_call');
  check(canPromiseOwnerRecap(phone.cfg.canDeliverOwnerRecap, phone.cfg.hasOwnerChannel), 'control: promise');
  check(phone.block === '', 'control: no block');
  return out;
}

assert.deepEqual(await failures(real), [], 'the real code');

// Transfer: every other origin, as before (phone calls only).
for (const o of [{ kind: 'sip', channel: 'whatsapp' }, { kind: 'web' }, { kind: 'campaign' }, { kind: 'outbound_test' }, { kind: 'unknown' }]) {
  assert.deepEqual(transferToolFor(o, 'tool'), {}, JSON.stringify(o));
}
// The block never claims the request is kept anywhere.
assert.doesNotMatch(CALL_ME_BLOCK, /journal/i);

// Mutants: each broken piece must go red, on the named rule and nowhere else.
const mutants: [string, Partial<typeof real>, RegExp][] = [
  ['no end posted (minutes lost)', { callEndSkipped: (o) => o.kind === 'outbound_test' || o.kind === 'call_me' }, /^rule 2/],
  ['ordinary end (recap sent)', { inboundTestEndOf: (_o, v) => v }, /^rule 2/],
  ['transfer always offered', { transferToolFor: ((_o: unknown, t: unknown) => ({ transfer_call: t })) as never }, /^rule 3/],
  ['config left as served', { callMeConfig: (_o, c) => c }, /^(promise|rule 3)/],
  ['no call-me block', { ownerChannelBlock: () => '' }, /^promise/],
  ['voice replaced', { callMeConfig: (o, c) => (o.kind === 'call_me' ? { ...callMeConfig(o, c), voice: 'other' } : c) }, /^rule 1/],
  ['every call treated as a call-me', { inboundTestEndOf: () => ({ userId: USER }) }, /^control/],
];
for (const [name, m, want] of mutants) {
  const red = await failures({ ...real, ...m });
  assert.ok(red.length > 0 && red.every((l) => want.test(l)), `mutant "${name}": ${JSON.stringify(red)}`);
}

// agent.ts goes through these same functions.
const agent = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
assert.match(agent, /cfg = callMeConfig\(origin, await fetchConfig\(origin,/);
assert.match(agent, /if \(callEndSkipped\(origin\)\) return;/);
assert.match(agent, /\.\.\.transferToolFor\(origin, transferCallTool\),/);
assert.equal(agent.match(/transfer_call:/g), null, 'no other registration of transfer_call');

console.log(`ALL CALL-ME RULES TESTS PASSED (${mutants.length} mutants red)`);
