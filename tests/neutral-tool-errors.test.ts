// A tool call the SDK itself failed: the model gets a neutral instruction, not
// the SDK's message (src/neutral-tool-errors.ts). The real SDK runs here: a
// real AgentSession on a fake realtime engine that records what it is sent.
// Mock data only, no network.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ReadableStream } from 'node:stream/web';

import { initializeLogger, llm, voice } from '@livekit/agents';

import { installNeutralToolErrors, neutralizeToolErrors, neutralToolErrorText } from '../src/neutral-tool-errors.js';
import { END_CALL_SPEC } from '../tools/call-control.js';
import { makeClientAgentTools } from '../tools/client-agent.js';

initializeLogger({ pretty: false, level: 'silent' });

const streamOf = (items: unknown[]) =>
  new ReadableStream({
    start(c) {
      for (const i of items) c.enqueue(i);
      c.close();
    },
  });

class FakeSession extends (llm.RealtimeSession as unknown as new (m: unknown) => any) {
  ctx = llm.ChatContext.empty();
  toolCtx = llm.ToolContext.empty();
  sent: Array<{ name: string; output: string }> = [];
  calls: unknown[] = [];
  get chatCtx() { return this.ctx; }
  get tools() { return this.toolCtx; }
  async updateInstructions() {}
  async updateChatCtx(ctx: llm.ChatContext) {
    this.ctx = ctx;
    // Copied at the moment it is sent: a later change would not count.
    this.sent = ctx.items.flatMap((i) => (i.type === 'function_call_output' ? [{ name: i.name, output: i.output }] : []));
  }
  async updateTools(t: llm.ToolContext) { this.toolCtx = t; }
  updateOptions() {}
  pushAudio() {}
  async generateReply() {
    const calls = this.calls;
    this.calls = [];
    return { userInitiated: true, messageStream: streamOf([]), functionStream: streamOf(calls) };
  }
  async commitAudio() {}
  async clearAudio() {}
  async interrupt() {}
  async truncate() {}
}
class FakeModel extends (llm.RealtimeModel as unknown as new (c: unknown) => any) {
  last!: FakeSession;
  constructor() {
    super({ messageTruncation: true, turnDetection: true, userTranscription: true, autoToolReplyGeneration: true, audioOutput: false, manualFunctionCalls: true });
  }
  get model() { return 'fake'; }
  session() { return (this.last = new FakeSession(this)); }
  async close() {}
}

/** What the engine receives after the model made these calls. */
async function sentToModel(install: boolean, calls: Array<[name: string, args: string]>): Promise<string[]> {
  const model = new FakeModel();
  const session = new voice.AgentSession({ llm: model as never, vad: null as never });
  if (install) installNeutralToolErrors(session);
  const { ask_client_agent } = makeClientAgentTools({
    webhook: { url: 'https://agent.example.com/hook' },
    getCallId: () => 'c', getLanguage: () => 'fr', getCallerSaid: () => 'q', getHistory: () => [],
    ask: async () => ({ answer: 'Ouvert à 9 h.', elapsedMs: 1 }),
    takesNoMessage: true,
  });
  const agent = new voice.Agent({
    instructions: 'mock',
    tools: { ask_client_agent, end_call: llm.tool({ ...END_CALL_SPEC, execute: async () => { throw new Error('mock secret'); } }) } as never,
  });
  await session.start({ agent });
  model.last.calls = calls.map(([name, args], i) => llm.FunctionCall.create({ callId: `call_${i}`, name, args }));
  session.generateReply();
  for (let i = 0; i < 200 && model.last.sent.length < calls.length; i++) await new Promise((r) => setTimeout(r, 10));
  const sent = model.last.sent.map((o) => o.output);
  await session.close();
  return sent;
}

const CALLS: Array<[string, string]> = [
  ['ask_client_agent', '{"question":5}'],
  ['ask_client_agent', '{}'],
  ['end_call', '{"reason":5}'],
  ['end_call', '{}'],
  ['mock_unknown', '{}'],
];
const TECHNICAL = /Invalid arguments|Unknown function|available tools|internal error|invalid_type|invalid output|mock secret/;

const quiet = console.log;
console.log = () => {};
const before = await sentToModel(false, CALLS);
const after = await sentToModel(true, CALLS);
const fine = await sentToModel(true, [['ask_client_agent', '{"question":"Vos horaires ?"}']]);
console.log = quiet;

// The harness sees the SDK's messages when nothing is installed.
assert.equal(before.length, CALLS.length);
for (const t of before) assert.match(t, TECHNICAL);
assert.equal(after.length, CALLS.length);
for (const t of after) assert.doesNotMatch(t, TECHNICAL);
assert.deepEqual([...after].sort(), CALLS.map(([n]) => neutralToolErrorText(n)).sort());
// A real result is not touched.
assert.equal(fine.length, 1);
assert.match(fine[0]!, /Ouvert à 9 h\./);

// Only the SDK's own messages: a tool's text, or another error, stays.
const others = [
  { name: 'ask_client_agent', output: 'Invalid arguments for the show', isError: false },
  { name: 'x', output: 'the agent handoff was interrupted and did not happen', isError: true },
];
const copy = structuredClone(others);
neutralizeToolErrors(others);
assert.deepEqual(others, copy);

const agentSource = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
assert.ok(agentSource.includes('if (customerAgentOnly(cfg)) installNeutralToolErrors(session);'), 'installed on those calls only');
console.log('neutral-tool-errors: ok');
process.exit(0);
