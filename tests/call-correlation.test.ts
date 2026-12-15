// One call, one correlation id, no room name.
//
//   A. CORRELATION: the LiveKit job id ("AJ_…", not personal) is on every SDK
//      line of the job (bound by the SDK itself, agents
//      dist/ipc/job_proc_lazy_main.js startJobRequest: logger.child({ job_id })
//      + setLoggerState, replayed here), it survives the stdout filter, and
//      OUR events (remoteLog: console mirror + posted metadata) carry the
//      SAME id as `job_id` (src/session-context.ts callIds + remote-log.ts).
//   B. ROOM NAME = the caller's number: a planted +1555 number inside a mock
//      SIP room name never reaches our console lines nor the posted events
//      (connect_phases, call_started, call_ended), nor the transfer / hang-up
//      error texts (the provider error echoes the room name: presence control).
// Mock web + mock LiveKit API (fetch replaced): no real host, key or number.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ReadableStream } from 'node:stream/web';
import { pathToFileURL } from 'node:url';

process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';
process.env['LIVEKIT_URL'] = 'wss://lk.invalid';
process.env['LIVEKIT_API_KEY'] = 'mock-key';
process.env['LIVEKIT_API_SECRET'] = 'mock-secret-mock-secret-mock-secret';

const { initializeLogger, log } = await import('@livekit/agents');
const { remoteLog } = await import('../src/remote-log.js');
const { callIds, runWithSession, callIdFromRoomName } = await import('../src/session-context.js');
const { callEndedEvent, callStartedEvent, connectPhasesEvent } = await import('../src/call-events.js');
const { stripPiiFromLine } = await import('../src/pii-stdout-filter.js');
const { transferCall } = await import('../src/transfer.js');
const { deleteRoom } = await import('../src/hangup.js');

const NUMBER = '+15550104488';
const DIGITS = NUMBER.slice(1);
const ROOM = `call-_${NUMBER}_mockRm7`;
const IDENTITY = `sip_${NUMBER}`;
const JOB = 'AJ_mockJob001';
const BUSINESS = '+15550000002';

let groups = 0;
const ok = (m: string) => {
  groups++;
  process.stderr.write(`  ok - ${m}\n`);
};

// ── captures: stdout (the SDK's pino lines), console (our lines), posts ──
const stdout: string[] = [];
const realWrite = process.stdout.write.bind(process.stdout);
(process.stdout as unknown as { write: (c: unknown, ...r: unknown[]) => boolean }).write = (c: unknown, ...r: unknown[]) => {
  stdout.push(typeof c === 'string' ? c : Buffer.from(c as Uint8Array).toString('utf8'));
  const cb = r.find((x) => typeof x === 'function') as undefined | (() => void);
  if (cb) cb();
  return true;
};
const METHODS = ['log', 'warn', 'error', 'info', 'debug'] as const;
const consoleLines: string[] = [];
const savedConsole = METHODS.map((m) => console[m]);
for (const m of METHODS) {
  console[m] = (...args: unknown[]) => {
    consoleLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
}
const restore = () => {
  (process.stdout as unknown as { write: typeof realWrite }).write = realWrite;
  METHODS.forEach((m, i) => {
    console[m] = savedConsole[i]!;
  });
};
interface Posted {
  event: string;
  message: string;
  metadata: Record<string, unknown>;
}
const posted: Posted[] = [];
const providerErrors: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith('/api/events')) {
    posted.push(JSON.parse(String(init?.body)) as Posted);
    return new Response('{}', { status: 200 });
  }
  if (url.includes('lk.invalid')) {
    // The LiveKit API echoing the room + the SIP identity in its error.
    const msg = `room ${ROOM} has no participant ${IDENTITY}`;
    providerErrors.push(msg);
    return new Response(JSON.stringify({ code: 'not_found', msg }), { status: 404, headers: { 'content-type': 'application/json' } });
  }
  return new Response('{}', { status: 200 });
}) as typeof fetch;
const flush = () => new Promise((r) => setTimeout(r, 50));

/** Every 7-digit slice of the planted number (and the room name itself). */
function noNumber(text: string, where: string): void {
  for (let i = 0; i + 7 <= DIGITS.length; i++) {
    assert.ok(!text.includes(DIGITS.slice(i, i + 7)), `${where}: no 7-digit slice "${DIGITS.slice(i, i + 7)}"\n${text}`);
  }
  assert.ok(!text.includes(ROOM), `${where}: no room name`);
}

const require_ = createRequire(import.meta.url);
const sdkDist = require_.resolve('@livekit/agents').replace(/index\.(c?js)$/, '');
const imp = (p: string) => import(pathToFileURL(sdkDist + p).href);

async function sdkToolErrorLine(): Promise<string> {
  const { FunctionCall } = await imp('llm/chat_context.js');
  const { ToolContext, tool } = await imp('llm/tool_context.js');
  const { performToolExecutions } = await imp('voice/generation.js');
  const { z } = await import('zod');
  const boom = tool({
    name: 'lookup_client',
    description: 'Lookup.',
    parameters: z.object({ q: z.string() }),
    execute: async () => {
      throw new Error('lookup failed');
    },
  });
  const [task] = performToolExecutions({
    session: {},
    speechHandle: { id: 'speech_c1', _itemAdded: () => {} },
    toolCtx: new ToolContext([boom]),
    toolCallStream: new ReadableStream({
      start(c) {
        c.enqueue(FunctionCall.create({ callId: 'c1', name: 'lookup_client', args: '{"q":"x"}' }));
        c.close();
      },
    }),
    controller: new AbortController(),
  });
  await task.result;
  await flush();
  return stdout.splice(0).join('').split('\n').find((l) => l.includes('exception occurred while executing tool')) ?? '';
}

async function main() {
  // ── A. correlation ────────────────────────────────────────────────────
  initializeLogger({ pretty: false, level: 'info' });
  const early = log(); // a logger taken before the job binding (module-level loggers)
  // Presence control: before the job binding, no job id on the SDK line.
  const before = stripPiiFromLine(await sdkToolErrorLine());
  assert.ok(before && !before.includes('job_id'), `control: no job_id before the job binding: ${before}`);
  // The SDK's own job binding (job_proc_lazy_main.js startJobRequest), replayed.
  const { setLoggerState } = await imp('log_core.js');
  const { loggerOptions } = await imp('log.js');
  setLoggerState(log().child({ jobID: JOB, job_id: JOB, room_id: 'RM_mockRoom1', agent_name: 'agent-test' }), loggerOptions());
  const sdkLine = stripPiiFromLine(await sdkToolErrorLine());
  early.info({ speech_id: 'speech_c1' }, 'executing LLM tool call');
  await flush();
  const earlyLine = stripPiiFromLine(stdout.splice(0).join('').trim());
  const sdkJob = (JSON.parse(sdkLine) as Record<string, unknown>)['job_id'];
  assert.equal(sdkJob, JOB, `the SDK line keeps job_id after the filter: ${sdkLine}`);
  assert.equal((JSON.parse(earlyLine) as Record<string, unknown>)['job_id'], JOB, `an early logger's line too (the SDK mixin): ${earlyLine}`);
  assert.ok(!sdkLine.includes(ROOM) && !sdkLine.includes('"room"'));

  // Our events, inside the call's session.
  const origin = { kind: 'sip' as const, calledNumber: BUSINESS, channel: 'pstn' as const };
  const ids = callIds({ id: JOB, room: { name: ROOM } });
  assert.deepEqual(ids, { jobId: JOB, callId: callIdFromRoomName(ROOM) });
  // Control: outside a session our line has no job_id.
  await remoteLog('agent', 'probe', 'outside a call', 'info', {});
  assert.ok(!consoleLines.join('\n').includes(JOB));
  consoleLines.length = 0;
  posted.length = 0;
  await runWithSession({ origin, ...ids }, async () => {
    const e = callStartedEvent(origin, ROOM);
    await remoteLog('agent', 'call_started', e.message, 'info', e.metadata);
  });
  const ourLine = consoleLines.join('\n');
  assert.ok(ourLine.includes(`"job_id":"${JOB}"`), `our console line carries job_id: ${ourLine}`);
  assert.equal(posted[0]?.metadata['job_id'], JOB, 'the posted event carries job_id');
  assert.equal(posted[0]?.metadata['callId'], callIdFromRoomName(ROOM));
  assert.equal(sdkJob, posted[0]?.metadata['job_id'], 'SDK line and our event: the SAME correlation id');
  process.stderr.write(`  SDK:  ${sdkLine}\n  OURS: ${ourLine}\n`);
  ok(`correlation: job_id ${JOB} on the SDK line (after the filter, early loggers too) and on our console line + posted event`);

  // ── B. room name ──────────────────────────────────────────────────────
  assert.ok(ROOM.includes(DIGITS), 'presence: the planted number IS in the room name given to the code');
  // The builders themselves (first layer; remoteLog's posted copy is the second).
  {
    const room = { sid: 'RM_mockRoom1', name: ROOM, serverUrl: 'wss://lk.invalid', remoteParticipantCount: 1 };
    const built = [connectPhasesEvent({ jobEntry: 0 }, 1, room), callStartedEvent(origin, ROOM), callEndedEvent({ transcriptEntries: 1, fromNumber: NUMBER, toNumber: BUSINESS, engine: {} })];
    noNumber(JSON.stringify(built.slice(0, 2)), 'connect_phases / call_started as built');
    noNumber(built[2]!.message, 'call_ended message as built');
    assert.equal(built[2]!.metadata['fromNumber'], NUMBER, 'call_ended metadata keeps fromNumber (the web hashes it at ingestion)');
  }
  consoleLines.length = 0;
  posted.length = 0;
  await runWithSession({ origin, ...ids }, async () => {
    const room = { sid: 'RM_mockRoom1', name: ROOM, serverUrl: 'wss://lk.invalid', remoteParticipantCount: 1 };
    const c = connectPhasesEvent({ jobEntry: 0, ctxConnectReturned: 90 }, 90, room);
    await remoteLog('latency', 'connect_phases', c.message, 'info', c.metadata);
    const s = callStartedEvent(origin, ROOM);
    await remoteLog('agent', 'call_started', s.message, 'info', s.metadata);
    const d = callEndedEvent({ transcriptEntries: 2, fromNumber: '', toNumber: BUSINESS, engine: { provider: 'openai' } });
    await remoteLog('agent', 'call_ended', d.message, 'info', d.metadata);
    // A generic event that hands a room name to remoteLog.
    await remoteLog('agent', 'probe_room', `room=${ROOM}`, 'info', { roomName: ROOM, room: { name: ROOM } });
  });
  const ours = consoleLines.join('\n');
  noNumber(ours, 'our console lines');
  const postedText = JSON.stringify(posted);
  noNumber(postedText, 'posted events');
  assert.equal(posted.length, 4);
  assert.match(postedText, /"roomName":"call-_…4488_mockRm7"/, 'the posted room name keeps its prefix + suffix, digits masked');
  assert.ok(postedText.includes(`room=${callIdFromRoomName(ROOM)}`), 'connect_phases message: the call id');
  assert.ok(postedText.includes(`"job_id":"${JOB}"`));
  ok('room name: the planted number reaches neither our console lines nor the posted events (connect_phases, call_started, call_ended, a generic roomName / room.name / room=)');

  consoleLines.length = 0;
  providerErrors.length = 0;
  const r = await transferCall({ roomName: ROOM, participantIdentity: IDENTITY, transferNumber: BUSINESS });
  await deleteRoom(ROOM);
  assert.equal(providerErrors.length, 2, 'presence: the mock LiveKit API was called twice');
  assert.ok(providerErrors.every((m) => m.includes(ROOM) && m.includes(IDENTITY)), 'presence: its error text echoes the room + identity');
  assert.equal(r.ok, false);
  const errText = `${r.error ?? ''}\n${consoleLines.join('\n')}`;
  noNumber(errText, 'transfer / hang-up errors');
  assert.ok(errText.includes(callIdFromRoomName(ROOM)) && errText.includes('[sip participant]'), `the error keeps its shape: ${errText}`);
  ok('provider errors (transfer REFER, hang-up deleteRoom) echo the room + SIP identity → call id / "[sip participant]"');

  restore();
  console.log(`call-correlation: all assertions passed (${groups} groups)`);
}

main().catch((e) => {
  restore();
  console.error(e);
  process.exit(1);
});
