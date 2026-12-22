/**
 * The date and time a call is told, one minute before and right at each 2027
 * clock change, in three zones that change on different dates.
 * Run with: npx tsx tests/call-clock-changes.test.ts
 */
import assert from 'node:assert/strict';
import { buildPerCallContext } from '../src/per-call-context.js';

const TEMPLATE = '{iso_date} {time}';
const CASES: [zone: string, instant: string, told: string][] = [
  // Spring: 14 March (US), Friday 26 March (Israel), 28 March (France).
  ['America/New_York', '2027-03-14T06:59:00Z', '2027-03-14 01:59'],
  ['America/New_York', '2027-03-14T07:00:00Z', '2027-03-14 03:00'],
  ['Asia/Jerusalem', '2027-03-25T23:59:00Z', '2027-03-26 01:59'],
  ['Asia/Jerusalem', '2027-03-26T00:00:00Z', '2027-03-26 03:00'],
  ['Europe/Paris', '2027-03-28T00:59:00Z', '2027-03-28 01:59'],
  ['Europe/Paris', '2027-03-28T01:00:00Z', '2027-03-28 03:00'],
  // Autumn: 31 October (Israel, then France two hours later), 7 November (US).
  ['Asia/Jerusalem', '2027-10-30T22:59:00Z', '2027-10-31 01:59'],
  ['Asia/Jerusalem', '2027-10-30T23:00:00Z', '2027-10-31 01:00'],
  ['Europe/Paris', '2027-10-31T00:59:00Z', '2027-10-31 02:59'],
  ['Europe/Paris', '2027-10-31T01:00:00Z', '2027-10-31 02:00'],
  ['America/New_York', '2027-11-07T05:59:00Z', '2027-11-07 01:59'],
  ['America/New_York', '2027-11-07T06:00:00Z', '2027-11-07 01:00'],
  // Between the US and the French change, the gap is 5 hours instead of 6.
  ['America/New_York', '2027-03-20T12:00:00Z', '2027-03-20 08:00'],
  ['Europe/Paris', '2027-03-20T12:00:00Z', '2027-03-20 13:00'],
  // The same instant is another day in New York.
  ['Asia/Jerusalem', '2027-01-15T02:00:00Z', '2027-01-15 04:00'],
  ['America/New_York', '2027-01-15T02:00:00Z', '2027-01-14 21:00'],
];
for (const [zone, instant, told] of CASES) {
  const { perCallContext } = buildPerCallContext('', TEMPLATE, 'fr', new Date(instant), zone);
  assert.ok(perCallContext.startsWith(told), `${zone} ${instant}: ${perCallContext.slice(0, 40)}`);
}
console.log(`ok ${CASES.length} instants around the 2027 clock changes`);
