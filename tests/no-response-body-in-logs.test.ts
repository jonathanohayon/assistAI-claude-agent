// The worker never logs a web response BODY: /api/calls/end answers with the
// tenant's id and e-mail in clear, and the campaign / orders routes may echo
// the tenant or the order. Each log line carries the status + ids only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const ROOT = join(import.meta.dirname, '..');
const src = (p: string) => readFileSync(join(ROOT, p), 'utf8');

test('post-call and orders log lines never interpolate a response body', () => {
  for (const file of ['src/post-call.ts', 'tools/orders.ts']) {
    const s = src(file);
    assert.doesNotMatch(s, /await res\.text\(\)/, `${file}: no response body read for a log line`);
    assert.doesNotMatch(s, /\$\{(body|txt)\.slice\(/, `${file}: no body slice in a log template`);
  }
});

test('the recap / campaign / orders log lines keep status + ids only', () => {
  const pc = src('src/post-call.ts');
  assert.match(pc, /\[recap\] \/api\/calls\/end → \$\{res\.status\} call=\$\{payload\.callId \?\? 'none'\}/);
  assert.match(pc, /\[campaign\] \/api\/agent\/campaign-result → \$\{res\.status\} campaign=\$\{campaignId\} contact=\$\{contactId\}/);
  // orders: the shared outcome line (tool, kind, status), never a body; the
  // behaviour is tested in tests/tool-outcome.test.ts.
  assert.match(src('tools/orders.ts'), /console\.log\(notKnownLogLine\('record_order', why, status\)\)/);
});
