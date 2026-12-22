// The call's text never shows the `<say>` tags a voice model can copy from its
// instructions (src/transcript.ts withoutSayTags). Mock lines only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { withoutSayTags } from '../src/transcript.js';

const LINE = 'Bonjour, je suis une intelligence artificielle. Comment puis-je vous aider ?';
assert.equal(withoutSayTags(` <say>${LINE}</say`), LINE, 'as seen on 22/12: the closing tag cut');
assert.equal(withoutSayTags(`<say>${LINE}</say>`), LINE);
assert.equal(withoutSayTags('<say></say>'), '', 'tags alone: no line');
for (const same of [LINE, ' two  spaces ', 'a < b', 'You say <b>', '<saying>', 'שלום']) assert.equal(withoutSayTags(same), same, `unchanged: ${same}`);

// agent.ts starts the worker, so its source is read: the voice's lines only, never the caller's.
const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
assert.match(src, /item\.role === 'assistant' \? withoutSayTags\(said\) : said/);

console.log('ALL TRANSCRIPT-SAY-TAGS TESTS PASSED');
