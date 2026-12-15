// No caller words in stdout through an ERROR the LiveKit SDK logs.
//
// When a tool throws, the SDK logs « exception occurred while executing tool »
// with the error under a plain `error` key (dist/voice/generation.js,
// `error: toError(rawError)`), serialised by pino as type / message / stack:
// not under `lk.pii.*`, so the key filter alone let it through.
//
//   0. PRESENCE CONTROL: the SDK's REAL performToolExecutions with a planted
//      throwing tool. Without the filter the planted word IS on stdout; with
//      src/pii-stdout-filter.ts it is gone and `"error":{"name":"Error"}` stays.
//   1. Variants (lines from the real SDK logger): error as a string, an Error
//      with a cause, `err` instead of `error`, a `cause` nested away from any
//      error key, a long stack split across 3 writes.
//   2. Unchanged: an SDK line with no error (apart from today's pii drop), and
//      one of OUR console lines carrying an `error` (byte-identical).
// Mock data only.
import assert from 'node:assert/strict';
import { ReadableStream } from 'node:stream/web';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { format } from 'node:util';

import { initializeLogger, log } from '@livekit/agents';

import { consoleMirrorArgs } from '../src/console-scrub.js';
import { createLineFilter, errorName, installPiiStdoutFilter, stripPiiFromLine } from '../src/pii-stdout-filter.js';

const PLANTED = 'planted-name-6402';
const PLANTED_CAUSE = 'planted-cause-6403';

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
  const cb = r.find((x) => typeof x === 'function') as undefined | (() => void);
  if (cb) cb();
  return true;
};
const flush = () => new Promise((r) => setTimeout(r, 50));
const take = () => written.splice(0).join('');

// The SDK's dist modules that are not re-exported from its index.
const require_ = createRequire(import.meta.url);
const sdkDist = require_.resolve('@livekit/agents').replace(/index\.(c?js)$/, '');
const imp = (p: string) => import(pathToFileURL(sdkDist + p).href);

initializeLogger({ pretty: false, level: 'info' }); // the worker's level in `start`

/** The SDK's real tool-execution path, one call to a tool that throws an Error naming the caller. */
async function throwingToolCall(): Promise<void> {
  const { FunctionCall } = await imp('llm/chat_context.js');
  const { ToolContext, tool } = await imp('llm/tool_context.js');
  const { performToolExecutions } = await imp('voice/generation.js');
  const { z } = await import('zod');
  const boom = tool({
    name: 'lookup_client',
    description: 'Lookup.',
    parameters: z.object({ q: z.string() }),
    execute: async () => {
      throw new Error(`no client named ${PLANTED}`);
    },
  });
  const [task] = performToolExecutions({
    session: {},
    speechHandle: { id: 'speech_t1', _itemAdded: () => {} },
    toolCtx: new ToolContext([boom]),
    toolCallStream: new ReadableStream({
      start(c) {
        c.enqueue(FunctionCall.create({ callId: 'c1', name: 'lookup_client', args: JSON.stringify({ q: 'x' }) }));
        c.close();
      },
    }),
    controller: new AbortController(),
  });
  await task.result;
  await flush();
}

const toolErrorLine = (s: string) => s.split('\n').find((l) => l.includes('exception occurred while executing tool')) ?? '';

async function main() {
  // ── 0. PRESENCE CONTROL ───────────────────────────────────────────────
  await throwingToolCall();
  const rawLine = toolErrorLine(take());
  assert.ok(rawLine, 'sensor: the SDK logged the tool exception line');
  assert.ok(rawLine.includes(PLANTED), 'sensor: WITHOUT the filter the planted word is on stdout (message + stack)');
  assert.match(rawLine, /"stack":"Error: no client named/, 'sensor: the stack is there too');
  process.stderr.write(`  BEFORE: ${rawLine.slice(0, 400)}…\n`);

  installPiiStdoutFilter(process.stdout);
  await throwingToolCall();
  const filtered = toolErrorLine(take());
  process.stderr.write(`  AFTER:  ${filtered}\n`);
  assert.ok(filtered, 'presence: the line itself still reaches stdout');
  assert.ok(!filtered.includes(PLANTED) && !filtered.includes('6402'), 'WITH the filter the planted word is gone');
  assert.ok(!filtered.includes('"stack"') && !filtered.includes('"message"'), 'no stack, no message');
  assert.match(filtered, /"error":\{"name":"Error"\}/, 'the error name is kept');
  assert.match(filtered, /"function":"lookup_client"/, 'the tool name is kept');
  assert.match(filtered, /"speech_id":"speech_t1"/, 'the speech id is kept');
  // The exact captured line through the pure function: same result.
  assert.equal(stripPiiFromLine(rawLine).includes(PLANTED), false);
  ok('probe: the real SDK tool-exception line leaks the planted word without the filter; with it only {"name":"Error"} remains');

  // ── 1. Variants, through the real SDK logger (filter installed) ───────
  const one = async (emit: () => void) => {
    emit();
    await flush();
    return take();
  };
  // error as a string
  let out = await one(() => log().error({ error: `TypeError: cannot read ${PLANTED}` }, 'variant string'));
  assert.ok(!out.includes(PLANTED) && /"error":\{"name":"TypeError"\}/.test(out), `string error → its name: ${out}`);
  out = await one(() => log().error({ error: `${PLANTED}: said hello` }, 'variant string no name'));
  assert.ok(!out.includes(PLANTED) && /"error":\{"name":"Error"\}/.test(out), `a « Name: » that is not an error name → "Error": ${out}`);
  // an Error with a cause holding the planted word
  out = await one(() => log().error({ error: new Error('outer failure', { cause: new Error(`inner ${PLANTED_CAUSE}`) }) }, 'variant cause'));
  assert.ok(!out.includes(PLANTED_CAUSE) && !out.includes('outer failure') && /"error":\{"name":"Error"\}/.test(out), `nested cause: ${out}`);
  // `err` instead of `error` (pino's default err serializer)
  class LookupError extends Error {
    override name = 'LookupError';
  }
  out = await one(() => log().error({ err: new LookupError(`no ${PLANTED}`) }, 'variant err'));
  assert.ok(!out.includes(PLANTED) && /"err":\{"name":"LookupError"\}/.test(out), `err key: ${out}`);
  // `cause` nested away from any error key, and an error deep in an array
  out = await one(() => log().warn({ details: { attempt: 2, cause: { message: `timeout for ${PLANTED_CAUSE}` } }, steps: [{ error: `x ${PLANTED}` }] }, 'variant nested'));
  assert.ok(!out.includes(PLANTED_CAUSE) && !out.includes(PLANTED), `nested cause / array error gone: ${out}`);
  assert.ok(!out.includes('"details"') && !out.includes('"steps"') && /"sdk_dropped":\d+/.test(out), 'deny by default (commit 2): the nested objects go whole');
  ok('variants: string error, Error with a cause, err key, a nested cause, an error in an array → name only');

  // ── 1b. A long stack SPLIT across 3 writes ────────────────────────────
  {
    const emitted: string[] = [];
    const timers: Array<() => void> = [];
    const f = createLineFilter((t) => emitted.push(t), (fn) => (timers.push(fn), timers.length), () => {});
    const frames = Array.from({ length: 150 }, (_, i) => `    at fn${i} (/app/src/file${i}.ts:${i}:1)`).join('\n');
    const line =
      JSON.stringify({
        level: 50,
        time: 1,
        msg: 'exception occurred while executing tool',
        function: 'lookup_client',
        error: { type: 'Error', message: `no client named ${PLANTED}`, stack: `Error: no client named ${PLANTED}\n${frames}` },
      }) + '\n';
    assert.ok(line.length > 4000, `a multi-KB line (${line.length} bytes)`);
    const a = Math.floor(line.length / 3);
    const b = line.indexOf(PLANTED) + 5; // cut inside the planted word
    f.write(line.slice(0, Math.min(a, b)));
    f.write(line.slice(Math.min(a, b), 2 * a));
    assert.equal(emitted.join(''), '', 'held until its newline');
    f.write(line.slice(2 * a));
    const joined = emitted.join('');
    assert.ok(!joined.includes(PLANTED) && !joined.includes('planted') && !joined.includes('fn10'), 'no message, no stack');
    assert.match(joined, /"error":\{"name":"Error"\}/);
    // An unfinished error line is dropped, never passed raw.
    emitted.length = 0;
    f.write(line.slice(0, a));
    timers.at(-1)!();
    assert.equal(emitted.join(''), '', 'an unfinished line holding an error is DROPPED');
    ok(`split: a ${line.length}-byte error line cut across 3 writes is reduced; an unfinished one is dropped`);
  }

  // ── 2. Unchanged lines ────────────────────────────────────────────────
  out = await one(() => log().info({ speech_id: 'sp_9', 'lk.pii.message': PLANTED }, 'playout completed without interruption'));
  const parsed = JSON.parse(out.trim()) as Record<string, unknown>;
  assert.equal(parsed['speech_id'], 'sp_9');
  assert.deepEqual(parsed['pii_dropped'], ['message']);
  assert.ok(!out.includes(PLANTED));
  const plain = '{"level":30,"time":1,"msg":"exception occurred while executing tool","speech_id":"sp_1","error.type":"ZodError"}\n';
  assert.equal(stripPiiFromLine(plain), plain, 'an SDK line with allowed keys only, no error, no pii: the same string');
  ok('an SDK line without an error: today\'s pii drop applies; allowed keys pass as they are');

  const ours = format(...consoleMirrorArgs('agent', 'tool_error', 'lookup failed', { error: 'Error: upstream 503', tool: 'lookup_client' })) + '\n';
  process.stdout.write(ours);
  const oursOut = take();
  assert.equal(oursOut, ours, 'our console line carrying an error: byte-identical');
  assert.match(oursOut, /upstream 503/);
  ok('our own console line carrying an `error`: byte-identical');

  // errorName unit cases
  assert.equal(errorName({ type: 'Error', message: PLANTED }), 'Error');
  assert.equal(errorName({ name: 'AbortError' }), 'AbortError');
  assert.equal(errorName({ name: PLANTED }), 'Error');
  assert.equal(errorName('DOMException: aborted'), 'DOMException');
  assert.equal(errorName(42), 'Error');
  ok('errorName: an identifier ending in Error / Exception, else "Error"');

  (process.stdout as unknown as { write: typeof realWrite }).write = realWrite;
  console.log(`sdk-error-redact: all assertions passed (${groups} groups)`);
}

main().catch((e) => {
  (process.stdout as unknown as { write: typeof realWrite }).write = realWrite;
  console.error(e);
  process.exit(1);
});
