import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// Build-time proof: tamara-voice is installed from the v0.7.1 release asset.
// The agent reads the voice catalogue and engine maps from it (through
// src/realtime-provider.ts and src/voice-profile.ts); this test only checks
// the installed package, not its runtime code.

const require = createRequire(import.meta.url);

// The package resolves from the worker root.
const pkgPath = require.resolve('tamara-voice/package.json');
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
  name: string;
  version: string;
  exports: Record<string, { import?: string } | string>;
};
assert.equal(pkg.name, 'tamara-voice');
assert.equal(pkg.version, '0.7.1');

// Its dist entry file ships in the tarball (no build step on install).
const rootExport = pkg.exports['.'];
assert.ok(typeof rootExport === 'object' && rootExport.import, 'root export has an import entry');
const entry = join(dirname(pkgPath), rootExport.import!);
assert.ok(existsSync(entry), `dist entry exists: ${entry}`);

// The worker's own zod stays on 3.x; tamara-voice's zod 4 is nested under it.
const workerZod = JSON.parse(readFileSync(require.resolve('zod/package.json'), 'utf8')) as { version: string };
assert.match(workerZod.version, /^3\./, `worker zod is 3.x, got ${workerZod.version}`);

const nestedRequire = createRequire(pkgPath);
const nestedZod = JSON.parse(readFileSync(nestedRequire.resolve('zod/package.json'), 'utf8')) as { version: string };
assert.match(nestedZod.version, /^4\./, `tamara-voice zod is 4.x, got ${nestedZod.version}`);

// The lock pins the release asset bytes over https: no git, no ssh.
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')) as {
  packages: Record<string, { resolved?: string; integrity?: string }>;
};
const locked = lock.packages['node_modules/tamara-voice'];
assert.equal(
  locked.resolved,
  'https://github.com/jonathanohayon/tamara-voice/releases/download/v0.7.1/tamara-voice-0.7.1.tgz',
);
// Grok's wider speeds: the v0.7.1 asset's sha512 (75222 bytes), byte-identical to a fresh pack of tag v0.7.1.
assert.equal(
  locked.integrity,
  'sha512-YaXiEfBQQnFmPcEYO4XQRpkB4O8VJ6YnSWPpTgdEVfnS41Vf0AX3gT8Gbst77X/NfdlhxeeHbSKc3ZQqZ8ongQ==',
);

// Never a git+ssh source anywhere in the lock (a build without an SSH key fails).
assert.equal(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8').includes('git+ssh'), false);

console.log('ALL TAMARA-VOICE DEPENDENCY TESTS PASSED');
