// A thrown tool error never reaches the model, and its logged text is scrubbed.
//
// (1) The model's tool result. Tools run here through the SDK's own execution
// path: `performToolExecutions` in @livekit/agents dist/voice/generation.js
// (the function both the pipeline and the realtime paths of agent_activity.js
// call), which turns a tool's outcome into the FunctionCallOutput the model
// receives via `createToolOutput`. A thrown non-ToolError becomes a fixed
// sentence there. Nothing in this repo re-implements that: if an SDK upgrade
// drops the sanitizer, the absence checks below turn red. Every absence check
// is preceded by a probe showing the same harness DOES see the planted word
// when the tool returns it normally.
//
// (2) The log. The calendar tools no longer throw on a web failure: they
// return their NOT_KNOWN instruction (tests/tool-outcome.test.ts) and log the
// outcome, kind and status only. The SDK sentence stays the last net for any
// other thrown error; webFailureMessage (status, code, scrubbed excerpt) is
// still pinned against the old message below.
//
// Mock web only: fetch is replaced, no real host, no real key.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { format } from 'node:util';

import { initializeLogger, llm } from '@livekit/agents';
import { z } from 'zod';

import { withExplicitDay } from './helpers/day-said.js';

process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';

const { makeCalendarTools, webFailureMessage } = await import('../tools/calendar.js');
const { scrubLogExcerpt, maskPersonalData, LOG_EXCERPT_MAX } = await import('../src/log-excerpt.js');
const { notKnownText } = await import('../src/tool-outcome.js');

const ROOT = join(import.meta.dirname, '..');
// Not in the package's `exports`: loaded by file URL (the same module instance
// the package index loads).
const generation = await import(
  pathToFileURL(join(ROOT, 'node_modules/@livekit/agents/dist/voice/generation.js')).href
);

// The SDK's sentence for a thrown non-ToolError (createToolOutput, 1.11.0).
const SDK_SENTENCE = 'An internal error occurred';

initializeLogger({ pretty: false, level: 'error' });

// ---- mock values (none is real) ----

const PLANTED = 'invalid_grant OPENAI_API_KEY';
const FAKE_SK = 'sk-proj-Zq9mockMOCKmock0000mock1111';
const FAKE_BEARER = 'Bearer mockTokenAbc123';
const FAKE_SID = 'AC' + '0123456789abcdef'.repeat(2);
const FAKE_HEX = 'deadbeef'.repeat(5);
const FAKE_EMAIL = 'mock.person@example.com';
const PHONE_E164 = '+972501234567';
const PHONE_LOCAL = '050-123-4567';
const SECRETS_AND_PII = [FAKE_SK, 'mockTokenAbc123', FAKE_SID, FAKE_HEX, FAKE_EMAIL, PHONE_E164, PHONE_LOCAL];
const DIRTY_BODY = JSON.stringify({
  error: `invalid_grant for ${FAKE_EMAIL} (${PHONE_E164} / ${PHONE_LOCAL}) auth ${FAKE_BEARER} key ${FAKE_SK} sid ${FAKE_SID} ${FAKE_HEX}`,
});

// ---- mocked fetch: per path (status, body) ----

const answers = new Map<string, { status: number; body: string }>();
globalThis.fetch = (async (url: string) => {
  const path = new URL(url).pathname;
  const a = answers.get(path) ?? { status: 200, body: '{}' };
  return new Response(a.body, { status: a.status });
}) as typeof fetch;

// ---- the SDK harness ----

type ModelResult = { output: string; isError: boolean };

/** Runs one tool call through the SDK's performToolExecutions; returns what
 *  the model receives plus every SDK log line and console line written. */
const runThroughSdk = async (
  tool: unknown,
  args: unknown,
): Promise<{ result: ModelResult; logs: string[] }> => {
  const toolCtx = new llm.ToolContext({ probe_tool: tool } as never);
  const call = llm.FunctionCall.create({ callId: 'call_mock', name: 'probe_tool', args: JSON.stringify(args) });
  const toolCallStream = new ReadableStream({
    start(c) {
      c.enqueue(call);
      c.close();
    },
  });
  const logs: string[] = [];
  const realWrite = process.stdout.write;
  const realLog = console.log;
  const realError = console.error;
  // Capture the SDK's JSON log lines; let the test reporter's output through.
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    const text = String(chunk);
    if (text.startsWith('{"level"')) return (logs.push(text), true);
    return (realWrite as (...a: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
  }) as typeof process.stdout.write;
  console.log = (...a: unknown[]) => void logs.push(format(...a));
  console.error = (...a: unknown[]) => void logs.push(format(...a));
  try {
    const [task, toolOutput] = generation.performToolExecutions({
      session: { currentAgent: undefined },
      speechHandle: { id: 'speech_mock' },
      toolCtx,
      toolChoice: 'auto',
      toolCallStream,
      agentName: 'mock_agent',
      controller: new AbortController(),
    });
    await task.result;
    // Let a tool's background work (the booking's auto-save) settle.
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(toolOutput.output.length, 1, 'one tool output');
    const { output, isError } = toolOutput.output[0].toolCallOutput;
    return { result: { output, isError }, logs };
  } finally {
    process.stdout.write = realWrite;
    console.log = realLog;
    console.error = realError;
  }
};

const mockTool = (execute: () => Promise<unknown>) =>
  llm.tool({ description: 'mock tool', parameters: z.object({}), execute });

const sdkToolErrorLine = (logs: string[]): string => {
  const line = logs.find((l) => l.includes('exception occurred while executing tool'));
  assert.ok(line, 'the SDK logged the tool exception');
  return line;
};

const cal = makeCalendarTools({
  dialedPhone: '+15550000000',
  tenantUserId: '',
  getCallerPhone: () => '+15550000001',
  now: () => new Date('2026-11-01T10:00:00Z'),
});

// ---- (1) the model's tool result ----

test('probe: a tool RETURNING the planted word → the model receives it (the sensor works)', async () => {
  const { result } = await runThroughSdk(mockTool(async () => `result: ${PLANTED}`), {});
  assert.equal(result.isError, false);
  assert.ok(result.output.includes(PLANTED), result.output);
});

test('a tool THROWING the planted word → the model receives the SDK sentence only', async () => {
  const { result, logs } = await runThroughSdk(
    mockTool(async () => {
      throw new Error(`failed: ${PLANTED}`);
    }),
    {},
  );
  assert.equal(result.isError, true);
  assert.ok(!result.output.includes('invalid_grant'), result.output);
  assert.ok(!result.output.includes('OPENAI_API_KEY'), result.output);
  assert.equal(result.output, SDK_SENTENCE);
  // Probe for the log sensor: an unscrubbed thrown text IS seen in the SDK log.
  assert.ok(sdkToolErrorLine(logs).includes(PLANTED), 'the log capture sees a raw thrown text');
});

test('createToolOutput (the function the SDK calls in its catch) drops the thrown text', () => {
  const toolCall = llm.FunctionCall.create({ callId: 'call_mock', name: 'probe_tool', args: '{}' });
  const thrown = generation.createToolOutput({ toolCall, exception: new Error(PLANTED) });
  assert.equal(thrown.toolCallOutput.output, SDK_SENTENCE);
  const returned = generation.createToolOutput({ toolCall, output: PLANTED });
  assert.ok(returned.toolCallOutput.output.includes(PLANTED), 'probe: a returned text is kept');
});

// ---- (2) the real calendar tool on a 5xx: model result unchanged, log scrubbed ----

test('check_availability on a dirty 500: the model gets the NOT_KNOWN instruction, not an error; the log has the kind + status, no secret / PII', async () => {
  answers.set('/api/calendar/availability', { status: 500, body: DIRTY_BODY });
  const { result, logs } = await runThroughSdk(
    cal.check_availability,
    withExplicitDay(cal.check_availability, { date: '2026-12-01' }),
  );
  answers.clear();

  // The SDK hands a returned string to the model JSON-encoded.
  const expected = notKnownText('check_availability', { language: undefined, hasOwnerChannel: false });
  assert.deepEqual(result, { output: JSON.stringify(expected), isError: false });
  assert.ok(!result.output.includes('invalid_grant'), result.output);

  assert.ok(logs.includes('[tool-outcome] check_availability not_known 5xx status=500'), logs.join('\n'));
  assert.ok(!logs.some((l) => l.includes('exception occurred while executing tool')), 'nothing was thrown');
  for (const s of SECRETS_AND_PII) {
    for (const l of logs) assert.ok(!l.includes(s), `"${s}" in a log line: ${l}`);
  }
});

test('before / after: the model result is byte-identical for the old and the new thrown message', async () => {
  const path = '/api/calendar/availability';
  const oldMessage = `${path} → HTTP 500 : ${DIRTY_BODY.slice(0, 200)}`;
  const newMessage = webFailureMessage(path, 500, DIRTY_BODY);
  assert.notEqual(oldMessage, newMessage);

  const before = await runThroughSdk(
    mockTool(async () => {
      throw new Error(oldMessage);
    }),
    {},
  );
  const after = await runThroughSdk(
    mockTool(async () => {
      throw new Error(newMessage);
    }),
    {},
  );
  assert.deepEqual(after.result, before.result);
  assert.equal(after.result.output, SDK_SENTENCE);

  // Probe: the old message put the secret / PII in the SDK log line; the new one does not.
  const oldLine = sdkToolErrorLine(before.logs);
  assert.ok(oldLine.includes(FAKE_EMAIL) && oldLine.includes(PHONE_E164), 'the old line leaked (sensor works)');
  const newLine = sdkToolErrorLine(after.logs);
  for (const s of SECRETS_AND_PII) assert.ok(!newLine.includes(s), `"${s}" in ${newLine}`);
});

test('book_appointment: the background auto-save failing on a dirty 500 logs no secret / PII', async () => {
  answers.set('/api/calendar/book', { status: 200, body: JSON.stringify({ success: true }) });
  answers.set('/api/sheets/contact', { status: 500, body: DIRTY_BODY });
  const { result, logs } = await runThroughSdk(
    cal.book_appointment,
    withExplicitDay(cal.book_appointment, { name: 'Mock Client', date: '2026-12-01', time: '10:00', duration: 30 }),
  );
  answers.clear();

  assert.equal(result.isError, false, 'the booking itself succeeded');
  const failed = logs.find((l) => l.includes('save_contact (auto) failed'));
  assert.ok(failed, 'the auto-save failure was logged');
  assert.ok(failed.includes('/api/sheets/contact → HTTP 500 code=web_5xx'), failed);
  for (const s of SECRETS_AND_PII) {
    for (const l of logs) assert.ok(!l.includes(s), `"${s}" in a log line: ${l}`);
  }
});

// ---- the excerpt scrub itself ----

test('scrubLogExcerpt masks secrets, e-mails and phone numbers (probe: each is in the raw input)', () => {
  const cases: [string, string][] = [
    [`authorization: ${FAKE_BEARER}`, 'mockTokenAbc123'],
    [`key ${FAKE_SK}`, FAKE_SK],
    [`account ${FAKE_SID}`, FAKE_SID],
    [`token ${FAKE_HEX}`, FAKE_HEX],
    ['blob ' + 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0123456789', 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0123456789'],
    [`user ${FAKE_EMAIL} not found`, FAKE_EMAIL],
    [`caller ${PHONE_E164}`, PHONE_E164],
    ['caller +972 50-123-4567', '50-123-4567'],
    [`caller ${PHONE_LOCAL}`, PHONE_LOCAL],
    ['caller 0501234567', '0501234567'],
    ['office 02-1234567', '02-1234567'],
  ];
  for (const [raw, secret] of cases) {
    assert.ok(raw.includes(secret), `probe: ${raw}`);
    const out = scrubLogExcerpt(raw);
    assert.ok(!out.includes(secret), `${secret} survived: ${out}`);
  }
});

test('scrubLogExcerpt keeps the useful part: reason codes, dates, times, statuses', () => {
  assert.equal(scrubLogExcerpt('invalid_grant'), 'invalid_grant');
  assert.equal(scrubLogExcerpt('{"error":"Not Found"}'), '{"error":"Not Found"}');
  assert.equal(maskPersonalData('slot 2026-12-01 at 10:00, HTTP 503'), 'slot 2026-12-01 at 10:00, HTTP 503');
});

test('scrubLogExcerpt caps the length, after scrubbing (a cut never leaves a key half-kept)', () => {
  const long = 'word '.repeat(100);
  const out = scrubLogExcerpt(long);
  assert.equal(out.length, LOG_EXCERPT_MAX);
  assert.ok(out.endsWith('…'));
  // a key straddling the cap position is masked whole
  const straddling = 'word '.repeat(38) + FAKE_SK;
  assert.ok(!scrubLogExcerpt(straddling).includes('sk-proj'));
  assert.equal(scrubLogExcerpt(''), '');
});
