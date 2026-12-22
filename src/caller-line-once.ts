import type { TranscriptEntry } from './types.js';

/**
 * One caller sentence = one line on the screen, one entry in the transcript,
 * one request to the client's agent.
 *
 * The SDK announces a final caller sentence through two events
 * (UserInputTranscribed, then ConversationItemAdded), and the Grok plugin can
 * finalise the SAME item again when the engine repeats it after it started
 * speaking (its pending transcript is flushed on every audio delta). By then
 * the last line may be the agent's, so comparing with the last line only is
 * not enough: the item's id is.
 *
 * Same id AND same text = a repeat. The same words said again are another
 * item, and a corrected text of the same item is kept as before.
 */
export function createCallerLines() {
  const seen = new Map<string, string>();
  return {
    /** Read only: this item is already final with this exact text (Grok also announces the repeat as an interim). */
    alreadyFinal(itemId: string | null | undefined, text: string): boolean {
      return !!itemId && seen.get(itemId) === text;
    },
    /** True when this exact sentence of this item was already taken; else remembers it. */
    repeated(itemId: string | null | undefined, text: string): boolean {
      if (!itemId) return false;
      if (seen.get(itemId) === text) return true;
      seen.set(itemId, text);
      return false;
    },
  };
}

/** The other event's copy: the last line says the same thing for the same role. */
export function sameAsLast(transcript: readonly TranscriptEntry[], role: string | undefined, text: string): boolean {
  const last = transcript[transcript.length - 1];
  return !!last && last.role === role && last.text === text;
}
