/**
 * The call's languages reach GOOGLE's side of the wire (src/gemini-live.ts).
 * Not our option, nor the plugin's config: the first frame the real plugin
 * and the real @google/genai client send, read by a WebSocket server on
 * 127.0.0.1. No outside network, no key, mock data only.
 * It proves what is SENT; that Google accepts it is not provable here.
 * Run with: npx tsx tests/gemini-call-languages.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';

import { initializeLogger } from '@livekit/agents';
import * as google from '@livekit/agents-plugin-google';

import { callLanguagesField } from '../src/config-fetcher.js';
import { geminiModelOptions } from '../src/gemini-live.js';
import { geminiLiveOptions } from '../src/realtime-provider.js';
import { mapGemini, resolveVoiceProfile } from '../src/voice-profile.js';

initializeLogger({ pretty: false, level: 'fatal' });

type Sock = { on(e: 'message', f: (d: Buffer) => void): void; terminate(): void };
type Server = { on(e: 'connection', f: (s: Sock) => void): void; once(e: 'listening', f: () => void): void; address(): AddressInfo };
// `ws` is @google/genai's own client library (the copy it uses).
const { WebSocketServer } = createRequire(createRequire(import.meta.url).resolve('@google/genai'))('ws') as {
  WebSocketServer: new (o: { host: string; port: number }) => Server;
};

const ENV = { GOOGLE_API_KEY: 'test-key' };
const mapped = mapGemini(resolveVoiceProfile({} as never), { model: 'gpt-realtime-2.1', speed: 1, primaryLanguage: 'fr', webhookMode: false });

/** The `setup` message a session really sends first. */
async function sentSetup(callLanguages: string[] | undefined): Promise<Record<string, unknown>> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => server.once('listening', r));
  const first = new Promise<string>((resolve) => {
    server.on('connection', (s) => s.on('message', (d) => resolve(d.toString())));
  });
  const options = geminiModelOptions(geminiLiveOptions({ voice: 'coral', primaryLanguage: 'fr' } as never, ENV), mapped, 'Kore', callLanguages);
  const model = new google.realtime.RealtimeModel({ ...options, httpOptions: { baseUrl: `http://127.0.0.1:${server.address().port}` } } as never);
  const session = model.session();
  session.on('error', () => {});
  const frame = await Promise.race([first, new Promise<never>((_, no) => setTimeout(() => no(new Error('no frame received')), 8_000))]);
  void session.close();
  return (JSON.parse(frame) as { setup: Record<string, unknown> }).setup;
}

const all = await sentSetup(['fr', 'en', 'he']);
assert.deepEqual(all.inputAudioTranscription, { languageCodes: ['fr', 'en', 'he'] }, 'every language of the call, in the frame');
assert.equal(all.model, 'models/gemini-4-live', 'the model our calls use');
console.log('  ok - the frame sent to Google carries every language of the call');

const none = await sentSetup(undefined);
assert.deepEqual(none.inputAudioTranscription, {}, 'unknown languages: the empty setting, as before');
const { inputAudioTranscription: _a, ...restAll } = all;
const { inputAudioTranscription: _b, ...restNone } = none;
assert.deepEqual(restAll, restNone, 'nothing else in the frame changes');
console.log('  ok - unknown languages: the same frame as before');

// What the web may send.
assert.deepEqual(callLanguagesField(['fr', 'he', 'fr']), { callLanguages: ['fr', 'he'] });
for (const bad of [undefined, null, 'fr', [], ['fr', 'xx'], ['fr', 3], { 0: 'fr' }]) assert.deepEqual(callLanguagesField(bad), {}, JSON.stringify(bad));
console.log('  ok - a missing, empty or doubtful list counts as unknown');

const agent = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
assert.match(agent, /geminiModelOptions\(geminiLiveOptions\(cfg, process\.env\), geminiMapped, voiceName, cfg\.callLanguages\)/);
console.log('gemini-call-languages: all assertions passed');
process.exit(0);
