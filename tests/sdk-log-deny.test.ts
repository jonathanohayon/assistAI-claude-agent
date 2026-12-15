// Deny by default on every LiveKit SDK stdout line (src/pii-stdout-filter.ts):
// only allow-listed keys with short scalar values, the error NAME, and a msg
// that is one of the SDK's literal templates survive.
//
//   0. PROBE: the SDK's REAL code paths (performToolExecutions: success,
//      invalid arguments, a throwing tool; GPTLiveSession.handleEvent error)
//      with planted words: present WITHOUT the filter, gone WITH it.
//   1. A planted UNKNOWN key (top-level and nested) → gone.
//   2. The allow-listed diagnostics on real SDK line shapes → still there.
//   3. An over-bound string under an allowed key → dropped (64 kept, 65 not).
//   4. An interpolated msg (rtc-node's template-literal / pino %s form) →
//      "[sdk message]"; a known template kept.
//   5. A multi-KB line with an unknown key, split across 3 writes → reduced;
//      an unfinished one → dropped.
//   6. OUR lines (console mirror, tagged lines, a stack trace) byte-identical.
//   7. Drift: the generated template list = the installed SDK's literals.
// Mock data only.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ReadableStream } from 'node:stream/web';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { format } from 'node:util';

import { initializeLogger, log } from '@livekit/agents';

import { DRIFT_INSTRUCTION, driftMessage, knownTemplates, loggedKeys, scanSdkLogCalls } from '../scripts/sdk-log-scan.js';
import { consoleMirrorArgs } from '../src/console-scrub.js';
import { SDK_UNKNOWN_MSG, SDK_VALUE_MAX_CHARS, createLineFilter, stripPiiFromChunk, stripPiiFromLine } from '../src/pii-stdout-filter.js';
import { SDK_LOGGED_KEYS, SDK_LOG_TEMPLATES } from '../src/sdk-log-templates.js';

const CALLER = 'planted-caller-words-4471';
const AGENT = 'planted-agent-words-4472';
const NAME = 'planted-name-4473';
const PLANTED = [CALLER, AGENT, NAME, '4471', '4472', '4473'];
const hits = (s: string) => PLANTED.filter((p) => s.includes(p));

let groups = 0;
const ok = (m: string) => {
  groups++;
  process.stderr.write(`  ok - ${m}\n`); // stderr: stdout is captured by this test
};

// Capture the SDK logger's raw stdout (no filter installed in this file: the
// filter is applied as the pure function the installed wrapper calls).
const written: string[] = [];
const realWrite = process.stdout.write.bind(process.stdout);
(process.stdout as unknown as { write: (c: unknown, ...r: unknown[]) => boolean }).write = (c: unknown, ...r: unknown[]) => {
  written.push(typeof c === 'string' ? c : Buffer.from(c as Uint8Array).toString('utf8'));
  const cb = r.find((x) => typeof x === 'function') as undefined | (() => void);
  if (cb) cb();
  return true;
};
const flush = () => new Promise((r) => setTimeout(r, 50));
const take = () => written.splice(0).join('');
const lineOf = (s: string, msg: string) => s.split('\n').find((l) => l.includes(`"msg":"${msg}"`)) ?? '';

const require_ = createRequire(import.meta.url);
const sdkDist = require_.resolve('@livekit/agents').replace(/index\.(c?js)$/, '');
const imp = (p: string) => import(pathToFileURL(sdkDist + p).href);

initializeLogger({ pretty: false, level: 'info' }); // the worker's level in `start`

async function driveProbe(): Promise<void> {
  const { FunctionCall } = await imp('llm/chat_context.js');
  const { ToolContext, tool } = await imp('llm/tool_context.js');
  const { performToolExecutions } = await imp('voice/generation.js');
  const { GPTLiveSession } = await imp('llm/openai_realtime/gpt_live_model.js');
  const { z } = await import('zod');
  const book = tool({
    name: 'book_appointment',
    description: 'Book.',
    parameters: z.object({ name: z.string(), notes: z.string() }),
    execute: async () => `booked for ${NAME}: ${AGENT}`,
  });
  const boom = tool({
    name: 'lookup_client',
    description: 'Lookup.',
    parameters: z.object({ name: z.string() }),
    execute: async () => {
      throw new Error(`no client named ${NAME}`);
    },
  });
  const calls = [
    FunctionCall.create({ callId: 'c1', name: 'book_appointment', args: JSON.stringify({ name: NAME, notes: CALLER }) }),
    FunctionCall.create({ callId: 'c2', name: 'book_appointment', args: JSON.stringify({ name: NAME, notes: 42 }) }),
    FunctionCall.create({ callId: 'c3', name: 'lookup_client', args: JSON.stringify({ name: NAME }) }),
  ];
  const [task] = performToolExecutions({
    session: {},
    speechHandle: { id: 'speech_probe', _itemAdded: () => {} },
    toolCtx: new ToolContext([book, boom]),
    toolCallStream: new ReadableStream({
      start(c) {
        for (const fc of calls) c.enqueue(fc);
        c.close();
      },
    }),
    controller: new AbortController(),
  });
  await task.result;
  const fake = Object.assign(Object.create(GPTLiveSession.prototype), {
    logger: log(),
    emitError: () => {},
    handleResponseUsage: () => {},
    backendRunningResponses: new Map(),
    maybeContinueResponse: () => {},
  });
  GPTLiveSession.prototype.handleEvent.call(fake, { type: 'error', error: { type: 'invalid_request_error', message: `echo: ${CALLER}` } });
  await flush();
}

async function main() {
  // ── 0. PROBE ─────────────────────────────────────────────────────────
  await driveProbe();
  const raw = take();
  assert.deepEqual(hits(raw).sort(), [CALLER, NAME, '4471', '4473'].sort(), `sensor: WITHOUT the filter the planted words are on stdout: ${hits(raw)}`);
  const filtered = stripPiiFromChunk(raw);
  assert.deepEqual(hits(filtered), [], `WITH the filter no planted word: ${filtered}`);
  for (const msg of ['executing LLM tool call', 'invalid tool arguments', 'exception occurred while executing tool', 'GPT-Live returned an error']) {
    assert.ok(lineOf(filtered, msg), `presence: the « ${msg} » line is still there`);
  }
  assert.match(lineOf(filtered, 'exception occurred while executing tool'), /"error":\{"name":"Error"\}/);
  assert.match(lineOf(filtered, 'invalid tool arguments'), /"error\.type":"ZodError"/);
  process.stderr.write(`  probe BEFORE: ${lineOf(raw, 'exception occurred while executing tool').slice(0, 300)}…\n`);
  process.stderr.write(`  probe AFTER:  ${lineOf(filtered, 'exception occurred while executing tool')}\n`);
  ok('probe: the real SDK paths print the planted words without the filter; none with it; the lines + their templates stay');

  // ── 1. Unknown keys, top-level and nested ─────────────────────────────
  log().info({ speech_id: 'sp_1', detail: NAME, transcript_text: CALLER, nested: { deep: { who: NAME } }, function: 'book_appointment' }, 'executing LLM tool call');
  await flush();
  const unknownRaw = take();
  assert.ok(unknownRaw.includes(NAME) && unknownRaw.includes(CALLER), 'sensor: the planted unknown keys are in the raw line');
  const unknownOut = stripPiiFromLine(unknownRaw);
  assert.deepEqual(hits(unknownOut), [], `unknown keys gone: ${unknownOut}`);
  assert.ok(!/"detail"|"transcript_text"|"nested"/.test(unknownOut), 'not even the key names');
  assert.match(unknownOut, /"speech_id":"sp_1"/);
  assert.match(unknownOut, /"function":"book_appointment"/);
  assert.match(unknownOut, /"sdk_dropped":[3-9]\b/, 'the count of dropped keys (3 + the long code.file.path of this test file)');
  ok('a planted unknown key (detail, transcript_text, a nested one) → gone, key names too; the allowed keys stay');

  // ── 2. Allowed diagnostics on real SDK line shapes ────────────────────
  const job = log().child({ job_id: 'AJ_test01', room_id: 'RM_test01', agent_name: 'agent-test', room: 'call-_+15550001111_x' });
  job.warn({ attempt: 2, maxRetries: 3, error: new TypeError(`fetch failed for ${NAME}`), retryIntervalMs: 2000 }, 'OpenAI Realtime API connection failed; retrying');
  job.error({ errorCode: 'rate_limit_exceeded', 'error.type': 'invalid_request_error', 'lk.pii.error': `echo ${CALLER}` }, 'OpenAI Realtime API returned an error');
  job.info({ speech_id: 'speech_ab12', model: 'gpt-realtime-2025-08-28', durationMs: 412, ttftMs: 230.5, inputTokens: 120, isError: false }, 'executing LLM tool call');
  await flush();
  const diag = stripPiiFromChunk(take());
  assert.deepEqual(hits(diag), []);
  assert.ok(!diag.includes('15550001111'), 'the room name (a SIP room embeds the caller number) is not kept');
  for (const kept of [
    '"job_id":"AJ_test01"', '"room_id":"RM_test01"', '"agent_name":"agent-test"', '"attempt":2', '"maxRetries":3',
    '"retryIntervalMs":2000', '"error":{"name":"TypeError"}', '"errorCode":"rate_limit_exceeded"',
    '"error.type":"invalid_request_error"', '"pii_dropped":["error"]', '"speech_id":"speech_ab12"',
    '"model":"gpt-realtime-2025-08-28"', '"durationMs":412', '"ttftMs":230.5', '"inputTokens":120', '"isError":false',
    '"level":40', '"level":50', '"pid":', '"hostname":', '"time":', '"code.line.number":',
    '"msg":"OpenAI Realtime API connection failed; retrying"', '"msg":"OpenAI Realtime API returned an error"',
  ]) {
    assert.ok(diag.includes(kept), `diagnostic kept: ${kept}\n${diag}`);
  }
  ok('allowed diagnostics kept on real SDK shapes: job / room ids, attempts, durations, model, tokens, error name / code / type, level, time, pid, hostname, msg');

  // ── 3. The length bound ───────────────────────────────────────────────
  const at = 'm'.repeat(SDK_VALUE_MAX_CHARS);
  const over = 'x'.repeat(SDK_VALUE_MAX_CHARS - NAME.length) + NAME + 'y'; // 65 chars, the name inside
  const bounded = stripPiiFromLine(JSON.stringify({ level: 30, model: at, provider: over, msg: 'executing LLM tool call' }) + '\n');
  assert.equal(over.length, SDK_VALUE_MAX_CHARS + 1);
  assert.ok(bounded.includes(`"model":"${at}"`), `${SDK_VALUE_MAX_CHARS} chars kept`);
  assert.ok(!bounded.includes('"provider"') && !bounded.includes(NAME), `${SDK_VALUE_MAX_CHARS + 1} chars dropped: ${bounded}`);
  assert.ok(!stripPiiFromLine(JSON.stringify({ model: { id: NAME } })).includes(NAME), 'an object under an allowed key: dropped');
  assert.ok(!stripPiiFromLine(JSON.stringify({ model: [NAME] })).includes(NAME), 'an array under an allowed key: dropped');
  ok(`bound: a string of ${SDK_VALUE_MAX_CHARS} chars under an allowed key kept, ${SDK_VALUE_MAX_CHARS + 1} dropped; objects / arrays dropped`);

  // ── 4. Interpolated messages ──────────────────────────────────────────
  log().warn(`RoomEvent.TrackPublished: Could not find participant: sip_+15550001111 ${NAME}`); // rtc-node room.cjs:193 shape
  log().error('error reading stream: %s', `Error: ${CALLER}`); // rtc-node stream_reader.cjs:107 shape (pino fills %s)
  log().info('executing LLM tool call');
  await flush();
  const msgs = stripPiiFromChunk(take());
  assert.deepEqual(hits(msgs), []);
  assert.ok(!msgs.includes('15550001111'));
  assert.equal(msgs.split(`"msg":"${SDK_UNKNOWN_MSG}"`).length - 1, 2, `both interpolated messages → ${SDK_UNKNOWN_MSG}: ${msgs}`);
  assert.match(msgs, /"msg":"executing LLM tool call"/, 'a known template kept');
  ok(`interpolated msg (template literal, pino %s) → "${SDK_UNKNOWN_MSG}"; a known template kept`);

  // ── 5. A multi-KB line, split across 3 writes ─────────────────────────
  {
    const emitted: string[] = [];
    const timers: Array<() => void> = [];
    const f = createLineFilter((t) => emitted.push(t), (fn) => (timers.push(fn), timers.length), () => {});
    const big = JSON.stringify({ level: 30, time: 1, speech_id: 'sp_2', history: `${CALLER} `.repeat(200), msg: 'executing LLM tool call' }) + '\n';
    assert.ok(big.length > 4000);
    const a = Math.floor(big.length / 3);
    f.write(big.slice(0, a));
    f.write(big.slice(a, 2 * a));
    assert.equal(emitted.join(''), '', 'held until its newline');
    f.write(big.slice(2 * a));
    assert.equal(emitted.join(''), '{"level":30,"time":1,"speech_id":"sp_2","msg":"executing LLM tool call","sdk_dropped":1}\n');
    emitted.length = 0;
    f.write(big.slice(0, a));
    timers.at(-1)!();
    assert.equal(emitted.join(''), '', 'an unfinished SDK line is dropped');
    ok(`split: a ${big.length}-byte line with an unknown key cut across 3 writes → reduced; unfinished → dropped`);
  }

  // ── 6. Our lines: byte-identical ──────────────────────────────────────
  const ours = [
    format(...consoleMirrorArgs('agent', 'tool_error', 'lookup failed', { error: 'Error: upstream 503', detail: 'kept as today' })) + '\n',
    '[webhook_agent] turn t1 → ok in 412ms\n',
    '[openai-key] source=env\n',
    'Error: boom\n    at handler (agent.js:12:3)\n',
  ];
  for (const l of ours) assert.equal(stripPiiFromChunk(l), l, `ours unchanged: ${l}`);
  ok('our console lines (mirror with error + unknown keys, tagged lines, a stack trace): byte-identical');

  // ── 7. Drift guard ────────────────────────────────────────────────────
  const nodeModules = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules');
  const calls = scanSdkLogCalls(nodeModules);
  const scanned = { templates: knownTemplates(calls), keys: loggedKeys(calls) };
  assert.ok(scanned.templates.length > 500 && scanned.keys.length > 200, `scan sees the SDK (${scanned.templates.length} templates, ${scanned.keys.length} keys)`);
  const drift = driftMessage(scanned, { templates: SDK_LOG_TEMPLATES, keys: SDK_LOGGED_KEYS });
  assert.equal(drift, null, drift ?? '');
  // A simulated drift (a new SDK key + a new template, one template gone) prints the instruction verbatim.
  const simulated = driftMessage(
    { templates: [...scanned.templates.slice(1), 'a new sdk message'], keys: [...scanned.keys, 'lk.new_field'] },
    { templates: SDK_LOG_TEMPLATES, keys: SDK_LOGGED_KEYS },
  );
  assert.ok(simulated, 'a drift is reported');
  assert.equal(
    simulated.split('\n')[0],
    'SDK log surface changed: run `npx tsx scripts/sdk-log-scan.ts --write`, then review the diff of new keys / templates in src/sdk-log-templates.ts and SDK_ALLOWED_KEYS before committing',
  );
  assert.equal(simulated.split('\n')[0], DRIFT_INSTRUCTION);
  assert.match(simulated, /new keys: "lk\.new_field"/);
  assert.match(simulated, /new templates: "a new sdk message"/);
  assert.match(simulated, new RegExp(`removed templates: ${JSON.stringify(scanned.templates[0]).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  ok(`drift: the generated lists match the installed SDK (${scanned.templates.length} templates, ${scanned.keys.length} keys); a simulated drift prints the instruction verbatim + the diff`);

  (process.stdout as unknown as { write: typeof realWrite }).write = realWrite;
  console.log(`sdk-log-deny: all assertions passed (${groups} groups)`);
}

main().catch((e) => {
  (process.stdout as unknown as { write: typeof realWrite }).write = realWrite;
  console.error(e);
  process.exit(1);
});
