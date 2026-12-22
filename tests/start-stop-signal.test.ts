// On a release the old worker gets SIGTERM and must finish the calls in
// progress. The voice library waits for them in a `process.once('SIGTERM')`
// handler. In production the signal goes to `npm start`: npm must pass it on
// and stay until the worker has finished, or the container ends first.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { scripts: { start: string } };

test('npm start: the stop signal lets the worker finish, and npm waits for it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stop-signal-'));
  try {
    // Our start command, on a stand-in agent.ts.
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'stop-signal', type: 'module', scripts: { start: scripts.start } }));
    symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(dir, 'node_modules'));
    writeFileSync(
      join(dir, 'agent.ts'),
      `setInterval(() => {}, 1000);
process.once('SIGTERM', () => setTimeout(() => { console.log('finished'); process.exit(143); }, 3000));
console.log('ready ' + process.argv[2] as string);\n`,
    );
    // Its own process group, so that whatever npm leaves behind is stopped below.
    const npm = spawn('npm', ['start'], { cwd: dir, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    npm.stdout.on('data', (d: Buffer) => {
      const wasReady = out.includes('ready start');
      out += d.toString();
      if (!wasReady && out.includes('ready start')) npm.kill('SIGTERM'); // npm only, as the container does
    });
    // When npm exits the container ends: what the worker says later doesn't count.
    await new Promise<void>((resolve) => npm.once('exit', () => setTimeout(resolve, 200)));
    const said = out;
    try {
      process.kill(-npm.pid!, 'SIGKILL');
    } catch {
      // Nothing left.
    }
    assert.match(said, /ready start\s+finished/, `npm left before the worker finished: ${JSON.stringify(said)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
