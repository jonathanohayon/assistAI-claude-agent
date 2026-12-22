/**
 * A caller's sentence is taken once (src/caller-line-once.ts).
 * Drives the installed Grok plugin's REAL session class (no network: the
 * handlers are called directly), then agent.ts's two handlers as they are wired.
 * Mock data only. Run with: npx tsx tests/caller-line-once.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as xai from '@livekit/agents-plugin-xai';

import { createCallerLines, sameAsLast } from '../src/caller-line-once.js';
import { createCallerTurnTracker } from '../src/caller-turn.js';
import type { TranscriptEntry } from '../src/types.js';

type Final = { itemId: string; transcript: string; isFinal: boolean };

/** The plugin's session without its connection; the audio itself is not under test. */
function grokSession(onEvent: (ev: Final) => void) {
  const proto = xai.realtime.RealtimeSession.prototype as object;
  const base = Object.getPrototypeOf(proto) as Record<string, unknown>;
  base.handleResponseAudioDelta = () => {};
  const s = Object.create(proto);
  Object.defineProperty(s, 'emit', { value: (_name: string, ev: Final) => onEvent(ev) });
  s.remoteChatCtx = { get: () => undefined };
  s.inputTranscriptAccumulators = new Map();
  return {
    completed: (item_id: string, transcript: string) =>
      s.handleConversationItemInputAudioTranscriptionCompleted({ item_id, content_index: 0, transcript, status: 'completed' }),
    speaks: () => s.handleResponseAudioDelta({}),
  };
}

/** agent.ts's two handlers: the final caller event, then the item event the SDK emits right after it. */
function call() {
  const transcript: TranscriptEntry[] = [];
  const lines = createCallerLines();
  const asked: string[] = [];
  let finals = 0;
  const onFinal = (ev: Final) => {
    if (!ev.isFinal) return;
    finals++;
    const text = ev.transcript.trim();
    if (text && !lines.repeated(ev.itemId, text)) {
      transcript.push({ role: 'user', text });
      asked.push(text);
    }
    itemAdded('user', text, ev.itemId);
  };
  const itemAdded = (role: 'user' | 'assistant', text: string, id?: string) => {
    if (sameAsLast(transcript, role, text)) return;
    if (role === 'user' && lines.repeated(id, text)) return;
    transcript.push({ role, text });
  };
  return { transcript, asked, onFinal, agentSays: (t: string) => itemAdded('assistant', t), finals: () => finals };
}

{
  const c = call();
  const s = grokSession(c.onFinal);
  s.completed('item_1', 'Bonjour');
  s.speaks();
  c.agentSays('Bonjour, je vous écoute.');
  s.completed('item_1', 'Bonjour');
  s.speaks();
  assert.equal(c.finals(), 2, 'presence: the plugin finalised the same item twice');
  assert.deepEqual(c.transcript, [{ role: 'user', text: 'Bonjour' }, { role: 'assistant', text: 'Bonjour, je vous écoute.' }], 'the sentence is shown once');
  assert.deepEqual(c.asked, ['Bonjour'], "the client's agent is asked once");
  console.log('ok: a repeat of the same item, after the agent spoke');
}
{
  const c = call();
  const s = grokSession(c.onFinal);
  s.completed('item_1', 'Oui');
  s.speaks();
  c.agentSays('Très bien.');
  s.completed('item_2', 'Oui');
  s.speaks();
  assert.deepEqual(c.transcript.map((t) => t.text), ['Oui', 'Très bien.', 'Oui'], 'the same words said again are another line');
  assert.deepEqual(c.asked, ['Oui', 'Oui']);
  console.log('ok: the same words in a new sentence are kept');
}
{
  const c = call();
  const s = grokSession(c.onFinal);
  s.completed('item_1', 'Je voudrais');
  s.speaks();
  s.completed('item_1', 'Je voudrais un rendez-vous');
  s.speaks();
  assert.equal(c.transcript.at(-1)?.text, 'Je voudrais un rendez-vous', 'a corrected text is not lost');
  const lines = createCallerLines();
  assert.equal(lines.repeated(undefined, 'Oui'), false);
  assert.equal(lines.repeated(undefined, 'Oui'), false, 'no id: never called a repeat');
  console.log('ok: a corrected text and an event without an id are kept');
}
{
  // tamaraVlad's case: A is final, the caller stops on B, Grok repeats A, then the tool asks. The customer's agent
  // must get B, never the previous question. The plugin's events reach the tracker as agent.ts wires them.
  const turns = createCallerTurnTracker({ waitMs: 400, stableMs: 20 });
  const lines = createCallerLines();
  const s = grokSession((ev) => {
    const text = ev.transcript.trim();
    if (!ev.isFinal) {
      if (!lines.alreadyFinal(ev.itemId, text)) turns.interimTranscript(ev.transcript, ev.itemId);
      return;
    }
    if (text && lines.repeated(ev.itemId, text)) return;
    turns.finalTranscript(text, ev.itemId);
  });
  turns.speechEnded();
  s.completed('item_A', 'Quel est le prix ?');
  s.speaks();
  turns.speechEnded(); // the caller stops on B: its words are not in yet
  s.completed('item_A', 'Quel est le prix ?');
  s.speaks();
  let got: string | undefined;
  const asked = turns.callerSaidWithSource().then((r) => (got = r.text));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(got, undefined, 'the tool still waits for B');
  s.completed('item_B', 'Vous êtes ouverts demain ?');
  s.speaks();
  await asked;
  assert.equal(got, 'Vous êtes ouverts demain ?', 'the new question, never the repeated one');
  console.log('ok: a repeat never releases a tool waiting for the next question');
}
{
  // The wiring in agent.ts is what this test replays.
  const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
  assert.match(src, /if \(text && callerLines\.repeated\(ev\.itemId, text\)\) return;[\s\S]{0,200}callerTurns\.finalTranscript\(text, ev\.itemId\);\s+[^\n]*\n\s+turnMetrics\.callerFinalTranscript\(text\);/, 'the final caller event, before both trackers');
  assert.match(src, /if \(!ev\.isFinal\) \{[\s\S]{0,400}if \(callerLines\.alreadyFinal\(ev\.itemId, \(ev\.transcript \?\? ''\)\.trim\(\)\)\) return;/, 'the interim caller event');
  assert.match(src, /if \(item\.role === 'user' && callerLines\.repeated\(item\.id, text\)\) return;/, 'the item event');
  assert.match(src, /if \(sameAsLast\(transcript, item\.role, text\)\) return;/);
  console.log('ok: agent.ts uses it in both handlers');
}
console.log('ALL CALLER-LINE-ONCE TESTS PASSED');
process.exit(0);
