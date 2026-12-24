// Stand-in worker for tests/output-guard.test.ts: the real SDK loggers and the
// real job-process executor, mock data only, no network.
//   main  : first import, SDK, one line from each logger.
//   job   : the same main process, which starts a REAL job process on this file.
import '../../src/output-guard.js';
import { fileURLToPath } from 'node:url';

import { defineAgent, initializeLogger } from '@livekit/agents';
import { EnhancerModel, audioEnhancement } from '@livekit/plugins-ai-coustics';
import { Room } from '@livekit/rtc-node';

const IDENTITY = 'sip_planted-7781';

/** Two events through the real Room. */
async function roomLine(where: string): Promise<void> {
  const room = new Room() as unknown as Record<string, unknown> & {
    processFfiEvent: (ev: unknown) => Promise<void>;
  };
  room['localParticipant'] = { identity: 'agent' };
  room['ffiHandle'] = { handle: 1n };
  room['info'] = {};
  const send = (message: unknown) =>
    room.processFfiEvent({ message: { case: 'roomEvent', value: { roomHandle: 1n, message } } });
  await send({ case: 'trackSubscribed', value: { participantIdentity: IDENTITY, track: {} } });
  await send({ case: 'trackMuted', value: { participantIdentity: IDENTITY, trackSid: 'TR_1' } });
  process.stdout.write(`room events done in ${where}\n`);
}

function enhancerLine(): void {
  const nr = audioEnhancement({ model: 'quailVfL' as EnhancerModel }) as unknown as {
    updateModelParameters: (p: unknown) => void;
  };
  nr.updateModelParameters({ enhancementLevel: 0.5 });
}

const isJob = (process.argv[1] ?? '').includes('job_proc_lazy_main');

export default defineAgent({
  prewarm: async () => {
    await roomLine('job');
    enhancerLine();
  },
  entry: async () => {},
});

if (!isJob && process.argv[2] === 'main') {
  await roomLine('main');
  enhancerLine();
} else if (!isJob && process.argv[2] === 'job') {
  initializeLogger({ pretty: false, level: 'info' });
  const index = fileURLToPath(import.meta.resolve('@livekit/agents'));
  const { JobProcExecutor } = (await import(index.replace(/index\.js$/, 'ipc/job_proc_executor.js'))) as {
    JobProcExecutor: new (o: unknown) => { start(): Promise<void>; initialize(o: unknown): Promise<void>; close(): Promise<void> };
  };
  const proc = new JobProcExecutor({
    agent: fileURLToPath(import.meta.url),
    initializeTimeout: 30_000,
    closeTimeout: 10_000,
    memoryWarnMB: 0,
    memoryLimitMB: 0,
    pingInterval: 2_500,
    pingTimeout: 60_000,
    highPingThreshold: 500,
  });
  await proc.start();
  await proc.initialize({ sessionEndTimeout: 1_000 });
  await proc.close();
  process.exit(0);
} else if (!isJob && process.argv[2] === 'uncaught') {
  setTimeout(() => {
    throw Object.assign(new TypeError(`planted words ${IDENTITY}\n    second line`), { code: 'ERR_MOCK' });
  }, 10);
}
