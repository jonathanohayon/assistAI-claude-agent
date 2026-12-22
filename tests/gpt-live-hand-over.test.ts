// GPT-Live and a customer's own agent in "lead" mode: the live prompt says when
// to hand over, the backend prompt says to ask the agent (src/gpt-live.ts).
// Every other call keeps today's two prompts, byte for byte. Mock data only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { customerAgentOnly, gptLiveModelOptions, LIVE_BACKEND_AGENT_BLOCK, LIVE_HAND_OVER_BLOCK, withLiveHandOver } from '../src/gpt-live.js';

const only = { clientAgent: { mode: 'lead' }, features: { calendar: false, crm: false }, ordersEnabled: false };
assert.equal(customerAgentOnly(only), true);

// Any tool of our own, the other mode or no agent → not concerned.
const others = [
  { ...only, clientAgent: undefined },
  { ...only, clientAgent: { mode: 'voice' } },
  { ...only, features: { calendar: true, crm: false } },
  { ...only, features: { calendar: false, crm: true } },
  { ...only, features: undefined },
  { ...only, ordersEnabled: true },
  { ...only, business: { centres: [] } },
];
const backend = (cfg: object) => (gptLiveModelOptions({ voice: 'marin', instructions: 'Mock rules.', ...cfg }, 'marin', {}) as { responsesOptions: { instructions?: string } }).responsesOptions.instructions;
for (const cfg of others) {
  assert.equal(customerAgentOnly(cfg), false, JSON.stringify(cfg));
  assert.equal(withLiveHandOver('openai_live', cfg, 'Mock rules.'), 'Mock rules.');
  assert.equal(backend(cfg), 'Mock rules.');
}

assert.equal(withLiveHandOver('openai_live', only, 'Mock rules.'), `${LIVE_HAND_OVER_BLOCK}\n\nMock rules.`);
assert.equal(backend(only), `${LIVE_BACKEND_AGENT_BLOCK}\n\nMock rules.`);
// A transfer number: a caller asking for a person is handed over, and the backend uses transfer_call. Without one: nothing.
for (const none of [undefined, '', '  ']) {
  const cfg = { ...only, transferNumber: none };
  assert.ok(!withLiveHandOver('openai_live', cfg, '').includes('speak to a person'));
  assert.ok(!backend(cfg)?.includes('transfer_call'));
}
const transfer = { ...only, transferNumber: '+15550000199' };
assert.match(withLiveHandOver('openai_live', transfer, ''), /Delegate to the backend when:[\s\S]*speak to a person\.\n- The caller asks to end the call[\s\S]*Do not delegate when:/);
assert.match(backend(transfer) ?? '', /speak to a person, call transfer_call if you have it, not ask_client_agent\.\n- When the caller is ending/);
// The other engines hold the tool themselves, a failover from GPT-Live included.
for (const p of ['openai', 'gemini', 'xai'] as const) assert.equal(withLiveHandOver(p, only, 'Mock rules.'), 'Mock rules.');

// Both halves name the same tool; the live half carries the delegation conditions.
assert.match(LIVE_HAND_OVER_BLOCK, /Delegate to the backend when:/);
assert.match(LIVE_HAND_OVER_BLOCK, /Do not delegate when:/);
assert.match(LIVE_BACKEND_AGENT_BLOCK, /ask_client_agent/);
assert.match(LIVE_BACKEND_AGENT_BLOCK, /end_call/);

// Wired where the instructions of EACH engine are built (first model and failover).
const agent = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
assert.equal(agent.split('withLiveHandOver(provider, cfg, STATIC_INSTRUCTIONS)').length, 2);
console.log('gpt-live-hand-over: ok');
