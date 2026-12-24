// No caller number, SIP room name or caller / client name on the worker's
// CONSOLE (stdout / stderr). Stored events (POST /api/events) still carry the
// caller number in their metadata (the web hashes it at ingestion), but never
// a raw room name (masked: src/console-scrub.ts safeRoomName).
//
// The first commit of this file was a PROBE: it showed a planted number and a
// planted name DID reach the console (call_started, call_ended, call_metrics,
// the chatctx_snapshot mirror, the call-end recovery dump). The fix flipped it.
//
// agent.ts cannot be imported (it starts the worker): its events are built by
// the pure builders of src/call-events.ts, driven here through the real
// remoteLog; the wiring in agent.ts is covered by a strict source check.
//
// Mock web only: fetch is replaced, no real host, no real key, no real number.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';

const { remoteLog } = await import('../src/remote-log.js');
const { postCallEnd, recoveryDumpForLog, reportCallEndNotDelivered } = await import('../src/post-call.js');
const { callEndedEvent, callStartedEvent, connectPhasesEvent } = await import('../src/call-events.js');
const { callIdFromRoomName } = await import('../src/session-context.js');
const { chatctxSnapshotMetadata, maskPhoneLike, safeRoomName } = await import('../src/console-scrub.js');
const { urlOrigin } = await import('../src/brain-mode.js');

const PLANTED_NUMBER = '+15550107731';
const PLANTED_NAME = 'Planted Clientname';
const BUSINESS = '+15550000002';
const ROOM = `call-_${PLANTED_NUMBER}_mockRoomX`;
const TAIL = '…7731';

const METHODS = ['log', 'warn', 'error', 'info', 'debug'] as const;

/** Runs fn with every console method captured; returns all printed text. */
async function capture(fn: () => Promise<unknown> | unknown): Promise<string[]> {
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

/** Every 7+ digit slice of the planted number, and the name. */
function assertNoCallerData(out: string): void {
  const digits = PLANTED_NUMBER.replace(/\D/g, '');
  for (let i = 0; i + 7 <= digits.length; i++) {
    assert.ok(!out.includes(digits.slice(i, i + 7)), `no 7-digit slice "${digits.slice(i, i + 7)}" of the number`);
  }
  assert.ok(!out.includes(PLANTED_NAME), 'no caller name');
  assert.ok(!out.includes('Clientname'), 'no part of the caller name');
  assert.ok(!out.includes(ROOM), 'no room name');
}

interface Posted {
  url: string;
  body: { source: string; event: string; message: string; level: string; metadata: Record<string, unknown> };
}
let posted: Posted[] = [];
let callsEndStatus = 200;
let eventsMode: 'ok' | 'throw' | 'hang' = 'ok';

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith('/api/events')) {
    if (eventsMode === 'throw') throw new Error('events down');
    if (eventsMode === 'hang') return new Promise<Response>(() => {});
    posted.push({ url, body: JSON.parse(String(init?.body)) });
    return new Response('{}', { status: 200 });
  }
  if (url.endsWith('/api/calls/end')) return new Response('{}', { status: callsEndStatus });
  return new Response('{}', { status: 200 });
}) as typeof fetch;

const postedEvent = (name: string) => posted.filter((p) => p.body.event === name);

// ── remoteLog mirror ───────────────────────────────────────────────────────

test('mirror: caller keys masked on the console, POSTED metadata unchanged but for the room name', async () => {
  posted = [];
  const metadata = {
    fromNumber: PLANTED_NUMBER,
    callerNumber: PLANTED_NUMBER,
    phone: PLANTED_NUMBER,
    name: PLANTED_NAME,
    firstName: 'Clientname',
    clientName: PLANTED_NAME,
    callerName: PLANTED_NAME,
    roomName: ROOM,
    toNumber: BUSINESS,
    nested: { identity: `sip_${PLANTED_NUMBER}`, contactName: PLANTED_NAME },
  };
  const lines = await capture(() =>
    remoteLog('agent', 'probe_event', `room=${ROOM} from=${PLANTED_NUMBER} (${PLANTED_NUMBER.slice(1)})`, 'info', metadata),
  );
  const out = lines.join('\n');
  assert.equal(lines.length, 1, 'one mirror line');
  assertNoCallerData(out);
  assert.ok(out.includes(`from=${TAIL}`), 'tail in the message');
  assert.ok(out.includes(`"fromNumber":"${TAIL}"`), 'tail in metadata');
  assert.ok(out.includes(`room=${callIdFromRoomName(ROOM)}`), 'room name → call id in the message');
  assert.ok(out.includes(`"roomName":"${callIdFromRoomName(ROOM)}"`), 'roomName → call id');
  assert.ok(out.includes(`"toNumber":"${BUSINESS}"`), 'business number kept');
  assert.ok(out.includes('"clientName":"[redacted]"'));

  const ev = postedEvent('probe_event');
  assert.equal(ev.length, 1);
  // Posted: unchanged (the web hashes caller numbers at ingestion), but never a raw room name.
  assert.deepEqual(ev[0]!.body.metadata, { ...metadata, roomName: safeRoomName(ROOM) }, 'posted metadata: only the room name masked');
  assert.ok(ev[0]!.body.message.includes(`from=${PLANTED_NUMBER}`), 'posted message: from= as before');
  assert.ok(ev[0]!.body.message.includes(`room=${safeRoomName(ROOM)}`) && !JSON.stringify(ev[0]!.body).includes(ROOM), 'no raw room name posted');
});

test('mirror: UUIDs, decimals and short numbers are left alone', () => {
  const s = 'user 12345678-1234-4234-8234-123456789012 cost 0.1234567 ttfa 812ms tokens 1,234,567';
  assert.equal(maskPhoneLike(s), s);
  assert.equal(maskPhoneLike('call +972 50-123-4567 and 0501234567'), 'call …4567 and …4567');
});

// ── call lifecycle events (builders from agent.ts) ─────────────────────────

test('connect_phases: console + posted message show the call id, the posted room name is masked', async () => {
  posted = [];
  const room = { sid: 'RM_mock', name: ROOM, serverUrl: 'wss://lk.invalid', remoteParticipantCount: 1 };
  const e = connectPhasesEvent({ jobEntry: 0, ctxConnectReturned: 120 }, 120, room);
  const out = (await capture(() => remoteLog('latency', 'connect_phases', e.message, 'info', e.metadata))).join('\n');
  assertNoCallerData(out);
  assert.ok(out.includes(`room=${callIdFromRoomName(ROOM)}`));
  const p = postedEvent('connect_phases')[0]!;
  assert.equal(p.body.message, `Connect breakdown · jobEntry=0ms · ctxConnectReturned=120ms · room=${callIdFromRoomName(ROOM)}`);
  assert.deepEqual(p.body.metadata, { phases: { jobEntry: 0, ctxConnectReturned: 120 }, totalMs: 120, room: { ...room, name: safeRoomName(ROOM) } });
});

test('call_started: no room name on the console, the posted one masked', async () => {
  posted = [];
  const origin = { kind: 'sip' as const, calledNumber: BUSINESS, channel: 'pstn' as const };
  const e = callStartedEvent(origin, ROOM);
  const out = (await capture(() => remoteLog('agent', 'call_started', e.message, 'info', e.metadata))).join('\n');
  assertNoCallerData(out);
  assert.ok(out.includes(BUSINESS), 'the business line stays readable');
  const p = postedEvent('call_started')[0]!;
  assert.equal(p.body.message, `Session démarrée — SIP ${BUSINESS}`);
  assert.deepEqual(p.body.metadata, { origin, roomName: safeRoomName(ROOM) });
  assert.equal(safeRoomName(ROOM), 'call-_…7731_mockRoomX');
});

test('call_ended: from=…7731 on the console and in the posted message; posted metadata unchanged', async () => {
  posted = [];
  const engine = { provider: 'openai', model: 'mock-model' };
  const e = callEndedEvent({ transcriptEntries: 4, fromNumber: PLANTED_NUMBER, toNumber: BUSINESS, engine });
  const out = (await capture(() => remoteLog('agent', 'call_ended', e.message, 'info', e.metadata))).join('\n');
  assertNoCallerData(out);
  // The message's numbers both go through the safety net; metadata keeps toNumber.
  assert.ok(out.includes(`from=${TAIL} to=…0002`));
  assert.ok(out.includes(`"toNumber":"${BUSINESS}"`));
  assert.ok(out.includes(`"fromNumber":"${TAIL}"`));
  const p = postedEvent('call_ended')[0]!;
  assert.equal(p.body.message, `Appel terminé · 4 entries · from=${TAIL} to=${BUSINESS}`);
  assert.deepEqual(p.body.metadata, { transcriptEntries: 4, fromNumber: PLANTED_NUMBER, toNumber: BUSINESS, engine });
});

test('call_metrics: fromNumber masked on the console, posted unchanged', async () => {
  posted = [];
  const metadata = {
    ttfaMs: { mean: 800, p95: 900, count: 3 },
    fromNumber: PLANTED_NUMBER,
    toNumber: BUSINESS,
    origin: { kind: 'sip', calledNumber: BUSINESS, channel: 'pstn' },
  };
  const out = (await capture(() => remoteLog('latency', 'call_metrics', 'TTFA: 800ms', 'info', metadata))).join('\n');
  assertNoCallerData(out);
  assert.ok(out.includes(`"fromNumber":"${TAIL}"`));
  assert.deepEqual(postedEvent('call_metrics')[0]!.body.metadata, metadata);
});

test('chatctx_snapshot: lengths, counts and tool names only, on the console and in the posted event', async () => {
  posted = [];
  const context = {
    systemPrompt: 'mock system prompt',
    perCallContext: `caller ${PLANTED_NUMBER} ${PLANTED_NAME}`,
    greetingInstructions: 'Hello mock',
    callerHintBlock: `hint ${PLANTED_NUMBER}`,
    toolsRegistered: ['book_appointment', 'end_call', 'not a tool name'],
  };
  const lines = await capture(() => remoteLog('agent', 'chatctx_snapshot', 'ChatCtx assemblé', 'info', chatctxSnapshotMetadata(context)));
  assert.deepEqual(lines, [
    `[agent:chatctx_snapshot] system 18 chars · per-call ${context.perCallContext.length} chars · greeting 10 chars · tools 3: book_appointment, end_call, ?`,
  ]);
  assert.deepEqual(postedEvent('chatctx_snapshot')[0]!.body.metadata, {
    systemPromptChars: 18,
    perCallContextChars: context.perCallContext.length,
    greetingInstructionsChars: 10,
    callerHintBlockChars: context.callerHintBlock.length,
    toolCount: 3,
    toolsRegistered: ['book_appointment', 'end_call', '?'],
  });
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  assert.match(src, /'chatctx_snapshot',\s*`[^`]*`,\s*'info',\s*chatctxSnapshotMetadata\(\{/);
});

test('webhook_agent line: the URL origin only, never its path or query', () => {
  assert.equal(urlOrigin('https://agent.example.invalid:8443/hook/abc?token=s3cr3t'), 'https://agent.example.invalid:8443');
  assert.equal(urlOrigin('https://user:pw@agent.example.invalid/x'), 'https://agent.example.invalid');
  assert.equal(urlOrigin('not a url'), '?');
});

// ── call-end recovery dump + call_end_not_delivered ────────────────────────

const TRANSCRIPT = [
  { role: 'user' as const, text: `my name is ${PLANTED_NAME}, call me on ${PLANTED_NUMBER}` },
  { role: 'assistant' as const, text: 'mock reply' },
];
const WRITES = [
  { tool: 'book' as const, outcome: 'not_known' as const, date: '2026-03-02', time: '10:30' },
  { tool: 'cancel' as const, outcome: 'not_known' as const, eventId: 'evtmock123' },
];

function dumpOf(lines: string[]): Record<string, unknown> {
  const line = lines.find((l) => l.startsWith('[post-call]'));
  assert.ok(line, 'the recovery dump runs');
  return JSON.parse(line!.slice(line!.indexOf('{')));
}

test('recovery dump (3 × 500): masked number, exact writes, one call_end_not_delivered event', async () => {
  posted = [];
  callsEndStatus = 500;
  eventsMode = 'ok';
  const lines = await capture(() =>
    postCallEnd(TRANSCRIPT, PLANTED_NUMBER, BUSINESS, undefined, 'pstn', 30, undefined, { unconfirmedWrites: WRITES }),
  );
  const out = lines.join('\n');
  assertNoCallerData(out);
  const dump = dumpOf(lines);
  assert.equal(dump['fromNumber'], TAIL);
  assert.equal(dump['toNumber'], BUSINESS);
  assert.deepEqual(dump['unconfirmedWrites'], WRITES, 'writes kept, exact entries');
  assert.deepEqual(dump['transcript'], { redacted: true, entries: 2, user: 1, assistant: 1 });

  await new Promise((r) => setTimeout(r, 20));
  const ev = postedEvent('call_end_not_delivered');
  assert.equal(ev.length, 1, 'posted once');
  assert.equal(ev[0]!.body.level, 'error');
  assert.equal(ev[0]!.body.source, 'agent', 'the web contract: source agent');
  assert.deepEqual(ev[0]!.body.metadata, { lastFailure: '5xx', attempts: 3, unconfirmedWrites: 2 });
  assert.deepEqual(Object.keys(ev[0]!.body.metadata).sort(), ['attempts', 'lastFailure', 'unconfirmedWrites']);
  assert.equal(ev[0]!.body.message, 'call-end not delivered after 3 attempts; 2 unconfirmed writes in it');
  assertNoCallerData(JSON.stringify(ev[0]!.body));
});

test('recovery dump on a 4xx: one attempt, lastFailure 4xx', async () => {
  posted = [];
  callsEndStatus = 422;
  const lines = await capture(() => postCallEnd(TRANSCRIPT, PLANTED_NUMBER, BUSINESS, undefined, 'pstn', 30));
  assertNoCallerData(lines.join('\n'));
  assert.equal(dumpOf(lines)['fromNumber'], TAIL);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(postedEvent('call_end_not_delivered')[0]!.body.metadata, {
    lastFailure: '4xx',
    attempts: 1,
    unconfirmedWrites: 0,
  });
});

test('a delivered call-end sends no call_end_not_delivered event', async () => {
  posted = [];
  callsEndStatus = 200;
  const lines = await capture(() => postCallEnd(TRANSCRIPT, PLANTED_NUMBER, BUSINESS, undefined, 'pstn', 30));
  assert.ok(!lines.some((l) => l.startsWith('[post-call]')));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(postedEvent('call_end_not_delivered').length, 0);
});

test('events endpoint throwing or hanging: postCallEnd still resolves, same console output', async () => {
  callsEndStatus = 422;
  const outputs: string[] = [];
  for (const mode of ['ok', 'throw', 'hang'] as const) {
    eventsMode = mode;
    const lines = await capture(() =>
      postCallEnd(TRANSCRIPT, PLANTED_NUMBER, BUSINESS, undefined, 'pstn', 30, undefined, { unconfirmedWrites: WRITES }),
    );
    outputs.push(lines.filter((l) => !l.startsWith('[post-call:call_end_not_delivered]')).join('\n'));
  }
  eventsMode = 'ok';
  assert.equal(outputs[1], outputs[0]);
  assert.equal(outputs[2], outputs[0]);
});

test('reportCallEndNotDelivered: a sender that throws or hangs never throws, never waits', async () => {
  const info = { lastFailure: 'thrown' as const, attempts: 3, unconfirmedWrites: 1 };
  assert.doesNotThrow(() => reportCallEndNotDelivered(info, () => { throw new Error('sync'); }));
  assert.doesNotThrow(() => reportCallEndNotDelivered(info, async () => { throw new Error('async'); }));
  const t0 = Date.now();
  reportCallEndNotDelivered(info, () => new Promise<void>(() => {}));
  assert.ok(Date.now() - t0 < 50);
  await new Promise((r) => setTimeout(r, 10)); // no unhandled rejection surfaces
});

test('recoveryDumpForLog keeps only the contract fields of each write', () => {
  const dump = recoveryDumpForLog({
    transcript: [],
    fromNumber: PLANTED_NUMBER,
    unconfirmedWrites: [{ ...WRITES[0]!, note: PLANTED_NAME } as unknown as (typeof WRITES)[number]],
  });
  assert.deepEqual(dump.unconfirmedWrites, [WRITES[0]]);
  assertNoCallerData(JSON.stringify(dump));
});

// ── agent.ts wiring (source check: agent.ts cannot be imported) ────────────

test('agent.ts sends these events through the builders and the scrubbed mirror', () => {
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  assert.equal(src.match(/connectPhasesEvent\(/g)?.length, 1);
  assert.equal(src.match(/callStartedEvent\(/g)?.length, 1);
  assert.equal(src.match(/callEndedEvent\(/g)?.length, 1);
  assert.ok(src.includes("void remoteLog('latency', 'connect_phases', e.message, 'info', e.metadata);"));
  assert.ok(src.includes("void remoteLog('agent', 'call_started', e.message, 'info', e.metadata);"));
  assert.ok(src.includes("await remoteLog('agent', 'call_ended', e.message, 'info', e.metadata);"));
  assert.ok(!src.includes('room=${roomDiag.name}'), 'no inline connect_phases message left');
  assert.ok(!src.includes('from=${fromNumber'), 'no inline call_ended message left');
  assert.ok(src.includes('[webhook_agent] mode actif → ${urlOrigin(agentWebhook!.url)}'));
  assert.ok(!/console\.(log|warn|error|info|debug)\([^)]*\$\{(fromNumber|localFromNumber|ctx\.room\.name)/.test(src),
    'no bare console line prints the caller number or the room name');
  // call_metrics / chatctx_snapshot go through remoteLog (scrubbed mirror).
  assert.ok(src.includes("await remoteLog('latency', 'call_metrics', summary, 'info', {"));
  assert.ok(/remoteLog\(\s*'agent',\s*'chatctx_snapshot',/.test(src));
});

test('remote-log.ts mirrors through consoleMirrorArgs only', () => {
  const src = readFileSync(new URL('../src/remote-log.ts', import.meta.url), 'utf8');
  assert.equal(src.match(/console\.\w+\(/g)?.length, 1);
  assert.ok(src.includes('console.log(...consoleMirrorArgs(source, event, message, finalMetadata));'));
});
