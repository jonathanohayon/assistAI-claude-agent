/**
 * Who speaks the client-agent holding line ("One moment, let me check.").
 *
 * The rule: a holding line is spoken ONLY in the voice the call speaks.
 *
 * - All-TTS call (legacy webhook agent / client agent "voice"): the separate
 *   TTS engine IS the call's voice, so it speaks the holding line.
 * - Realtime-served call (openai / xai / gemini, client agent "lead"): the
 *   call's voice is the realtime model's. A separate TTS engine there is a
 *   third voice (different from every realtime voice), so it must never
 *   speak. The model cannot say the line itself either:
 *     - the holding line plays while the ask_client_agent tool call is still
 *       pending; asking the model for speech then (generateReply) starts a
 *       second response that competes with the one awaiting the tool result;
 *     - the Realtime SDK drops a tool call that comes in the same response as
 *       filler speech (the reason take_message was removed and transfer_call
 *       is "tool first, announcement after", see agent.ts and
 *       src/agent-webhook.ts);
 *     - session.say on a Realtime session needs pre-rendered audio, i.e. a
 *       TTS engine, i.e. the third voice again.
 *   So on a realtime call the holding line is skipped: the caller hears the
 *   short wait, then the answer in the call's one voice.
 * - Any other value (a future provider, a typo): never the TTS. Skipping is
 *   the only choice that cannot add a second voice.
 */

import type { AudioFrame } from '@livekit/rtc-node';

import { stallLine } from './agent-webhook.js';
import { errorFactsText } from './error-facts.js';

export type HoldingLineCallKind = 'all_tts' | 'realtime';
export type HoldingLineMode = 'tts' | 'model' | 'skip';

/**
 * The decision, pure. `provider` is the realtime engine serving the call
 * (ignored for an all-TTS call: its voice is the TTS whatever the engine
 * transcribing it). 'model' is never returned today (see above).
 */
export function holdingLineMode(callKind: HoldingLineCallKind, provider: string): HoldingLineMode {
  void provider;
  if (callKind === 'all_tts') return 'tts';
  return 'skip';
}

interface HoldingTts {
  speak(text: string, options: { voice: string; language?: string; speed?: number }): Promise<ReadableStream<AudioFrame>>;
}

export interface HoldingLineDeps {
  callKind: HoldingLineCallKind;
  provider: string;
  getTts: () => HoldingTts | null;
  getLanguage: () => string;
  voice: string;
  speed?: number;
  /** Plays pre-rendered audio (session.say with { audio, addToChatCtx: false }). */
  say: (text: string, audio: ReadableStream<AudioFrame>) => void;
  isClosed: () => boolean;
  log?: (line: string) => void;
}

/**
 * The `startStall` of the ask_client_agent tool (tools/client-agent.ts):
 * returns a cancel function, or null when no holding line is spoken.
 */
export function makeHoldingLine(deps: HoldingLineDeps): () => (() => void) | null {
  const log = deps.log ?? ((l: string) => console.log(l));
  return () => {
    const mode = holdingLineMode(deps.callKind, deps.provider);
    if (mode !== 'tts') {
      // Ids only: the mode and the engine, never the caller's words.
      log(`[client_agent] holding line skipped: ${deps.callKind} call on ${deps.provider} (one voice per call)`);
      return null;
    }
    const tts = deps.getTts();
    if (!tts) {
      log('[client_agent] holding line skipped: no TTS engine');
      return null;
    }
    let cancelled = false;
    const language = deps.getLanguage();
    const line = stallLine(language);
    void tts
      .speak(line, { voice: deps.voice, language, ...(deps.speed ? { speed: deps.speed } : {}) })
      .then((audio) => {
        if (cancelled || deps.isClosed()) return;
        deps.say(line, audio);
      })
      .catch((e) => console.warn(`[client_agent] holding line failed: ${errorFactsText(e)}`));
    // The answer arrived: a line not started yet is never said; one already
    // playing finishes, and the model's answer, scheduled after it on the
    // same speech queue, follows it (no overlap, no cut-off line).
    return () => {
      cancelled = true;
    };
  };
}
