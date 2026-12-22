// On a release the old worker gets SIGTERM and must finish the calls in
// progress. The voice library waits for them in a `process.once('SIGTERM')`
// handler; started through the `tsx` launcher, the process exits at once
// instead. So the start command runs node itself.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { scripts: { start: string } };

test('the start command lets a once("SIGTERM") handler finish its work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stop-signal-'));
  try {
    const file = join(dir, 'worker.mts');
    writeFileSync(
      file,
      `setInterval(() => {}, 1000);
process.once('SIGTERM', () => setTimeout(() => { console.log('finished'); process.exit(143); }, 1500));
console.log('ready' as string);\n`,
    );
    assert.match(scripts.start, / agent\.ts start$/);
    const [cmd, ...args] = scripts.start.replace(' agent.ts ', ` ${file} `).split(' ');
    const child = spawn(cmd!, args, { cwd: new URL('..', import.meta.url), env: { ...process.env, PATH: `node_modules/.bin:${process.env['PATH']}` } });
    let out = '';
    child.stdout.on('data', (d: Buffer) => {
      const before = out;
      out += d.toString();
      if (!before.includes('ready') && out.includes('ready')) child.kill('SIGTERM');
    });
    await new Promise<void>((resolve) => child.once('close', () => resolve()));
    assert.match(out, /ready\s+finished/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
