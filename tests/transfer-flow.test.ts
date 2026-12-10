// PROBE: what the transfer tool and the owner-channel promise do TODAY.
// The next commit flips these to the fixed sentences and the one predicate.
// Mock data only. Run with:  npx tsx tests/transfer-flow.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { ownerChannelBlock, NO_OWNER_CHANNEL_BLOCK } from '../src/owner-channel.js';
import { makeClientAgentTools } from '../tools/client-agent.js';

const agentSrc = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');

// Today: the announcement is improvised by the model.
assert.ok(agentSrc.includes("that you are transferring them to someone from the team"), 'today: improvised announcement');
// Today: a failed REFER asks the model to apologise and offer a message.
assert.ok(agentSrc.includes("The transfer didn't go through. Apologise in one short sentence"), 'today: improvised failure');
// Today: no transfer number → "offer to take a message", whatever the owner channel.
assert.ok(agentSrc.includes("No one can take the call right now."), 'today: improvised no-number text');
// Today: no cap of our own on the REFER.
assert.ok(!agentSrc.includes('TRANSFER_REFER_TIMEOUT_MS'), 'today: no REFER cap');

// Today: the context block follows hasOwnerChannel only (canDeliverOwnerRecap is not read).
assert.equal(ownerChannelBlock({ originKind: 'sip', hasOwnerChannel: true }), '', 'today: has=true → no block, even if the recap cannot be delivered');
assert.equal(ownerChannelBlock({ originKind: 'sip', hasOwnerChannel: false }), NO_OWNER_CHANNEL_BLOCK);

// Today: ask_client_agent follows hasOwnerChannel even when canDeliverOwnerRecap is false.
{
  const tools = makeClientAgentTools({
    webhook: { url: 'https://agent.example.test/hook' },
    getCallId: () => 'mock-call',
    getLanguage: () => 'fr',
    getCallerSaid: () => 'mock words',
    getHistory: () => [],
    hasOwnerChannel: true,
    ...({ canDeliverOwnerRecap: false } as object),
    ask: async () => ({ answer: null, elapsedMs: 1, failure: 'timeout' as const }),
  });
  const log = console.log;
  console.log = () => {};
  const out = await (tools.ask_client_agent as unknown as { execute: (a: unknown, o: unknown) => Promise<string> }).execute({ question: 'q' }, {});
  console.log = log;
  assert.match(out, /offer to take a message/, 'today: offers a message although the recap cannot be delivered');
}

console.log('PROBE: TODAY’S TRANSFER / OWNER-CHANNEL BEHAVIOUR RECORDED');
