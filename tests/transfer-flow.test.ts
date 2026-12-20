// transfer_call: fixed sentences + the one owner-recap predicate
// (src/transfer-flow.ts, src/owner-channel.ts canPromiseOwnerRecap).
//   - announcement fr / en / he verbatim, another language → EN + faithfulness;
//   - REFER failure / our cap / no number → TRANSFER + NEXT by the predicate, once;
//   - a late REFER success after our cap → no second message;
//   - ask_client_agent, the per-call block and transfer all read the predicate.
// Mock data only. Run with:  npx tsx tests/transfer-flow.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { canPromiseOwnerRecap, NO_OWNER_CHANNEL_BLOCK, ownerChannelBlock } from '../src/owner-channel.js';
import { FAITHFUL_TRANSLATION, TOOL_SENTENCES } from '../src/tool-outcome.js';
import {
  TRANSFER_ALREADY_IN_PROGRESS,
  TRANSFER_ANNOUNCE_END,
  TRANSFER_FAILED_END,
  TRANSFER_REFER_TIMEOUT_MS,
  TRANSFER_RINGING_TIMEOUT_S,
  makeTransferFlow,
  referWithCap,
  transferAnnounceText,
  transferFailedText,
  type TransferFlowDeps,
} from '../src/transfer-flow.js';
import type { TransferResult } from '../src/transfer.js';
import { makeClientAgentTools } from '../tools/client-agent.js';

// ── 1. The approved sentences, character for character ──────────────────
assert.deepEqual(TOOL_SENTENCES.TRANSFER_ANNOUNCE, {
  fr: "Je vous mets en relation avec l'équipe, un instant.",
  en: "I'm putting you through to the team, one moment.",
  he: 'אעביר אתכם לצוות, רגע אחד.',
});
assert.deepEqual(TOOL_SENTENCES.TRANSFER, {
  fr: "Je n'ai pas réussi à vous mettre en relation.",
  en: "I wasn't able to put you through.",
  he: 'לא הצלחתי להעביר את השיחה.',
});
assert.equal(TRANSFER_REFER_TIMEOUT_MS, 23_000);
assert.equal(TRANSFER_RINGING_TIMEOUT_S, 20);
assert.ok(TRANSFER_RINGING_TIMEOUT_S * 1000 < TRANSFER_REFER_TIMEOUT_MS, 'LiveKit gives up before our cap');
assert.equal(TRANSFER_ANNOUNCE_END, 'Say nothing else after that.');
assert.equal(TRANSFER_FAILED_END, 'Add nothing else in this reply.');

// ── 2. The announcement ─────────────────────────────────────────────────
assert.equal(transferAnnounceText('fr'), "Say exactly: «Je vous mets en relation avec l'équipe, un instant.» Say nothing else after that.");
assert.equal(transferAnnounceText('en'), "Say exactly: «I'm putting you through to the team, one moment.» Say nothing else after that.");
assert.equal(transferAnnounceText('he'), 'Say exactly: «אעביר אתכם לצוות, רגע אחד.» Say nothing else after that.');
assert.equal(transferAnnounceText('he-IL'), transferAnnounceText('he'), 'a region suffix is ignored');
assert.equal(transferAnnounceText(undefined), transferAnnounceText('fr'), 'absent → fr, like tool-outcome');
assert.equal(
  transferAnnounceText('ru'),
  `Say exactly: «I'm putting you through to the team, one moment.» Say nothing else after that. ${FAITHFUL_TRANSLATION}`,
);
for (const l of ['fr', 'en', 'he']) assert.ok(!transferAnnounceText(l).includes(FAITHFUL_TRANSLATION));

// ── 3. The failure line: TRANSFER + NEXT by the predicate ───────────────
for (const lang of ['fr', 'en', 'he'] as const) {
  assert.equal(
    transferFailedText(lang, true),
    `Say exactly: «${TOOL_SENTENCES.TRANSFER[lang]}» Then say: «${TOOL_SENTENCES.NEXT_WITH_CHANNEL[lang]}» Add nothing else in this reply.`,
  );
  assert.equal(
    transferFailedText(lang, false),
    `Say exactly: «${TOOL_SENTENCES.TRANSFER[lang]}» Then say: «${TOOL_SENTENCES.NEXT_WITHOUT[lang]}» Add nothing else in this reply.`,
  );
}
assert.equal(
  transferFailedText('he', false),
  'Say exactly: «לא הצלחתי להעביר את השיחה.» Then say: «אתם מוזמנים להתקשר שוב קצת מאוחר יותר.» Add nothing else in this reply.',
);
assert.ok(transferFailedText('es', false).endsWith(FAITHFUL_TRANSLATION));
for (const l of ['fr', 'en', 'he', 'es']) {
  assert.ok(transferFailedText(l, true).includes(TRANSFER_FAILED_END));
  assert.ok(!transferFailedText(l, true).includes(TRANSFER_ANNOUNCE_END), 'the call goes on after a failure');
  assert.ok(transferAnnounceText(l).includes(TRANSFER_ANNOUNCE_END));
  assert.ok(!transferAnnounceText(l).includes(TRANSFER_FAILED_END));
}
assert.ok(transferFailedText('es', false).includes(TOOL_SENTENCES.TRANSFER.en));
for (const t of [transferFailedText('fr', false), transferFailedText('en', true), transferAnnounceText('en')]) {
  assert.doesNotMatch(t, /apologi|offer to take a message|improvis/i, 'nothing left to the model');
}

// ── 4. The flow ─────────────────────────────────────────────────────────
const quiet = <T>(f: () => Promise<T>): Promise<T> => {
  const w = console.warn;
  console.warn = () => {};
  return f().finally(() => (console.warn = w));
};
const harness = (over: Partial<TransferFlowDeps> & { referResult?: () => Promise<TransferResult> } = {}) => {
  const said: string[] = [];
  const logs: Array<{ message: string; meta: Record<string, unknown> }> = [];
  const refers: string[] = [];
  let clock = 1_000;
  const flow = makeTransferFlow({
    now: () => (clock += 250),
    canTransfer: true,
    getLanguage: () => 'fr',
    canPromiseRecap: false,
    findIdentity: () => 'sip_+15550000001',
    waitForAnnouncement: async () => {},
    refer: (id) => {
      refers.push(id);
      return over.referResult ? over.referResult() : Promise.resolve({ ok: true });
    },
    say: (i) => void said.push(i),
    log: (message, _level, meta) => void logs.push({ message, meta }),
    ...over,
  });
  return { flow, said, logs, refers };
};

{
  // success: the announcement, then the REFER, no failure line
  const h = harness();
  const out = h.flow.execute('urgent');
  assert.equal(out, transferAnnounceText('fr'));
  await h.flow.background();
  assert.deepEqual(h.refers, ['sip_+15550000001']);
  assert.deepEqual(h.said, [], 'a successful REFER → no failure message');
  assert.deepEqual(h.flow.state(), { attempted: true, ok: true, reason: 'urgent', durationMs: 250 });
  assert.equal(h.logs.at(-1)?.meta['durationMs'], 250, 'the duration is logged on a success');
  // a second call
  assert.equal(h.flow.execute('urgent'), TRANSFER_ALREADY_IN_PROGRESS);
  assert.equal(TRANSFER_ALREADY_IN_PROGRESS, 'A transfer is already in progress. Say nothing more.');
  assert.equal(h.refers.length, 1);
}
{
  // order: the announcement is returned before the REFER starts
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const h = harness({ waitForAnnouncement: () => gate });
  h.flow.execute(null);
  await Promise.resolve();
  assert.equal(h.refers.length, 0, 'no REFER before the announcement has played');
  release();
  await h.flow.background();
  assert.equal(h.refers.length, 1);
}
{
  // REFER failure → exactly one fixed failure instruction
  for (const promise of [true, false]) {
    const h = harness({ canPromiseRecap: promise, getLanguage: () => 'he', referResult: async () => ({ ok: false, error: 'sip 486' }) });
    assert.equal(h.flow.execute(undefined), transferAnnounceText('he'));
    await h.flow.background();
    assert.deepEqual(h.said, [transferFailedText('he', promise)]);
    assert.equal(h.flow.state().ok, false);
    assert.equal(h.flow.state().error, 'sip 486');
    assert.equal(h.flow.state().durationMs, 250, 'duration on a failure');
    assert.equal(h.logs.at(-1)?.meta['durationMs'], 250);
  }
}
{
  // no SIP participant → failure line
  const h = harness({ findIdentity: () => null });
  h.flow.execute(null);
  await h.flow.background();
  assert.deepEqual(h.said, [transferFailedText('fr', false)]);
  assert.equal(h.refers.length, 0);
}
{
  // no transfer number → TRANSFER + NEXT, as the tool's return, nothing spoken later
  for (const promise of [true, false]) {
    const h = harness({ canTransfer: false, canPromiseRecap: promise, getLanguage: () => 'en' });
    assert.equal(h.flow.execute('cannot_help'), transferFailedText('en', promise));
    await h.flow.background();
    assert.deepEqual(h.said, []);
    assert.equal(h.refers.length, 0);
    assert.equal(h.flow.state().error, 'no_transfer_number');
    assert.equal(h.flow.execute('cannot_help'), TRANSFER_ALREADY_IN_PROGRESS);
  }
}
{
  // REFER hang → our cap → the failure line once; a LATE success → no second message
  let resolveLate!: (r: TransferResult) => void;
  const h = harness({
    referTimeoutMs: 20,
    referResult: () => new Promise<TransferResult>((r) => (resolveLate = r)),
  });
  h.flow.execute(null);
  await quiet(() => h.flow.background());
  assert.deepEqual(h.said, [transferFailedText('fr', false)], 'the cap → the failure line once');
  assert.equal(h.flow.state().error, 'refer_timeout');
  assert.equal(h.flow.state().durationMs, 250, 'duration on a timeout');
  assert.ok(h.logs.some((l) => l.meta['error'] === 'refer_timeout' && l.meta['durationMs'] === 250));
  assert.ok(h.logs.some((l) => l.meta['error'] === 'refer_timeout'), 'closed code logged');
  resolveLate({ ok: true });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.said.length, 1, 'a late success never produces a second message');
  assert.ok(h.logs.some((l) => l.meta['error'] === 'refer_late'), 'the late answer is logged');
  const st = h.flow.state();
  assert.equal(st.ok, true, 'the call report follows the late success');
  assert.equal(st.late, true, 'marked late');
  assert.equal(st.durationMs, 500, 'duration of the late REFER');
  assert.ok(h.logs.some((l) => l.meta['error'] === 'refer_late' && l.meta['late'] === true && l.meta['durationMs'] === 500));
  for (const l of h.logs) assert.doesNotMatch(JSON.stringify(l), /\+1555/, 'no caller number in the logs');
}
{
  // referWithCap never throws; default cap is TRANSFER_REFER_TIMEOUT_MS
  assert.deepEqual(await referWithCap(() => Promise.reject(new Error('boom')), 50), { ok: false, error: 'refer_threw' });
  assert.deepEqual(await referWithCap(() => { throw new Error('sync'); }, 50), { ok: false, error: 'refer_threw' });
  assert.deepEqual(await referWithCap(async () => ({ ok: true }), 50), { ok: true });
  let late = 0;
  const r = await referWithCap(() => new Promise((res) => setTimeout(() => res({ ok: false, error: 'x' }), 30)), 5, () => late++);
  assert.deepEqual(r, { ok: false, error: 'refer_timeout' });
  await new Promise((res) => setTimeout(res, 40));
  assert.equal(late, 1);
}

// ── 4b. transferCall asks LiveKit to give up ringing before our cap ─────
{
  const { SipClient } = await import('livekit-server-sdk');
  const { transferCall } = await import('../src/transfer.js');
  const proto = SipClient.prototype as unknown as { transferSipParticipant: (...a: unknown[]) => Promise<void> };
  const orig = proto.transferSipParticipant;
  const saved = { ...process.env };
  process.env['LIVEKIT_URL'] = 'wss://livekit.example.test';
  process.env['LIVEKIT_API_KEY'] = 'mock-key';
  process.env['LIVEKIT_API_SECRET'] = 'mock-secret';
  const calls: unknown[][] = [];
  proto.transferSipParticipant = async (...a: unknown[]) => void calls.push(a);
  try {
    const r = await transferCall({ roomName: 'mock-room', participantIdentity: 'sip_+15550000001', transferNumber: '+15550000002' });
    assert.deepEqual(r, { ok: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]![2], 'tel:+15550000002');
    assert.deepEqual(calls[0]![3], { playDialtone: true, ringingTimeout: 20 });
  } finally {
    proto.transferSipParticipant = orig;
    process.env = saved;
  }
}

// ── 5. The predicate matrix: transfer, ask_client_agent, the block ──────
const askNoAnswer = async (hasOwnerChannel: unknown, canDeliverOwnerRecap: unknown) => {
  const tools = makeClientAgentTools({
    webhook: { url: 'https://agent.example.test/hook' },
    getCallId: () => 'mock-call',
    getLanguage: () => 'fr',
    getCallerSaid: () => 'mock words',
    getHistory: () => [],
    hasOwnerChannel,
    ...(canDeliverOwnerRecap === undefined ? {} : { canDeliverOwnerRecap }),
    ask: async () => ({ answer: null, elapsedMs: 1, failure: 'timeout' as const }),
  });
  const log = console.log;
  console.log = () => {};
  try {
    return await (tools.ask_client_agent as unknown as { execute: (a: unknown, o: unknown) => Promise<string> }).execute({ question: 'q' }, {});
  } finally {
    console.log = log;
  }
};
for (const deliver of [true, false, undefined]) {
  for (const has of [true, false]) {
    const expected = deliver === undefined ? has : deliver;
    const label = `deliver=${String(deliver)} has=${has}`;
    assert.equal(canPromiseOwnerRecap(deliver, has), expected, label);
    // transfer
    const h = harness({ canTransfer: false, canPromiseRecap: canPromiseOwnerRecap(deliver, has) });
    assert.equal(h.flow.execute(null), transferFailedText('fr', expected), `transfer ${label}`);
    // ask_client_agent
    const ask = await askNoAnswer(has, deliver);
    if (expected) assert.match(ask, /offer to take a message/, `ask ${label}`);
    else {
      assert.match(ask, /you note their request for the team/, `ask ${label}`);
      assert.doesNotMatch(ask, /offer to take a message \(/, `ask ${label}`);
    }
    // the per-call block
    assert.equal(
      ownerChannelBlock({ originKind: 'sip', hasOwnerChannel: has, ...(deliver === undefined ? {} : { canDeliverOwnerRecap: deliver }) }),
      expected ? '' : NO_OWNER_CHANNEL_BLOCK,
      `block ${label}`,
    );
  }
}
// never true by default
assert.equal(canPromiseOwnerRecap(undefined, undefined), false);
assert.equal(canPromiseOwnerRecap('true', 'true'), false);
assert.equal(ownerChannelBlock({ originKind: 'sip', hasOwnerChannel: undefined }), NO_OWNER_CHANNEL_BLOCK);
assert.match(await askNoAnswer(undefined, undefined), /you note their request for the team/);

// ── 6. agent.ts wiring (strict source check: agent.ts starts the worker) ──
{
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  for (const gone of [
    'that you are transferring them to someone from the team',
    "The transfer didn't go through. Apologise",
    'No one can take the call right now.',
  ]) {
    assert.ok(!src.includes(gone), `agent.ts no longer improvises: ${gone}`);
  }
  assert.match(src, /const promiseOwnerRecap = canPromiseOwnerRecap\(cfg\.canDeliverOwnerRecap, cfg\.hasOwnerChannel\);/);
  const flowAt = src.indexOf('const transferFlow = makeTransferFlow({');
  assert.ok(flowAt > 0, 'agent.ts builds the transfer flow');
  const flowBlock = src.slice(flowAt, src.indexOf('});', src.indexOf("log: (message, level, metadata) =>", flowAt)));
  assert.match(flowBlock, /getLanguage: callerLanguage,/);
  assert.match(flowBlock, /canPromiseRecap: promiseOwnerRecap,/);
  assert.match(flowBlock, /refer: \(identity\) =>\s*transferCall\(/);
  assert.match(flowBlock, /say: \(instructions\) => session\.generateReply\(\{ instructions \}\)/);
  assert.match(src, /execute: async \(\{ reason \}\) => \{\s*logToolCall\('transfer_call', \{ reason \}\);\s*return transferFlow\.execute\(reason\);\s*\}/);
  assert.match(src, /transferFlow\.state\(\)\.attempted \? \{ transfer: transferFlow\.state\(\) \}/);
  // the block, the log line and ask_client_agent get canDeliverOwnerRecap
  assert.match(src, /ownerChannelBlock\(\{\s*originKind: origin\.kind,\s*hasOwnerChannel: cfg\.hasOwnerChannel,\s*canDeliverOwnerRecap: cfg\.canDeliverOwnerRecap,\s*\}\)/);
  assert.match(src, /ownerChannelLogLine\(\{\s*originKind: origin\.kind,\s*hasOwnerChannel: cfg\.hasOwnerChannel,\s*canDeliverOwnerRecap: cfg\.canDeliverOwnerRecap,/);
  assert.match(src, /promise: promiseOwnerRecap,/);
  const ca = src.slice(src.indexOf('makeClientAgentTools({'), src.indexOf('getCallerSaid:', src.indexOf('makeClientAgentTools({')));
  assert.match(ca, /canDeliverOwnerRecap: cfg\.canDeliverOwnerRecap,/, 'ask_client_agent gets canDeliverOwnerRecap');
}

console.log('ALL TRANSFER-FLOW TESTS PASSED');
