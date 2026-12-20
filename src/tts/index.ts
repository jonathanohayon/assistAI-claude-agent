import { elevenLabsTts } from './elevenlabs.js';
import type { TtsEngine, TtsEngineFactory } from './types.js';

export * from './types.js';
export { PcmFrameQueue } from './pcm-queue.js';

/**
 * Sélection du moteur TTS.
 *
 * Un seul moteur sert toutes les langues d'un appel. `TTS_ENGINE` permet de
 * basculer pour comparer — c'est la seule façon honnête de trancher, comme
 * l'a montré l'écart entre les latences annoncées et les latences mesurées.
 *
 * Un moteur demandé mais non configuré ne fait pas échouer l'appel : on
 * retombe sur le premier moteur disponible en le disant dans les logs. Une
 * variable d'environnement oubliée ne doit pas rendre un agent muet.
 */

// Order = default preference. ElevenLabs is the only driver: the OpenAI
// text-to-speech driver was removed because every model it could call
// (tts-1, tts-1-hd, gpt-4o-mini-tts*) is shut down by OpenAI on 2027-01-06.
// With no ElevenLabs key, getTtsEngine() returns null and every caller
// already has its fallback: speakVerbatim lets the realtime model say the
// line (src/speak-verbatim.ts), the holding line is skipped
// (src/holding-line.ts).
const FACTORIES: TtsEngineFactory[] = [elevenLabsTts];

/** Engines that existed and were removed: asking for one warns, never crashes. */
const REMOVED_ENGINES: ReadonlySet<string> = new Set(['openai']);

/** The engine names this worker can build, in preference order (tests read it). */
export function ttsEngineNames(): string[] {
  return FACTORIES.map((f) => f.name);
}

let cached: TtsEngine | null = null;

export function getTtsEngine(): TtsEngine | null {
  if (cached) return cached;

  const wanted = process.env['TTS_ENGINE'];
  if (wanted) {
    const match = FACTORIES.find((f) => f.name === wanted);
    if (match?.available()) {
      cached = match.create();
      console.log(`[tts] moteur : ${cached.name}`);
      return cached;
    }
    if (REMOVED_ENGINES.has(wanted)) {
      console.warn(
        `[tts] TTS_ENGINE=${wanted}: this engine was removed (its models are retired); using the first configured engine, else the realtime model`,
      );
    } else {
      console.warn(
        `[tts] moteur « ${wanted} » demandé mais indisponible — repli sur le premier configuré`,
      );
    }
  }

  const fallback = FACTORIES.find((f) => f.available());
  if (!fallback) {
    console.warn('[tts] aucun moteur configuré');
    return null;
  }
  cached = fallback.create();
  console.log(`[tts] moteur : ${cached.name}`);
  return cached;
}

/** Pour les tests : oublie le moteur mémorisé. */
export function resetTtsEngine(): void {
  cached = null;
}
