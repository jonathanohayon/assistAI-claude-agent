import assert from 'node:assert/strict';

import {
  CLOSING_LANGUAGE_PLACEHOLDER,
  CLOSING_LANGUAGE_RULE,
  buildSessionInstructions,
  withClosingLanguageRule,
} from '../src/per-call-context.js';

const SEP = '──────────────────────────────────────────';
// Mock of the web's default hangup directive (French, French example).
const HANGUP = `${SEP}
**RÈGLE DE FIN D'APPEL — OBLIGATOIRE**
1. Dire ta phrase de clôture chaleureuse **UNE SEULE FOIS** (ex. "Au revoir, à très vite !")
2. **Immédiatement** après, appeler le tool \`end_call\`
${SEP}`;
const PERSONA = 'Tu es Tamara, la réceptionniste de Mock Studio.';
const STATIC = `${PERSONA}\n\n${HANGUP}\n\n**LANGUE** : réponds dans la langue du client.`;
const CTX = `${SEP}\n**CONTEXTE TEMPOREL (Asia/Jerusalem)**\n- Heure locale : 10:30\n${SEP}`;

const count = (s: string, sub: string) => s.split(sub).length - 1;

// ── 1. the line itself: the rule and one example per language ──
assert.ok(!CLOSING_LANGUAGE_RULE.includes('\n'), 'the rule is a single line');
assert.ok(CLOSING_LANGUAGE_RULE.includes('« Au revoir, bonne journée ! »'), 'fr example');
assert.ok(CLOSING_LANGUAGE_RULE.includes('« להתראות, יום טוב! »'), 'he example');
assert.ok(CLOSING_LANGUAGE_RULE.includes('« Goodbye, have a great day! »'), 'en example');
assert.ok(CLOSING_LANGUAGE_RULE.includes('langue que parle ton interlocuteur'), 'follows the caller');

// ── 2. hangup directive present → right after its closing separator, once ──
const base = buildSessionInstructions(STATIC, CTX);
const out = withClosingLanguageRule(base);
assert.equal(count(out, CLOSING_LANGUAGE_RULE), 1, 'present once');
assert.ok(out.includes(`${HANGUP}\n\n${CLOSING_LANGUAGE_RULE}\n\n**LANGUE**`), 'placed right after the hangup directive');
// byte-identity: output minus the new line == the output without the feature
assert.equal(out.replace(`\n\n${CLOSING_LANGUAGE_RULE}`, ''), base, 'everything else unchanged');
// the static prefix before the directive's end is untouched
assert.ok(out.startsWith(`${PERSONA}\n\n${HANGUP}`));

// typographic apostrophe in an admin-edited header is still located
const curly = base.replace("FIN D'APPEL", 'FIN D’APPEL');
assert.ok(withClosingLanguageRule(curly).includes(`${SEP}\n\n${CLOSING_LANGUAGE_RULE}\n\n**LANGUE**`), 'curly apostrophe');

// ── 3. no hangup directive (or header without closing separator) → at the end ──
const noHangup = buildSessionInstructions(`${PERSONA}`, CTX);
const outEnd = withClosingLanguageRule(noHangup);
assert.equal(outEnd, `${noHangup}\n\n${CLOSING_LANGUAGE_RULE}`, 'appended at the end');
assert.equal(count(outEnd, CLOSING_LANGUAGE_RULE), 1);
const unclosed = `${PERSONA}\n**RÈGLE DE FIN D'APPEL**\nDis au revoir.`;
assert.equal(withClosingLanguageRule(unclosed), `${unclosed}\n\n${CLOSING_LANGUAGE_RULE}`, 'unclosed directive → end');
// empty instructions still get the line (end)
assert.equal(withClosingLanguageRule(''), `\n\n${CLOSING_LANGUAGE_RULE}`);

// ── 4. placeholder in the template → substituted in place, no duplicate ──
const withPh = buildSessionInstructions(STATIC, `${CTX}\n${CLOSING_LANGUAGE_PLACEHOLDER}\nFin.`);
const outPh = withClosingLanguageRule(withPh);
assert.equal(count(outPh, CLOSING_LANGUAGE_RULE), 1, 'no duplicate with the placeholder');
assert.ok(!outPh.includes(CLOSING_LANGUAGE_PLACEHOLDER), 'placeholder consumed');
assert.equal(outPh, withPh.replace(CLOSING_LANGUAGE_PLACEHOLDER, CLOSING_LANGUAGE_RULE), 'in place, nothing else changed');
// the placeholder written twice still yields the rule once
const twice = `${PERSONA}\n${CLOSING_LANGUAGE_PLACEHOLDER}\n${HANGUP}\n${CLOSING_LANGUAGE_PLACEHOLDER}`;
const outTwice = withClosingLanguageRule(twice);
assert.equal(count(outTwice, CLOSING_LANGUAGE_RULE), 1);
assert.ok(!outTwice.includes(CLOSING_LANGUAGE_PLACEHOLDER));

// ── 5. idempotent shape: applying it to different calls keeps the static prefix ──
const otherCall = withClosingLanguageRule(buildSessionInstructions(STATIC, CTX.replace('10:30', '18:00')));
const prefixEnd = out.indexOf(CTX);
assert.equal(otherCall.slice(0, prefixEnd), out.slice(0, prefixEnd), 'same prefix across calls (prompt cache)');

console.log('ALL CLOSING-LANGUAGE TESTS PASSED');
