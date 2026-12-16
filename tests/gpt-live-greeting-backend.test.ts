// GPT-Live (admin-only): the greeting rides verbatim in session.start, and the
// backend model + reasoning effort are chosen, not the plugin's defaults.
// Mock data only, loopback only (a local WebSocket server stands in for OpenAI).
//   1. The constants: backend model + effort pinned; they reach responsesOptions.
//   2. The initial chat context: GPT-Live + a greeting → one system message with
//      the greeting word for word; every other engine / case → empty, as before.
//   3. Behaviour: the REAL GPTLiveModel, configured the way the framework does
//      (_updateSession with the Agent's chatCtx), sends session.start; its
//      `input` holds a developer message with the greeting verbatim, and its
//      delegation carries the backend model + effort. Presence control: no
//      seed → no input, same sensor.
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { initializeLogger, llm } from '@livekit/agents';
import { GPTLiveModel } from '@livekit/agents/llm/openai_realtime/gpt_live_model';
import { WebSocketServer } from 'ws';

import {
  GPT_LIVE_BACKEND_MODEL,
  GPT_LIVE_BACKEND_REASONING_EFFORT,
  gptLiveGreetingMessage,
  gptLiveModelOptions,
  gptLiveSeedsGreeting,
  initialAgentChatCtx,
} from '../src/gpt-live.js';

initializeLogger({ pretty: false, level: 'fatal' });

let groups = 0;
const ok = (m: string) => {
  groups++;
  console.log(`  ok - ${m}`);
};

// A mock greeting with its AI disclosure, in French (accents, quotes, punctuation kept).
const GREETING = "Bonjour, vous êtes au salon Exemple. Je suis l'assistante virtuelle « IA » de l'accueil : comment puis-je vous aider ?";

// ── 1. The constants ─────────────────────────────────────────────────────
assert.equal(GPT_LIVE_BACKEND_MODEL, 'gpt-6-luna');
assert.equal(GPT_LIVE_BACKEND_REASONING_EFFORT, 'low');
assert.deepEqual(gptLiveModelOptions({ voice: 'ash', instructions: 'Mock rules.' }, 'cedar', { OPENAI_API_KEY: 'test-key' }).responsesOptions, {
  model: 'gpt-6-luna',
  reasoning: { effort: 'low' },
  instructions: 'Mock rules.',
});
assert.deepEqual(gptLiveModelOptions({ voice: 'ash', instructions: '' }, 'cedar', {}).responsesOptions, {
  model: 'gpt-6-luna',
  reasoning: { effort: 'low' },
});
ok('backend: gpt-6-luna + reasoning low pinned, in responsesOptions with or without instructions');

// ── 2. The initial chat context ──────────────────────────────────────────
const seeded = initialAgentChatCtx('openai_live', `  ${GREETING}  `, false);
assert.equal(seeded.items.length, 1);
const msg = seeded.items[0] as llm.ChatMessage;
assert.equal(msg.role, 'system');
assert.equal(msg.textContent, gptLiveGreetingMessage(GREETING));
assert.ok(msg.textContent!.includes(`<say>${GREETING}</say>`), 'the greeting word for word');
assert.ok(msg.textContent!.startsWith('Greet the caller now. Read the following exactly, without an introduction or explanation:'));
const emptyJson = JSON.stringify(llm.ChatContext.empty().toJSON());
for (const p of ['openai', 'gemini', 'xai'] as const) {
  assert.equal(gptLiveSeedsGreeting(p, GREETING, false), false, p);
  assert.equal(JSON.stringify(initialAgentChatCtx(p, GREETING, false).toJSON()), emptyJson, `${p}: the empty context, as before`);
}
assert.equal(initialAgentChatCtx('openai_live', '   ', false).items.length, 0, 'no greeting → empty (today\'s generateReply path)');
assert.equal(initialAgentChatCtx('openai_live', null, false).items.length, 0);
assert.equal(initialAgentChatCtx('openai_live', GREETING, true).items.length, 0, 'a customer\'s agent owns the opening → not seeded');
assert.equal(gptLiveSeedsGreeting('openai_live', GREETING, false), true);
ok('initial chat context: GPT-Live + greeting → one verbatim message; OpenAI / Gemini / Grok / no greeting / customer agent → empty');

// ── 3. Behaviour: the session.start the plugin sends ─────────────────────
async function sessionStart(chatCtx: llm.ChatContext): Promise<Record<string, any>> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const first = new Promise<Record<string, any>>((resolve) => {
    wss.on('connection', (ws) => ws.once('message', (d) => resolve(JSON.parse(String(d)))));
  });
  const port = (wss.address() as AddressInfo).port;
  const model = new GPTLiveModel({
    ...gptLiveModelOptions({ voice: 'marin', instructions: 'Mock business rules.' }, 'marin', { OPENAI_API_KEY: 'test-key' }),
    baseURL: `http://127.0.0.1:${port}/v1`,
  });
  const sess = model.session() as unknown as {
    _updateSession(i?: string, c?: llm.ChatContext, t?: llm.ToolContext): Promise<void>;
    on(e: string, f: () => void): void;
    close(): Promise<void>;
  };
  sess.on('error', () => {});
  // What agent_activity does through the duplex adapter: instructions, the Agent's chatCtx, tools.
  await sess._updateSession('Mock voice instructions.', chatCtx, llm.ToolContext.empty());
  const ev = await Promise.race([first, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('no session.start')), 5_000))]);
  await sess.close();
  for (const c of wss.clients) c.terminate();
  await new Promise<void>((r) => wss.close(() => r()));
  return ev;
}

const start = await sessionStart(initialAgentChatCtx('openai_live', GREETING, false));
assert.equal(start.type, 'session.start');
assert.deepEqual(start.session.input, [
  { type: 'message', role: 'developer', content: [{ type: 'input_text', text: gptLiveGreetingMessage(GREETING) }] },
]);
assert.ok(start.session.input[0].content[0].text.includes(GREETING), 'greeting + disclosure verbatim in session.start');
assert.equal(start.session.delegation.type, 'responses');
assert.equal(start.session.delegation.responses.model, 'gpt-6-luna');
assert.deepEqual(start.session.delegation.responses.reasoning, { effort: 'low' });
assert.equal(start.session.delegation.responses.instructions, 'Mock business rules.');
ok('session.start: developer input = the greeting verbatim; delegation.responses = gpt-6-luna, effort low');

// Presence control: the empty context (every other case) → no input; the sensor still reads session.start.
const bare = await sessionStart(llm.ChatContext.empty());
assert.equal(bare.type, 'session.start');
assert.equal(bare.session.input, undefined);
assert.equal(bare.session.instructions, 'Mock voice instructions.');
ok('presence control: no seed → session.start has no input (as before)');

console.log(`gpt-live-greeting-backend: all assertions passed (${groups} groups)`);
process.exit(0);
