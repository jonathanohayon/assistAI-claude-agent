// A realtime provider refusing the key is named in one line + one agent event,
// and no key-shaped string ever reaches either (xAI incident, 04/12/2026).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { APIConnectionError, APIError, APIStatusError } from '@livekit/agents';

import {
  createProviderRefusalReporter,
  describeProviderRefusal,
  refusalLogLine,
  scrubSecrets,
} from '../src/provider-refusal.js';
import type { RealtimeProvider } from '../src/realtime-provider.js';

const FAKE_XAI_KEY = 'xai-AbCdEf0123456789GhIjKlMnOpQrStUvWxYz0123456789abcdef';
const FAKE_OA_KEY = 'sk-proj-ZyXwVu9876543210TsRqPoNmLkJiHgFeDcBa9876543210';

type Call = { source: string; event: string; message: string; level: string; metadata: Record<string, unknown> };

function harness(provider: RealtimeProvider) {
  const lines: string[] = [];
  const calls: Call[] = [];
  const report = createProviderRefusalReporter({
    provider,
    log: (l) => lines.push(l),
    remoteLog: (source, event, message, level, metadata) => {
      calls.push({ source, event, message, level, metadata });
    },
  });
  return { lines, calls, report };
}

/** The AgentSession `error` event as the SDK builds it for a realtime model error. */
const sessionError = (error: unknown, recoverable = false) => ({
  type: 'error',
  source: {},
  createdAt: Date.now(),
  error: { type: 'realtime_model_error', timestamp: Date.now(), label: '', error, recoverable },
});

function assertNoSecret(h: ReturnType<typeof harness>, ...secrets: string[]) {
  const all = JSON.stringify({ lines: h.lines, calls: h.calls });
  for (const s of secrets) {
    assert.ok(!all.includes(s), 'the key never reaches the log or the event');
    assert.ok(!all.includes(s.slice(0, 16)), 'not even a prefix of it');
  }
  assert.doesNotMatch(all, /bearer\s+[A-Za-z0-9]/i);
}

test('xAI 403 team_blocked (provider JSON) → the exact line + the event', () => {
  const h = harness('xai');
  // The provider's error JSON, as an error event on the socket carries it.
  const err = new APIError(
    'Team has either used all available credits or reached its monthly spending limit',
    {
      body: {
        code: 'permission-denied',
        message: `Team has either used all available credits or reached its monthly spending limit. key=${FAKE_XAI_KEY}`,
        team_blocked: true,
        status: 403,
      },
      retryable: false,
    },
  );
  assert.equal(h.report(sessionError(err)), true);
  assert.deepEqual(h.lines, [
    '[realtime] provider_refused provider=xai status=403 code=permission-denied reason=team_blocked',
  ]);
  assert.equal(h.calls.length, 1);
  const c = h.calls[0]!;
  assert.equal(c.source, 'agent');
  assert.equal(c.event, 'realtime_provider_refused');
  assert.equal(c.level, 'error');
  assert.deepEqual(c.metadata, { provider: 'xai', status: 403, code: 'permission-denied', reason: 'team_blocked' });
  assert.ok(c.message.length <= 320, 'the event message stays short');
  assertNoSecret(h, FAKE_XAI_KEY);
});

test('xAI 403 with the JSON only inside the message → still parsed', () => {
  const h = harness('xai');
  const raw = JSON.stringify({
    code: 'permission-denied',
    error: 'Your team has either used all available credits or reached its monthly spending limit.',
    team_blocked: true,
  });
  h.report(sessionError(new Error(`403 Forbidden: ${raw}`)));
  assert.deepEqual(h.lines, [
    '[realtime] provider_refused provider=xai status=403 code=permission-denied reason=team_blocked',
  ]);
});

test('xAI handshake refused (403, no body: the plugin drops it) → status only', () => {
  const h = harness('xai');
  const err = new APIStatusError({
    message: 'OpenAI Realtime API refused the connection: 403',
    options: { statusCode: 403 },
  });
  h.report(sessionError(err));
  assert.deepEqual(h.lines, ['[realtime] provider_refused provider=xai status=403 code=none reason=forbidden']);
  assert.deepEqual(h.calls[0]!.metadata, { provider: 'xai', status: 403, code: null, reason: 'forbidden' });
});

test('OpenAI 401 invalid_api_key → auth, the key in the message never leaks', () => {
  const h = harness('openai');
  const err = new APIError(`Incorrect API key provided: ${FAKE_OA_KEY}. You can find your API key at …`, {
    body: {
      type: 'invalid_request_error',
      code: 'invalid_api_key',
      message: `Incorrect API key provided: ${FAKE_OA_KEY}. Authorization: Bearer ${FAKE_OA_KEY}`,
      status: 401,
    },
    retryable: false,
  });
  h.report(sessionError(err));
  assert.deepEqual(h.lines, ['[realtime] provider_refused provider=openai status=401 code=invalid_api_key reason=auth']);
  assert.deepEqual(h.calls[0]!.metadata, { provider: 'openai', status: 401, code: 'invalid_api_key', reason: 'auth' });
  assertNoSecret(h, FAKE_OA_KEY);
});

test('OpenAI 429 after retries (wrapped error) → rate_limited', () => {
  const h = harness('openai');
  const last = new APIStatusError({
    message: 'OpenAI Realtime API refused the connection: 429',
    options: { statusCode: 429 },
  });
  const err = new APIConnectionError({
    message: 'OpenAI Realtime API connection failed after 3 attempts',
    options: { body: last, retryable: false } as never,
  });
  // APIConnectionError drops `body`; the SDK sets it via options — emulate both.
  (err as unknown as { body: unknown }).body = last;
  h.report(sessionError(err));
  assert.deepEqual(h.lines, ['[realtime] provider_refused provider=openai status=429 code=none reason=rate_limited']);
  assert.deepEqual(h.calls[0]!.metadata, { provider: 'openai', status: 429, code: null, reason: 'rate_limited' });
});

test('a recoverable 429 on a response is a refusal too; reported once per call', () => {
  const h = harness('openai');
  const err = new APIError('Rate limit reached', {
    body: { type: 'rate_limit_exceeded', code: 'rate_limit_exceeded', message: 'Rate limit reached' },
    retryable: true,
  });
  assert.equal(h.report(sessionError(err, true)), true);
  for (let i = 0; i < 100; i++) h.report(sessionError(err, false));
  assert.equal(h.lines.length, 1);
  assert.equal(h.calls.length, 1);
  assert.equal(h.lines[0], '[realtime] provider_refused provider=openai status=none code=rate_limit_exceeded reason=rate_limited');
});

test('no refusal → nothing logged', () => {
  const h = harness('xai');
  // a recoverable non-refusal model error (a bad param on one response)
  h.report(sessionError(new APIError('Invalid value for tool_choice', { body: { type: 'invalid_request_error', code: 'invalid_value' }, retryable: true }), true));
  // STT / TTS errors are not the realtime provider
  h.report({ type: 'error', error: { type: 'tts_error', error: new Error('boom'), recoverable: false } });
  // junk never throws
  h.report(undefined);
  h.report(null);
  h.report({ error: 'x' });
  assert.deepEqual(h.lines, []);
  assert.deepEqual(h.calls, []);
});

test('Gemini: a WS close code is not an HTTP status', () => {
  const h = harness('gemini');
  const err = Object.assign(new Error('API key not valid. Please pass a valid API key.'), {
    statusCode: 1008,
    body: { reason: 'API key not valid. Please pass a valid API key.', code: 1008 },
  });
  h.report(sessionError(err));
  assert.deepEqual(h.lines, ['[realtime] provider_refused provider=gemini status=none code=none reason=auth']);
});

test('scrubSecrets removes key-shaped strings', () => {
  for (const s of [FAKE_XAI_KEY, FAKE_OA_KEY, 'AIzaSyA1234567890abcdefghijklmnop', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123']) {
    assert.ok(!scrubSecrets(`before ${s} after`).includes(s.slice(0, 12)), s.slice(0, 6));
  }
  assert.equal(scrubSecrets('team credits exhausted'), 'team credits exhausted');
  // a key-shaped "code" is dropped, never echoed as a code
  const r = describeProviderRefusal('xai', new APIError('x', { body: { code: FAKE_XAI_KEY }, retryable: false }));
  assert.equal(r.code, null);
  assert.ok(!refusalLogLine(r).includes('xai-AbCd'));
});

test('a reporting bug never throws into the session', () => {
  const report = createProviderRefusalReporter({
    provider: 'xai',
    log: () => {
      throw new Error('stdout gone');
    },
    remoteLog: () => undefined,
  });
  assert.doesNotThrow(() => report(sessionError(new APIStatusError({ message: 'refused', options: { statusCode: 401 } }))));
});

test('agent.ts listens on the AgentSession error event with the reporter', () => {
  const src = readFileSync(join(import.meta.dirname, '..', 'agent.ts'), 'utf8');
  // A2a wraps the reporter to also trigger the refusal message; the reporter
  // still runs on every AgentSession error event.
  // B: the failover (src/provider-fallback.ts) owns one reporter per provider
  // and runs it first on every error event (tests/provider-fallback.test.ts).
  assert.match(src, /makeRefusalReporter: \(provider\) => createProviderRefusalReporter\(\{ provider, remoteLog \}\),/);
  assert.match(
    src,
    /session\.on\(voice\.AgentSessionEventTypes\.Error, \(ev\) => \{[^}]*?activeFailover\.onSessionError\(ev\);/,
  );
  const fb = readFileSync(join(import.meta.dirname, '..', 'src', 'provider-fallback.ts'), 'utf8');
  assert.match(fb, /\/\/ #67's log \(also a recoverable 429\), then A2b's credits memory\.\s*\n\s*reporter\(ev\);/);
});
