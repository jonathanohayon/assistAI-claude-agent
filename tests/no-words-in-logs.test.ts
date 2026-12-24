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

import { createLineFilter, installPiiStdoutFilter, stripPiiFromChunk, stripPiiFromLine } from '../src/pii-stdout-filter.js';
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
    'executing LLM tool call',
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
  assert.match(out, /executing LLM tool call/);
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
  assert.ok(!after.includes(PLANTED_NAME) && after.includes('"pii_dropped":["name"]'), 'a Buffer chunk is filtered too');
  assert.equal(stripPiiFromLine('{"level":30,"msg":"executing LLM tool call"}\n'), '{"level":30,"msg":"executing LLM tool call"}\n', 'an SDK line with allowed keys only: the same string');
  assert.equal(stripPiiFromLine('{not json lk.pii.x}\n'), '{not json lk.pii.x}\n', 'broken JSON: untouched');
  assert.equal(stripPiiFromLine('["lk.pii.x"]\n'), '["lk.pii.x"]\n', 'a JSON array: untouched');
  assert.equal(
    stripPiiFromChunk('{"m":"a","lk.pii.x":"s1"}\n{"m":"b"}\nplain\n'),
    '{"pii_dropped":["x"],"sdk_dropped":1}\n{"sdk_dropped":1}\nplain\n',
    'several lines in one chunk',
  );
  ok('non-JSON lines (stack traces, our lines, a mention), JSON without pii, arrays: untouched; Buffers filtered');

  // ── 2b. A JSON line SPLIT across writes (PM 15/12) ────────────────────
  {
    const emitted: string[] = [];
    const timers: Array<() => void> = [];
    const f = createLineFilter((t) => emitted.push(t), (fn) => (timers.push(fn), timers.length), () => {});
    // The pii field cut in the middle of the planted value, then the end with its newline.
    f.write('{"msg":"Executing LLM tool call","function":"book_appointment","lk.pii.arguments":{"name":"' + PLANTED_NAME.slice(0, 9));
    assert.equal(emitted.join(''), '', 'the partial JSON line is HELD (nothing emitted yet)');
    f.write(PLANTED_NAME.slice(9) + '","notes":"x"}}\n');
    const joined = emitted.join('');
    assert.ok(!joined.includes(PLANTED_NAME) && !joined.includes(PLANTED_NAME.slice(0, 9)), 'no part of the planted value');
    assert.match(joined, /"function":"book_appointment"/, 'presence: the completed line is emitted');
    assert.match(joined, /"pii_dropped":\["arguments"\]/);
    // Split across THREE writes, the key name itself cut.
    emitted.length = 0;
    f.write('{"msg":"m","lk.p');
    f.write('ii.user_input":"' + PLANTED_USER);
    f.write('"}\n');
    assert.ok(!emitted.join('').includes('planted-transcript'), 'a key name cut across writes');
    // A held partial that NEVER completes: flushed by its timer; dropped when it mentions lk.pii.
    emitted.length = 0;
    f.write('{"msg":"cut","lk.pii.arguments":{"name":"' + PLANTED_NAME);
    timers.at(-1)!();
    assert.equal(emitted.join(''), '', 'an unfinished line with a pii field is DROPPED, never passed');
    f.write('{"msg":"no pii, never finished"');
    timers.at(-1)!();
    assert.equal(emitted.join(''), '', 'an unfinished JSON line without pii is dropped too (deny by default: it cannot be parsed)');
    // A non-JSON partial passes AT ONCE (no hold for our own text).
    emitted.length = 0;
    f.write('progress 50%');
    assert.equal(emitted.join(''), 'progress 50%');
    ok('split writes: a pii field cut across 2 or 3 writes is dropped; an unfinished pii line is dropped; non-JSON partials pass at once');
  }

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
  assert.equal(/^import .*$/m.exec(agent)?.[0], "import './src/output-guard.js';", 'the first import of agent.ts');
  assert.match(readFileSync(new URL('../src/output-guard.ts', import.meta.url), 'utf8'), /^installPiiStdoutFilter\(\);$/m, 'it installs the filter');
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
