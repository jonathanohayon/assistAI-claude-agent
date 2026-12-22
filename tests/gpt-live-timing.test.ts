// The numbers-only line of GPT-Live's steps (src/gpt-live-timing.ts). Mock
// events in the plugin's shapes, a fake clock, no network.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';

import { createGptLiveTiming, installGptLiveTiming, wireGptLiveTiming } from '../src/gpt-live-timing.js';

let t = 1_000_000;
const timing = createGptLiveTiming(() => t);
const plugin = new EventEmitter();
const session = new EventEmitter();
installGptLiveTiming(plugin, timing);
wireGptLiveTiming(session as never, timing);

const server = (event: object) => plugin.emit('openai_server_event_received', event);
const backend = (event: object) => server({ type: 'response.event', delegation_id: 'dlg_secret', event });
const speech = (start: number) =>
  session.emit('conversation_item_added', { item: { type: 'message', role: 'assistant', content: ['SECRET WORDS'], metrics: { startedSpeakingAt: start / 1000 } } });
const quiet = (at: number) => {
  t = at;
  session.emit('agent_state_changed', { oldState: 'speaking', newState: 'thinking' });
};

/** One question; the caller's stop is at `stop`. */
function question(stop: number, tool = 'ask_client_agent') {
  t = stop - 300; server({ type: 'session.delegation.created', delegation: { id: 'dlg_secret' } });
  t = stop - 100; backend({ type: 'response.created' });
  t = stop; session.emit('user_state_changed', { oldState: 'speaking', newState: 'listening' });
  t = stop + 200; backend({ type: 'response.output_item.done', item: { type: 'function_call', name: tool, arguments: 'SECRET ARGS' } });
  t = stop + 210; backend({ type: 'response.completed' });
  if (tool !== 'ask_client_agent') return;
  t = stop + 260; timing.agentAnswered({ agentMs: 50, answered: true });
  quiet(stop + 1000);
  t = stop + 1500; plugin.emit('openai_client_event_queued', { type: 'response.item.create', item: { type: 'function_call_output', output: 'SECRET ANSWER' } });
  t = stop + 1700; backend({ type: 'response.created' });
  t = stop + 2400; backend({ type: 'response.completed' });
  speech(stop - 20);
  speech(stop + 2600);
  quiet(stop + 6000);
}

assert.deepEqual(timing.lines('c'), [], 'nothing asked: no line');
question(2_000_000);
question(2_020_000, 'end_call');
question(2_040_000);
const STEPS =
  'delegated_ms=-300 backend1_ms=-100 tool_ms=200 sent_ms=210 answered_ms=260 filler_end_ms=1000 returned_ms=1500 backend2_ms=1700 written_ms=2400 voice_ms=2600 overlap=0';
const lines = timing.lines('call-mock');
assert.deepEqual(lines, [`[gpt_live_timing] call=call-mock n=1 ${STEPS}`, `[gpt_live_timing] call=call-mock n=2 ${STEPS}`], 'one line per question to the agent, none for another tool');
assert.ok(!/SECRET|dlg_|ask_client_agent/.test(lines.join()), 'numbers only');

// Two hand-overs at once are marked; missing steps are "-".
{
  const x = createGptLiveTiming(() => t);
  t = 10; x.serverEvent({ type: 'session.delegation.created' });
  t = 20; x.speechStopped();
  t = 30; x.serverEvent({ type: 'response.event', event: { type: 'response.output_item.done', item: { type: 'function_call', name: 'ask_client_agent' } } });
  t = 40; x.serverEvent({ type: 'session.delegation.created' });
  assert.deepEqual(x.lines('c'), [
    '[gpt_live_timing] call=c n=1 delegated_ms=-10 backend1_ms=- tool_ms=10 sent_ms=- answered_ms=- filler_end_ms=- returned_ms=- backend2_ms=- written_ms=- voice_ms=- overlap=1',
  ]);
}

// Junk never throws.
for (const junk of [null, undefined, 1, 'x', {}, { type: 'response.event' }, { type: 'response.event', event: null }]) {
  timing.serverEvent(junk);
  timing.clientEvent(junk);
  session.emit('conversation_item_added', junk);
  session.emit('user_state_changed', junk);
  session.emit('agent_state_changed', junk);
}
installGptLiveTiming({}, timing);

// Wiring: GPT-Live's sessions only; the lines go out with the other latencies.
const agent = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
assert.equal(agent.match(/installGptLiveTiming\(sess/g)?.length, 1);
assert.match(agent, /withSessionHook\(GPTLiveModel, \(sess\) => \{\s*installGreetingOnce\(sess, greetingOnce\);\s*installGptLiveTiming\(sess, gptLiveTiming\);/);
assert.match(agent, /finalBeforeStop: \(\) => engine\.provider === 'openai_live'/);
assert.match(agent, /for \(const line of gptLiveTiming\.lines\(/);
console.log('ok: one numbers-only line per question on GPT-Live');
