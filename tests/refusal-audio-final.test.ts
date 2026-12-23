// Release gate for the provider-refusal recordings (A2a neutral + A2b owner).
// The repo ships SHORT SILENT placeholders until the real recordings are
// generated (scripts/generate-refusal-audio.ts). With REFUSAL_AUDIO_FINAL=1
// (`npm run check:refusal-audio`) this FAILS while ANY of the 21 files
// (3 neutral + 18 owner) is a placeholder: every file must be longer than
// 1.5 s and not all-zero. Without the flag (plain `npm test`) it only checks
// the files are valid and says which are still placeholders.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { REFUSAL_AUDIO_DIR, REFUSAL_LANGUAGES, allRefusalAudioFiles, loadRefusalAudioFile, midcallAudioFile } from '../src/refusal-message.js';

const MIN_SECONDS = 1.5;
const FINAL = process.env['REFUSAL_AUDIO_FINAL'] === '1';

/** Why `file` is still a placeholder, or null when it is a real recording. Throws when invalid. */
function placeholderReason(pcm: Buffer, durationSec: number): string | null {
  if (durationSec <= MIN_SECONDS) return `${durationSec.toFixed(2)} s (need > ${MIN_SECONDS} s)`;
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    if (pcm.readInt16LE(i) !== 0) return null;
  }
  return 'all-zero audio';
}

const files = allRefusalAudioFiles();
assert.equal(files.length, 21);
// The mid-call recordings are optional until they are made (the neutral one
// plays meanwhile); once committed, they pass the same checks.
for (const f of REFUSAL_LANGUAGES.map(midcallAudioFile)) {
  if (existsSync(join(REFUSAL_AUDIO_DIR, f))) files.push(f);
  else console.log(`refusal audio: ${f} not recorded yet, the neutral recording plays instead`);
}
const placeholders = files
  .map((f) => {
    const { pcm, durationSec } = loadRefusalAudioFile(f);
    return [f, placeholderReason(pcm, durationSec)] as const;
  })
  .filter(([, why]) => why);
if (FINAL) {
  assert.deepEqual(
    placeholders.map(([f, why]) => `${f}: ${why}`),
    [],
    'placeholder refusal recordings are still committed: generate the real ones first',
  );
  console.log(`REFUSAL AUDIO FINAL: all ${files.length} recordings are real`);
} else {
  if (placeholders.length) {
    console.log(`refusal audio: ${placeholders.length} placeholder(s) of ${files.length} still committed (${placeholders.map(([f]) => f).join(', ')}); release gate: npm run check:refusal-audio`);
  }
  console.log('REFUSAL AUDIO TESTS PASSED');
}
