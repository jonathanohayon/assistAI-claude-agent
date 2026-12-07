// Typed user turns are OFF for every origin (src/text-input.ts, agent.ts
// session.start). The LiveKit agents SDK defaults `inputOptions.textEnabled`
// to true, which registers a `lk.chat` text stream handler: any participant
// able to publish data could then type user turns to the LLM.
// Mock data only; no network; the SDK's RoomIO runs against a fake room.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { initializeLogger, voice } from '@livekit/agents';

import { roomInputOptions, TEXT_INPUT_ENABLED } from '../src/text-input.js';
import type { SessionOrigin } from '../src/types.js';

const say = console.log;
const USER = '11111111-2222-4333-8444-555555555555';

// Every SessionOrigin kind. The Record type makes tsc fail if a kind is added
// to SessionOrigin and not listed here.
const ORIGINS: Record<SessionOrigin['kind'], SessionOrigin> = {
  sip: { kind: 'sip', calledNumber: '+15550000000', channel: 'pstn' },
  web: { kind: 'web', userId: USER },
  campaign: { kind: 'campaign', campaignId: 'camp-mock', contactId: 'contact-mock', userId: USER },
  outbound_test: { kind: 'outbound_test', agentId: 'agent-mock', userId: USER },
  voice_test: { kind: 'voice_test', userId: USER },
  unknown: { kind: 'unknown' },
};

// ── 1. The builder: textEnabled false, noiseCancellation passed through as is.
{
  assert.equal(TEXT_INPUT_ENABLED, false);
  const nc = { mock: 'noise-cancellation' };
  const opts = roomInputOptions(nc);
  assert.deepEqual(Object.keys(opts).sort(), ['noiseCancellation', 'textEnabled']);
  assert.equal(opts.textEnabled, false);
  assert.equal(opts.noiseCancellation, nc, 'same object, not a copy');
  say('ok builder: { textEnabled: false, noiseCancellation } (same reference)');
}

// ── 2. agent.ts: the one session.start uses the builder, independent of the origin.
const agentSrc = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
const startCalls = agentSrc.match(/session\.start\(\{/g) ?? [];
assert.equal(startCalls.length, 1, 'exactly one session.start({ in agent.ts');
const startBlock = (() => {
  const i = agentSrc.indexOf('await session.start({');
  const j = agentSrc.indexOf('\n        });', i);
  assert.ok(i > 0 && j > i, 'session.start block found');
  return agentSrc.slice(i, j);
})();
const code = (s: string): string =>
  s.split('\n').map((l) => l.replace(/\/\/.*$/, '').trim()).filter(Boolean).join('\n');
{
  const c = code(startBlock);
  assert.match(c, /^inputOptions: roomInputOptions\($/m, 'inputOptions comes from roomInputOptions(...)');
  assert.doesNotMatch(c, /textEnabled/, 'no inline textEnabled override');
  assert.doesNotMatch(c, /outputOptions/, 'no outputOptions: the SDK output defaults stay');
  assert.doesNotMatch(c, /\borigin\b/, 'the input options do not depend on the origin');
  assert.doesNotMatch(code(agentSrc), /\btextEnabled\b|\boutputOptions\b/, 'nowhere else in agent.ts');
  say('ok agent.ts: single session.start, inputOptions = roomInputOptions(...), no outputOptions');
}

// ── 3. noiseCancellation: the audioEnhancement argument is byte-identical to main.
{
  const MAIN_NOISE_CANCELLATION = [
    'audioEnhancement({',
    "model: 'quailVfL',",
    'modelParameters: {',
    'enhancementLevel: cfg.noiseReductionLevel / 10,',
    '},',
    'vadSettings: {',
    'speechHoldDuration: 0.03,',
    'sensitivity: 6.0,',
    'minimumSpeechDuration: 0.0,',
    '},',
    '}),',
  ].join('\n');
  assert.ok(code(startBlock).includes(MAIN_NOISE_CANCELLATION), 'noise cancellation unchanged');
  say('ok noiseCancellation: audioEnhancement(quailVfL, ...) unchanged');
}

// ── 4. For every origin kind, the options session.start receives have textEnabled false.
for (const [kind, origin] of Object.entries(ORIGINS)) {
  assert.equal(origin.kind, kind);
  const opts = roomInputOptions({ mock: kind });
  assert.equal(opts.textEnabled, false, `${kind}: textEnabled false`);
  assert.deepEqual(opts.noiseCancellation, { mock: kind });
}
say(`ok every origin (${Object.keys(ORIGINS).join(', ')}): textEnabled === false`);

// ── 5. Behaviour in the SDK's RoomIO: no lk.chat handler with our options;
//       the SDK default (control) does register one. Output defaults unchanged.
initializeLogger({ pretty: false, level: 'fatal' });
type Registered = { topic: string }[];
function fakeRoom(registered: Registered): unknown {
  return {
    remoteParticipants: new Map(),
    isConnected: false,
    on() {},
    off() {},
    registerTextStreamHandler(topic: string) {
      registered.push({ topic });
    },
    unregisterTextStreamHandler() {},
  };
}
function fakeSession(): unknown {
  // External audio input/output + transcription output: RoomIO creates no
  // real tracks; only the text-input branch and the listeners run.
  return {
    input: { audio: {} },
    output: { audio: {}, transcription: {} },
    on() {},
    off() {},
  };
}
function startRoomIO(inputOptions: Record<string, unknown> | undefined): {
  registered: Registered;
  roomIO: InstanceType<typeof voice.RoomIO>;
} {
  const registered: Registered = [];
  const roomIO = new voice.RoomIO({
    agentSession: fakeSession() as never,
    room: fakeRoom(registered) as never,
    inputOptions: inputOptions as never,
  });
  roomIO.start(undefined as never);
  return { registered, roomIO };
}
{
  const control = startRoomIO({});
  assert.deepEqual(control.registered, [{ topic: 'lk.chat' }], 'control: SDK default registers lk.chat');
  const ours = startRoomIO(roomInputOptions(undefined));
  assert.deepEqual(ours.registered, [], 'ours: no text stream handler registered');
  const r = ours.roomIO as unknown as {
    inputOptions: { textEnabled: boolean; audioEnabled: boolean };
    outputOptions: { transcriptionEnabled: boolean; audioEnabled: boolean };
  };
  assert.equal(r.inputOptions.textEnabled, false);
  assert.equal(r.inputOptions.audioEnabled, true, 'audio input unchanged');
  assert.equal(r.outputOptions.transcriptionEnabled, true, 'transcript output unchanged');
  assert.equal(r.outputOptions.audioEnabled, true, 'audio output unchanged');
  say('ok RoomIO: SDK default registers lk.chat; ours registers nothing; output defaults kept');
}

say('text-input: all ok');
