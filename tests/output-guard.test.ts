// Technical output keeps codes and counts only, in the main process and in a
// real job process. Real loggers, subprocesses, mock data, no network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { SDK_UNKNOWN_MSG } from '../src/pii-stdout-filter.js';
import { preloadInChildProcesses } from '../src/output-guard.js';
import { stackLocations, uncaughtLine } from '../src/uncaught-guard.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const run = (mode: string) => {
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'tests/fixtures/output-probe.ts', mode], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: { PATH: process.env['PATH'], HOME: process.env['HOME'], NODE_ENV: 'production' },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
};
const linesNamed = (out: string, name: string) =>
  out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l['name'] === name);

for (const mode of ['main', 'job']) {
  test(`${mode} process: both loggers write through the filter`, () => {
    const { status, out, err } = run(mode);
    assert.equal(status, 0, err);
    assert.match(out, new RegExp(`room events done in ${mode}`));
    const room = linesNamed(out, 'lk-rtc');
    assert.equal(room.length, 2, `the two room lines are written: ${out}`);
    assert.ok(room.every((l) => l['msg'] === SDK_UNKNOWN_MSG && l['level'] === 40));
    const enhancer = linesNamed(out, 'lk-ai-coustics-enhancer');
    assert.equal(enhancer.length, 1, `the enhancer line is written: ${out}`);
    assert.equal(enhancer[0]!['msg'], SDK_UNKNOWN_MSG);
    assert.ok(!`${out}${err}`.includes('7781'));
  });
}

test('uncaught error: exit code 1, class + code + location', () => {
  const { status, err } = run('uncaught');
  assert.equal(status, 1);
  assert.match(err, /^\[uncaught\] TypeError · code ERR_MOCK at output-probe\.ts:\d+:\d+/m);
  assert.ok(!err.includes('planted') && !err.includes('second line'), err);
});

test('uncaught line: frames only, never a line of the message', () => {
  const e = new Error('mock\n    at words (note.ts:1:1) mock\nend');
  e.stack = `Error: ${e.message}\n    at run (/app/src/a.ts:3:4)\n    at node:internal/x:1:2\n    at file:///app/b.js:5:6`;
  assert.deepEqual(stackLocations(e), ['a.ts:3:4', 'b.js:5:6']);
  assert.equal(uncaughtLine('mock words'), '[uncaught] unknown error');
  assert.equal(uncaughtLine(null), '[uncaught] unknown error');
});

test('wiring: first import of agent.ts; the child preload is added once', () => {
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  assert.equal(/^import .*$/m.exec(src)?.[0], "import './src/output-guard.js';");
  const args = ['--import', 'tsx'];
  preloadInChildProcesses('file:///m.ts', args);
  preloadInChildProcesses('file:///m.ts', args);
  assert.deepEqual(args, ['--import', 'tsx', '--import', 'file:///m.ts']);
});
