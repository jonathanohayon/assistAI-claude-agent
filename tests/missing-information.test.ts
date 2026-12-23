// The customer's agent answered without the information asked for: what the
// model is told. Only a call answered solely for that agent gets the new rule;
// every other call keeps its text byte for byte. Mock data only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { toolResultText, type ClientAgentResult } from '../src/client-agent.js';
import { customerAgentOnly, LIVE_HAND_OVER_BLOCK, OFFERED_IS_AN_ANSWER, gptLiveModelOptions, withLiveHandOver } from '../src/gpt-live.js';
import { makeClientAgentTools } from '../tools/client-agent.js';

const RULE =
  "If the answer does not contain the information the caller asked for, even if it is about something else, say so first in one short sentence in their language (French: « Je n'ai pas cette information. »; English: \"I don't have that information.\"; Hebrew: « המידע הזה לא נמצא אצלי. »), then ask the assistant's own question as it is, if there is one. Never mention an assistant, an agent or a system to the caller, never offer to check or ask again, and never fill the gap yourself.";
const HEAD = `The business's assistant answered: «Ouvert à 9 h.»
Tell the caller in their language. You may rephrase and translate, but repeat EXACTLY, unchanged: prices, dates, times, numbers, names, quantities and any yes/no.
`;
const RECEPTION = `${HEAD}If the answer does not make sense for the question, say you will check again or ask the caller to clarify; never fill the gap yourself.`;

const answered: ClientAgentResult = { answer: 'Ouvert à 9 h.', elapsedMs: 1 };
for (const opts of [undefined, {}, { hasOwnerChannel: true }, { hasOwnerChannel: false }, { takesNoMessage: false }]) {
  assert.equal(toolResultText(answered, opts), RECEPTION, 'every other call: byte-identical');
}
assert.equal(toolResultText(answered, { takesNoMessage: true }), HEAD + RULE);

// Through the tool, with the option as agent.ts sets it: customerAgentOnly(cfg).
const lead = { clientAgent: { mode: 'lead' }, features: { calendar: false, crm: false }, ordersEnabled: false };
const reception = { ...lead, features: { calendar: true, crm: true } };
for (const [cfg, expected] of [[lead, HEAD + RULE], [reception, RECEPTION]] as const) {
  const tool = makeClientAgentTools({
    webhook: { url: 'https://agent.example.com/hook' },
    getCallId: () => 'c', getLanguage: () => 'fr', getCallerSaid: () => 'q', getHistory: () => [],
    ask: async () => answered,
    takesNoMessage: customerAgentOnly(cfg),
  }).ask_client_agent as unknown as { execute: (a: unknown, o: unknown) => Promise<string> };
  const quiet = console.log;
  console.log = () => {};
  const out = await tool.execute({ question: 'q' }, {});
  console.log = quiet;
  assert.equal(out, expected);
}

// GPT-Live: the same rule for the backend that holds the tool, the same condition.
const backend = (cfg: object) =>
  (gptLiveModelOptions({ voice: 'marin', instructions: 'Mock rules.', ...cfg }, 'marin', {}) as { responsesOptions: { instructions: string } }).responsesOptions.instructions;
assert.ok(backend(lead).includes(`- ${RULE}\n- ${OFFERED_IS_AN_ANSWER}\n`), 'right after the rule it limits');
for (const words of ['whether the business has, sells or recommends', 'IS the information', 'If you hesitate between the two, return the agent\'s answer', 'a warranty, a colour, opening hours, a delivery, a promotion']) assert.ok(OFFERED_IS_AN_ANSWER.includes(words), words);
// The other engines keep the text they were measured with.
assert.ok(!toolResultText(answered, { takesNoMessage: true }).includes(OFFERED_IS_AN_ANSWER));
assert.equal(withLiveHandOver('xai', lead, 'Mock rules.'), 'Mock rules.');
assert.equal(backend(reception), 'Mock rules.');
assert.match(LIVE_HAND_OVER_BLOCK, /never offer to check or ask again, and never tell the caller about a backend/);
assert.equal(withLiveHandOver('openai_live', reception, 'Mock rules.'), 'Mock rules.');

const agent = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
assert.ok(agent.includes('takesNoMessage: customerAgentOnly(cfg),'));

// "voice", an opening the agent did not give: the greeting is said by the voice
// that says the answers, before the model's own greeting is considered.
const opening = agent.slice(agent.indexOf('const answer = await clientAgentOpening('), agent.indexOf('} else if (webhookMode && agentWebhook) {'));
assert.match(opening, /if \(this\.superseded\(\)\) return;\s+if \(customGreeting && getTtsEngine\(\)\) \{\s+await speakVerbatim\(customGreeting\);\s+return;/);
console.log('missing-information: ok');
