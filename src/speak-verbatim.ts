/**
 * Says a text WORD FOR WORD (the customer's agent owns the words: prices,
 * numbers, legal lines must not be rephrased by a generative model).
 *
 * - A TTS engine is configured: the text is synthesised and played with
 *   session.say (addToChatCtx: the model must know what was said in its
 *   name), waiting for the playout, capped at `playoutTimeoutMs`.
 * - No TTS engine (getTts() returns null), or the engine fails: the realtime
 *   model is asked to say the text exactly. A model that may paraphrase is
 *   better than a silent agent.
 *
 * Extracted from agent.ts unchanged, so the null-TTS fallback is testable
 * (the OpenAI text-to-speech driver was removed: with no ElevenLabs key the
 * engine is null and this fallback is the path).
 */
import type { AudioFrame } from '@livekit/rtc-node';

import { errorFactsText } from './error-facts.js';

export interface VerbatimTts {
  speak(
    text: string,
    options: { voice: string; language?: string; speed?: number },
  ): Promise<ReadableStream<AudioFrame>>;
}

export interface VerbatimSession {
  say(
    text: string,
    options: { audio: ReadableStream<AudioFrame>; addToChatCtx: boolean },
  ): { waitForPlayout(): Promise<unknown> };
  generateReply(options: { instructions: string }): unknown;
}

export interface SpeakVerbatimDeps {
  getTts: () => VerbatimTts | null;
  session: VerbatimSession;
  voice: string;
  language: string;
  speed?: number | undefined;
  playoutTimeoutMs?: number;
  warn?: (line: string) => void;
}

/** The instruction the realtime model gets when no TTS speaks the text. */
export function verbatimInstructions(text: string): string {
  return `Dis EXACTEMENT ceci, mot pour mot, sans rien ajouter ni reformuler :\n\n${text}`;
}

export function makeSpeakVerbatim(deps: SpeakVerbatimDeps): (text: string) => Promise<void> {
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  const timeoutMs = deps.playoutTimeoutMs ?? 30_000;
  return async (text: string): Promise<void> => {
    const tts = deps.getTts();
    if (tts) {
      try {
        const audio = await tts.speak(text, {
          voice: deps.voice,
          language: deps.language,
          ...(deps.speed ? { speed: deps.speed } : {}),
        });
        const handle = deps.session.say(text, { audio, addToChatCtx: true });
        await Promise.race([
          handle.waitForPlayout(),
          new Promise((r) => setTimeout(r, timeoutMs)),
        ]);
        return;
      } catch (err) {
        warn(`[tts] ${errorFactsText(err)} — repli sur le modèle`);
      }
    }
    await deps.session.generateReply({ instructions: verbatimInstructions(text) });
  };
}
