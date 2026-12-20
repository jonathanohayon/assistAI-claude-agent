import assert from 'node:assert/strict';

import { probeKeys } from '../src/heartbeat.js';
import {
  classifyProbeError,
  classifyProbeResponse,
  createProviderProbeMonitor,
  PROBE_RECOVERED_EVENT,
  PROBE_UNREACHABLE_EVENT,
  PROVIDER_REFUSED_EVENT,
  REFUSED_ALERT_DEDUP_MS,
  TRANSIENT_ALERT_AFTER,
  type ProbeOutcome,
} from '../src/provider-probe-alert.js';

// Mock data only: fake keys, fake responses, no provider is ever called.
const FAKE_KEY = 'xai-FAKEfakeFAKEfakeFAKEfake0123456789';

type Sent = { event: string; message: string; level: string; metadata: Record<string, unknown> };

function harness(start = Date.UTC(2026, 11, 4, 10, 0, 0)) {
  let t = start;
  const sent: Sent[] = [];
  const lines: string[] = [];
  const monitor = createProviderProbeMonitor({
    send: (_source, event, message, level, metadata) => {
      sent.push({ event, message, level, metadata });
    },
    now: () => t,
    log: (l) => lines.push(l),
  });
  return { monitor, sent, lines, advance: (ms: number) => (t += ms) };
}

const refused403: ProbeOutcome = { kind: 'refused', status: 403, code: 'team_blocked', reason: 'team_blocked' };
const timeout: ProbeOutcome = { kind: 'transient', status: null, reason: 'timeout' };
const ok: ProbeOutcome = { kind: 'ok' };

// --- classification of probe responses ---
assert.deepEqual(classifyProbeResponse('openai', 200, '{"data":[]}'), { kind: 'ok' });
assert.equal(classifyProbeResponse('openai', 401, '{"error":{"code":"invalid_api_key"}}').kind, 'refused');
assert.equal(classifyProbeResponse('openai', 401, '').kind, 'refused');
assert.deepEqual(classifyProbeResponse('xai', 402, ''), { kind: 'refused', status: 402, code: null, reason: 'credits' });
{
  const o = classifyProbeResponse(
    'xai',
    403,
    JSON.stringify({ code: 'team_blocked', error: 'Your team has used all available credits.' }),
  );
  assert.deepEqual(o, { kind: 'refused', status: 403, code: 'team_blocked', reason: 'team_blocked' });
}
// OpenAI out of credits = 429 insufficient_quota: a refusal, not a rate limit.
{
  const o = classifyProbeResponse('openai', 429, JSON.stringify({ error: { code: 'insufficient_quota', message: 'quota' } }));
  assert.equal(o.kind, 'refused');
  assert.equal(o.kind === 'refused' && o.reason, 'credits');
}
// Gemini: a bad key is a 400; its RESOURCE_EXHAUSTED 429 is a rate limit.
assert.equal(classifyProbeResponse('gemini', 400, '{"error":{"status":"INVALID_ARGUMENT"}}').kind, 'refused');
assert.equal(
  classifyProbeResponse('gemini', 429, '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"quota"}}').kind,
  'transient',
);
// A 200 is ok whatever the body (/v1/models carries no blocking flag).
assert.equal(classifyProbeResponse('xai', 200, '{"data":[]}').kind, 'ok');
// 401 / 403 = refused whatever the body.
assert.equal(classifyProbeResponse('xai', 403, 'Forbidden').kind, 'refused');
assert.equal(classifyProbeResponse('xai', 403, '{"error":"no permission"}').kind, 'refused');
assert.equal(classifyProbeResponse('xai', 401, '<html>nope</html>').kind, 'refused');
// Transients.
assert.deepEqual(classifyProbeResponse('openai', 503, 'down'), { kind: 'transient', status: 503, reason: 'server' });
assert.deepEqual(classifyProbeResponse('openai', 429, '{"error":{"code":"rate_limit_exceeded"}}'), {
  kind: 'transient',
  status: 429,
  reason: 'rate_limited',
});
assert.equal(classifyProbeResponse('openai', 404, '').kind, 'transient');
assert.deepEqual(classifyProbeError(Object.assign(new Error('t'), { name: 'TimeoutError' })), timeout);
assert.deepEqual(classifyProbeError(new Error('ECONNRESET')), { kind: 'transient', status: null, reason: 'network' });
// A key-shaped "code" in the body is dropped, never carried.
{
  const o = classifyProbeResponse('xai', 403, JSON.stringify({ code: FAKE_KEY, error: `bad key ${FAKE_KEY}` }));
  assert.equal(o.kind, 'refused');
  assert.equal(o.kind === 'refused' && o.code, null);
}

// --- a 403 -> one critical alert, the same shape as a call-time refusal ---
{
  const h = harness();
  h.monitor.observe({ xai: refused403 });
  assert.equal(h.sent.length, 1);
  const a = h.sent[0]!;
  assert.equal(a.event, PROVIDER_REFUSED_EVENT);
  assert.equal(PROVIDER_REFUSED_EVENT, 'realtime_provider_refused');
  assert.equal(a.level, 'error');
  assert.deepEqual(
    { provider: a.metadata['provider'], status: a.metadata['status'], code: a.metadata['code'], reason: a.metadata['reason'] },
    { provider: 'xai', status: 403, code: 'team_blocked', reason: 'team_blocked' },
  );
  assert.ok(a.message.includes("Check the provider's credits and key."));
  assert.ok(h.lines.some((l) => l.startsWith('[heartbeat] provider_probe_failed provider=xai status=403')));

  // the same 403 within the hour -> no second alert (but still logged)
  h.advance(5 * 60_000);
  h.monitor.observe({ xai: refused403 });
  h.advance(REFUSED_ALERT_DEDUP_MS - 5 * 60_000 - 1);
  h.monitor.observe({ xai: refused403 });
  assert.equal(h.sent.length, 1);
  assert.equal(h.lines.filter((l) => l.includes('provider_probe_failed provider=xai')).length, 3);

  // after an hour -> one more
  h.advance(1);
  h.monitor.observe({ xai: refused403 });
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1]!.event, PROVIDER_REFUSED_EVENT);

  // dedup is per provider: OpenAI refusing now still alerts
  h.monitor.observe({ openai: { kind: 'refused', status: 401, code: 'invalid_api_key', reason: 'auth' } });
  assert.equal(h.sent.length, 3);
  assert.equal(h.sent[2]!.metadata['provider'], 'openai');

  // recovery -> the info line, once
  h.monitor.observe({ xai: ok });
  assert.equal(h.sent.length, 4);
  assert.equal(h.sent[3]!.event, PROBE_RECOVERED_EVENT);
  assert.equal(h.sent[3]!.level, 'info');
  assert.ok(h.lines.some((l) => l.includes('provider xai OK again')));
  h.monitor.observe({ xai: ok });
  assert.equal(h.sent.length, 4);

  // a new refusal after recovery alerts at once (a new incident)
  h.monitor.observe({ xai: refused403 });
  assert.equal(h.sent.length, 5);
}

// --- transients: 2 -> nothing; 3 -> one warning; more -> no repeat ---
{
  const h = harness();
  for (let i = 0; i < TRANSIENT_ALERT_AFTER - 1; i++) h.monitor.observe({ openai: timeout });
  assert.equal(TRANSIENT_ALERT_AFTER, 3);
  assert.equal(h.sent.length, 0);
  assert.equal(h.lines.filter((l) => l.includes('provider_probe_failed provider=openai status=none')).length, 2);
  h.monitor.observe({ openai: { kind: 'transient', status: 503, reason: 'server' } });
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]!.event, PROBE_UNREACHABLE_EVENT);
  assert.equal(h.sent[0]!.level, 'warn');
  assert.notEqual(h.sent[0]!.event, PROVIDER_REFUSED_EVENT);
  h.monitor.observe({ openai: timeout });
  h.monitor.observe({ openai: timeout });
  assert.equal(h.sent.length, 1);
  // recovery after the warning -> the info line
  h.monitor.observe({ openai: ok });
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1]!.event, PROBE_RECOVERED_EVENT);
}
// an ok between transients resets the streak; recovery without an alert says nothing
{
  const h = harness();
  h.monitor.observe({ gemini: timeout });
  h.monitor.observe({ gemini: timeout });
  h.monitor.observe({ gemini: ok });
  h.monitor.observe({ gemini: timeout });
  h.monitor.observe({ gemini: timeout });
  assert.equal(h.sent.length, 0);
  // a missing key: nothing at all
  h.monitor.observe({ xai: { kind: 'missing' } });
  assert.equal(h.sent.length, 0);
}

// --- a throwing / rejecting sender or logger never crashes ---
{
  const throwing = createProviderProbeMonitor({
    send: () => {
      throw new Error('boom');
    },
    log: () => {
      throw new Error('log boom');
    },
  });
  assert.doesNotThrow(() => throwing.observe({ xai: refused403, openai: timeout }));
  const rejecting = createProviderProbeMonitor({ send: () => Promise.reject(new Error('net')), log: () => undefined });
  assert.doesNotThrow(() => rejecting.observe({ xai: refused403 }));
  // a malformed outcome map is swallowed too
  assert.doesNotThrow(() => throwing.observe(null as unknown as Record<string, ProbeOutcome>));
}

async function main() {
  // --- end to end through probeKeys with a fake fetch: no key or secret in any payload ---
  process.env['OPENAI_API_KEY'] = 'sk-FAKEfakeFAKEfakeFAKEfake0123456789';
  process.env['GOOGLE_API_KEY'] = 'AIzaFAKEfakeFAKEfakeFAKEfake01234567';
  process.env['XAI_API_KEY'] = FAKE_KEY;
  const fake = (async (url: string) => {
    const u = String(url);
    if (u.includes('x.ai'))
      // the provider echoes a key preview and its message: neither may travel on
      return new Response(
        JSON.stringify({ code: 'team_blocked', error: `team blocked for key ${FAKE_KEY}`, key_preview: 'xai-FAKE...6789' }),
        { status: 403 },
      );
    if (u.includes('openai'))
      return new Response(JSON.stringify({ error: { code: 'insufficient_quota', message: `key sk-FAKEfakeFAKEfake` } }), {
        status: 429,
      });
    return new Response('{"error":{"status":"INVALID_ARGUMENT","message":"API key not valid"}}', { status: 400 });
  }) as unknown as typeof fetch;
  const outcomes = await probeKeys(fake);
  assert.equal(outcomes.xai.kind, 'refused');
  assert.equal(outcomes.openai.kind, 'refused');
  assert.equal(outcomes.gemini.kind, 'refused');

  const h = harness();
  h.monitor.observe(outcomes);
  assert.equal(h.sent.length, 3);
  const secrets = [
    process.env['OPENAI_API_KEY']!,
    process.env['GOOGLE_API_KEY']!,
    FAKE_KEY,
    'FAKEfake',
    'xai-FAKE',
    'key_preview',
    'team blocked for key',
    'API key not valid',
  ];
  for (const s of h.sent) {
    const allowed = new Set(['provider', 'status', 'code', 'reason', 'via']);
    for (const k of Object.keys(s.metadata)) assert.ok(allowed.has(k), `unexpected metadata ${k}`);
    const blob = [s.event, s.message, s.level, ...Object.values(s.metadata).map((v) => String(v))].join('\n');
    for (const secret of secrets) assert.ok(!blob.includes(secret), `leaked ${secret} in ${s.event}`);
  }
  for (const l of h.lines) for (const secret of secrets) assert.ok(!l.includes(secret), `leaked ${secret} in log`);

  // a throwing fetch -> transient, never a throw
  const down = (async () => {
    throw new Error('network');
  }) as unknown as typeof fetch;
  const d = await probeKeys(down);
  assert.equal(d.openai.kind, 'transient');

  console.log('ALL PROVIDER PROBE ALERT TESTS PASSED');
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
