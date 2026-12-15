// No conversation text in stdout from the LiveKit SDK's OWN logger, driven
// through the REAL SDK logger (@livekit/agents initializeLogger + log()):
//   0. PROBE: without the filter, a planted tool argument DOES reach stdout
//      (the sensor works: the SDK prints `lk.pii.*` at info).
//   1. With src/pii-stdout-filter.ts: the planted tool argument (« Executing
//      LLM tool call », lk.pii.arguments) and a planted caller transcript
//      (lk.pii.user_input, the « skipping user input » warns) never reach
//      stdout; the line itself and its non-pii fields still do (presence),
//      with the dropped key NAMES.
//   2. Non-JSON writes (a stack trace, our own console lines, a text that
//      merely mentions lk.pii.) pass byte-identical.
//   3. The tools' free-text `reason` → a closed token (end_call, transfer_call).
//   4. agent.ts: the filter installed before anything logs; session.start with
//      record: false (nothing uploaded to LiveKit Cloud); both reasons through
//      reasonToken.
// Mock data only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { initializeLogger, log } from '@livekit/agents';

import { installPiiStdoutFilter, stripPiiFromChunk, stripPiiFromLine } from '../src/pii-stdout-filter.js';
import { END_CALL_REASONS, TRANSFER_REASONS, reasonToken } from '../src/tool-log.js';

const PLANTED_NAME = 'planted-name-8812';
const PLANTED_NOTE = 'planted-note please call me back Tuesday';
const PLANTED_USER = 'planted-transcript-5521 je voudrais un rendez-vous';

let groups = 0;
const ok = (m: string) => {
  groups++;
  process.stderr.write(`  ok - ${m}\n`); // stderr: stdout is captured by this test
};

// Capture what reaches the REAL process.stdout (below any filter).
const written: string[] = [];
const realWrite = process.stdout.write.bind(process.stdout);
(process.stdout as unknown as { write: (c: unknown, ...r: unknown[]) => boolean }).write = (c: unknown, ...r: unknown[]) => {
  written.push(typeof c === 'string' ? c : Buffer.from(c as Uint8Array).toString('utf8'));
  return true || realWrite(c as string, ...(r as []));
};
const flush = () => new Promise((r) => setTimeout(r, 50));
const take = () => written.splice(0).join('');

initializeLogger({ pretty: false, level: 'info' });
const toolCall = () =>
  log().info(
    { function: 'book_appointment', 'lk.pii.arguments': { name: PLANTED_NAME, notes: PLANTED_NOTE }, speech_id: 'sp_1' },
    'Executing LLM tool call',
  );
const skippedInput = () => log().warn({ 'lk.pii.user_input': PLANTED_USER }, 'skipping user input, speech scheduling is paused');

async function main() {
  // ── 0. PROBE: the leak is real without the filter ─────────────────────
  toolCall();
  await flush();
  const raw = take();
  assert.match(raw, new RegExp(PLANTED_NAME), 'sensor: the SDK prints the tool arguments at info');
  ok('probe: without the filter the SDK prints a tool argument at info (the leak is real)');

  // ── 1. With the filter ────────────────────────────────────────────────
  installPiiStdoutFilter(process.stdout);
  installPiiStdoutFilter(process.stdout); // idempotent
  toolCall();
  skippedInput();
  await flush();
  const out = take();
  for (const planted of [PLANTED_NAME, 'planted-note', PLANTED_USER, 'planted-transcript']) {
    assert.ok(!out.includes(planted), `never on stdout: ${planted}`);
  }
  assert.ok(!out.includes('lk.pii.'), 'no lk.pii key at all');
  // Presence: the lines themselves, their non-pii fields, and which keys were dropped.
  assert.match(out, /Executing LLM tool call/);
  assert.match(out, /"function":"book_appointment"/);
  assert.match(out, /"speech_id":"sp_1"/);
  assert.match(out, /"pii_dropped":\["arguments"\]/);
  assert.match(out, /skipping user input/);
  assert.match(out, /"pii_dropped":\["user_input"\]/);
  ok('filter: the tool argument + the caller transcript never reach stdout; the lines + non-pii fields + dropped key names do');

  // ── 2. Non-JSON / unrelated writes untouched ──────────────────────────
  const stack = 'Error: boom\n    at handler (agent.js:12:3)\n    at process (node:internal)\n';
  process.stdout.write(stack);
  const ours = '[agent:call_started] origin=web room=ab12\n';
  process.stdout.write(ours);
  const mention = 'docs: keys named lk.pii.* are dropped\n';
  process.stdout.write(mention);
  process.stdout.write(Buffer.from('{"msg":"buffer ok","lk.pii.name":"' + PLANTED_NAME + '"}\n'));
  const after = take();
  assert.ok(after.includes(stack) && after.includes(ours) && after.includes(mention), 'non-JSON writes byte-identical');
  assert.ok(!after.includes(PLANTED_NAME) && after.includes('buffer ok'), 'a Buffer chunk is filtered too');
  assert.equal(stripPiiFromLine('{"a":1}\n'), '{"a":1}\n', 'JSON without pii: the same string');
  assert.equal(stripPiiFromLine('{not json lk.pii.x}\n'), '{not json lk.pii.x}\n', 'broken JSON: untouched');
  assert.equal(stripPiiFromLine('["lk.pii.x"]\n'), '["lk.pii.x"]\n', 'a JSON array: untouched');
  assert.equal(
    stripPiiFromChunk('{"m":"a","lk.pii.x":"s1"}\n{"m":"b"}\nplain\n'),
    '{"m":"a","pii_dropped":["x"]}\n{"m":"b"}\nplain\n',
    'several lines in one chunk',
  );
  ok('non-JSON lines (stack traces, our lines, a mention), JSON without pii, arrays: untouched; Buffers filtered');

  // ── 3. reason tokens ─────────────────────────────────────────────────
  assert.equal(reasonToken('appointment_booked', END_CALL_REASONS, 'llm_end'), 'appointment_booked');
  assert.equal(reasonToken(' voicemail ', END_CALL_REASONS, 'llm_end'), 'voicemail');
  assert.equal(reasonToken(null, END_CALL_REASONS, 'llm_end'), 'llm_end');
  assert.equal(reasonToken('  ', END_CALL_REASONS, 'llm_end'), 'llm_end');
  assert.equal(reasonToken(`the caller ${PLANTED_NAME} said goodbye`, END_CALL_REASONS, 'llm_end'), 'other');
  assert.equal(reasonToken('complaint', TRANSFER_REASONS, 'caller_asked_for_person'), 'complaint');
  assert.equal(reasonToken('wants to talk about her bill', TRANSFER_REASONS, 'caller_asked_for_person'), 'other');
  ok('reason: a known token kept; empty → the default; any sentence → "other"');

  // ── 4. The wiring ────────────────────────────────────────────────────
  const agent = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  const install = agent.indexOf('installPiiStdoutFilter();');
  assert.ok(install > 0 && install < agent.indexOf('\nimport {\n  AutoSubscribe'), 'installed before the SDK imports run anything');
  assert.match(agent, /await session\.start\(\{\s*agent,\s*room: ctx\.room,[\s\S]{0,400}?record: false,/, 'session.start({ record: false })');
  assert.match(agent, /const r = reasonToken\(reason, END_CALL_REASONS, 'llm_end'\);/);
  assert.match(readFileSync(new URL('../src/transfer-flow.ts', import.meta.url), 'utf8'), /const why = reasonToken\(reason, TRANSFER_REASONS, 'caller_asked_for_person'\);/);
  ok('wiring: the filter first in agent.ts; session.start record: false; both reasons through reasonToken');

  (process.stdout as unknown as { write: typeof realWrite }).write = realWrite;
  console.log(`no-words-in-logs: all assertions passed (${groups} groups)`);
}

main().catch((e) => {
  (process.stdout as unknown as { write: typeof realWrite }).write = realWrite;
  console.error(e);
  process.exit(1);
});
