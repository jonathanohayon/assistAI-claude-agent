// What is written about an error: name, code, type, HTTP status and a known
// sentence. The error object is left as it was. Mock data only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { APIConnectionError, APIStatusError } from '@livekit/agents';

import { errorFacts, errorFactsMetadata, errorFactsText } from '../src/error-facts.js';
import { makeHoldingLine } from '../src/holding-line.js';
import { classifyRealtimeError, geminiErrorCode } from '../src/realtime-errors.js';
import { makeSpeakVerbatim } from '../src/speak-verbatim.js';

const WORDS = 'planted-words-5519';

test('OpenAI error object: code, type and a known sentence', () => {
  const error = { type: 'insufficient_quota', code: 'insufficient_quota', message: `You exceeded your current quota ${WORDS}`, param: WORDS };
  const before = structuredClone(error);
  assert.equal(errorFactsText(error), 'code insufficient_quota · type insufficient_quota · no credits or quota left');
  assert.deepEqual(errorFactsMetadata(error), { code: 'insufficient_quota', type: 'insufficient_quota', known: 'no credits or quota left' });
  assert.deepEqual(error, before, 'the original is untouched');
  assert.equal(classifyRealtimeError(error.code), 'fatal');
});

test('an unknown sentence is not written; its code is', () => {
  assert.equal(errorFactsText({ code: 'invalid_value', type: 'invalid_request_error', message: WORDS }), 'code invalid_value · type invalid_request_error');
  for (const e of [{ message: WORDS }, new Error(WORDS), WORDS, null, undefined, 42, { code: `two ${WORDS}` }, { code: '0500000000' }, { code: 'x0500000000' }]) {
    assert.equal(errorFactsText(e), 'unknown error');
  }
});

test('SDK errors: class, HTTP status, nested provider body, cause code', () => {
  assert.equal(errorFactsText(new APIStatusError({ message: `refused ${WORDS}`, options: { statusCode: 403 } })), 'APIStatusError · status 403');
  const nested = Object.assign(new APIConnectionError({ message: WORDS }), { body: { error: { code: 'invalid_api_key', message: WORDS } } });
  assert.match(errorFactsText(nested), /^APIConnectionError · code invalid_api_key.* · API key refused$/);
  const net = Object.assign(new TypeError(`fetch failed ${WORDS}`), { cause: { code: 'ECONNREFUSED' } });
  assert.equal(errorFactsText(net), 'TypeError · code ECONNREFUSED · connection failed');
  const gemini = { statusCode: 1008, message: `API key not valid ${WORDS}`, body: { reason: WORDS } };
  assert.equal(geminiErrorCode(gemini), 'gemini_auth', 'detection still reads the original');
  assert.ok(!errorFactsText(gemini).includes(WORDS));
  const throwing = Object.defineProperty({}, 'message', { get: () => { throw new Error('mock'); } });
  assert.deepEqual(errorFacts(throwing), { name: null, code: null, type: null, status: null, known: null });
});

const ttsError = () => new Error(`elevenlabs tts 401: {"detail":{"status":"quota_exceeded","message":"${WORDS}`);

test('speech engine failures: status and known sentence, the fallback still runs', async () => {
  const lines: string[] = [];
  let replies = 0;
  await makeSpeakVerbatim({
    getTts: () => ({ speak: async () => { throw ttsError(); } }),
    session: { say: () => { throw new Error('unused'); }, generateReply: () => { replies++; } },
    voice: 'v',
    language: 'en',
    warn: (l) => lines.push(l),
  })('mock text');
  assert.deepEqual(lines, ['[tts] status 401 · no credits or quota left — repli sur le modèle']);
  assert.equal(replies, 1);

  const warned: unknown[][] = [];
  const realWarn = console.warn;
  console.warn = (...a: unknown[]) => warned.push(a);
  try {
    makeHoldingLine({
      callKind: 'all_tts',
      provider: 'openai',
      getTts: () => ({ speak: async () => { throw ttsError(); } }) as never,
      getLanguage: () => 'en',
      voice: 'v',
      say: () => {},
      isClosed: () => false,
    })();
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    console.warn = realWarn;
  }
  assert.deepEqual(warned, [['[client_agent] holding line failed: status 401 · no credits or quota left']]);
});

test('agent.ts: the model error events carry the facts, the supplier and the code', () => {
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  assert.ok(!src.includes('rawEvent') && !src.includes('errMsg'));
  for (const supplier of ['OpenAI Realtime', 'Grok Voice', 'Gemini Live']) {
    assert.ok(src.includes(`\`${supplier} fatal (\${errCode}) — call ended: \${facts}\``), supplier);
  }
  // The admin alert is keyed on metadata.code: always the classified code.
  assert.equal(src.match(/\{ \.\.\.(?:factsMetadata|errorFactsMetadata\(ev\?\.error\)), code: errCode/g)?.length, 3);
  assert.ok(src.includes('`session.start() a échoué : ${errorFactsText(e)}`'));
});
