// Release gate for the provider-refusal recordings (A2a). The repo ships SHORT
// SILENT placeholders until the real recordings are generated
// (scripts/generate-refusal-audio.ts). With REFUSAL_AUDIO_FINAL=1
// (`npm run check:refusal-audio`) this FAILS while any placeholder is left:
// every file must be longer than 1.5 s and not all-zero. Without the flag
// (plain `npm test`) it only checks the files are valid and says if they are
// still placeholders.
import assert from 'node:assert/strict';

import { REFUSAL_LANGUAGES, loadRefusalAudio } from '../src/refusal-message.js';

const MIN_SECONDS = 1.5;
const FINAL = process.env['REFUSAL_AUDIO_FINAL'] === '1';

function isPlaceholder(l: (typeof REFUSAL_LANGUAGES)[number]): string | null {
  const { pcm, durationSec } = loadRefusalAudio(l);
  if (durationSec <= MIN_SECONDS) return `${durationSec.toFixed(2)} s (need > ${MIN_SECONDS} s)`;
  let silent = true;
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    if (pcm.readInt16LE(i) !== 0) {
      silent = false;
      break;
    }
  }
  return silent ? 'all-zero audio' : null;
}

const placeholders = REFUSAL_LANGUAGES.map((l) => [l, isPlaceholder(l)] as const).filter(([, why]) => why);
if (FINAL) {
  assert.deepEqual(
    placeholders.map(([l, why]) => `neutral.${l}.wav: ${why}`),
    [],
    'placeholder refusal recordings are still committed: generate the real ones first',
  );
  console.log('REFUSAL AUDIO FINAL: all recordings are real');
} else {
  if (placeholders.length) {
    console.log(`refusal audio: ${placeholders.length} placeholder(s) still committed (${placeholders.map(([l]) => l).join(', ')}); release gate: npm run check:refusal-audio`);
  }
  console.log('REFUSAL AUDIO TESTS PASSED');
}
