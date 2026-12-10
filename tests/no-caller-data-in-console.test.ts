// PROBE (first commit): shows that TODAY a planted caller number and a planted
// caller name DO reach the console through the remoteLog mirror (call_started,
// call_ended, call_metrics, the chatctx_snapshot mirror) and the call-end
// recovery dump. The fix commit flips every assertion below.
//
// Mock web only: fetch is replaced, no real host, no real key, no real number.
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env['APP_URL'] = 'http://web.invalid';
process.env['INTERNAL_SECRET'] = 'test-secret';

const { remoteLog } = await import('../src/remote-log.js');
const { postCallEnd } = await import('../src/post-call.js');

const PLANTED_NUMBER = '+15550107731';
const PLANTED_NAME = 'Planted Clientname';
const ROOM = `call-_${PLANTED_NUMBER}_mockRoomX`;

const METHODS = ['log', 'warn', 'error', 'info', 'debug'] as const;

async function capture(fn: () => Promise<void> | void): Promise<string> {
  const lines: string[] = [];
  const saved = METHODS.map((m) => console[m]);
  for (const m of METHODS) {
    console[m] = (...args: unknown[]) => {
      lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };
  }
  try {
    await fn();
  } finally {
    METHODS.forEach((m, i) => {
      console[m] = saved[i]!;
    });
  }
  return lines.join('\n');
}

const leaksNumber = (out: string) => out.includes('0107731');

globalThis.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch;

test('probe: call_started mirror prints the room name with the caller number', async () => {
  const out = await capture(() =>
    remoteLog('agent', 'call_started', 'Session démarrée — SIP +15550000002', 'info', {
      origin: { kind: 'sip', calledNumber: '+15550000002', channel: 'pstn' },
      roomName: ROOM,
    }),
  );
  assert.ok(leaksNumber(out));
});

test('probe: call_ended + call_metrics mirrors print fromNumber', async () => {
  const out = await capture(async () => {
    await remoteLog('agent', 'call_ended', `Appel terminé · 2 entries · from=${PLANTED_NUMBER} to=+15550000002`, 'info', {
      transcriptEntries: 2,
      fromNumber: PLANTED_NUMBER,
      toNumber: '+15550000002',
    });
    await remoteLog('latency', 'call_metrics', 'summary', 'info', { fromNumber: PLANTED_NUMBER, toNumber: '+15550000002' });
  });
  assert.ok(leaksNumber(out));
});

test('probe: a name in metadata reaches the console', async () => {
  const out = await capture(() => remoteLog('agent', 'x', 'm', 'info', { clientName: PLANTED_NAME }));
  assert.ok(out.includes(PLANTED_NAME));
});

test('probe: chatctx_snapshot mirror prints the per-call context', async () => {
  const out = await capture(() =>
    remoteLog('agent', 'chatctx_snapshot', 'ChatCtx', 'info', {
      systemPrompt: 'mock system',
      perCallContext: `caller ${PLANTED_NUMBER} ${PLANTED_NAME}`,
      fromNumber: PLANTED_NUMBER,
    }),
  );
  assert.ok(leaksNumber(out));
  assert.ok(out.includes(PLANTED_NAME));
});

test('probe: the call-end recovery dump prints fromNumber in full', async () => {
  globalThis.fetch = (async () => new Response('{}', { status: 500 })) as typeof fetch;
  const out = await capture(() =>
    postCallEnd([{ role: 'user', text: 'mock' }], PLANTED_NUMBER, '+15550000002', undefined, 'pstn', 30),
  );
  assert.ok(out.includes('[post-call]'));
  assert.ok(leaksNumber(out));
});
