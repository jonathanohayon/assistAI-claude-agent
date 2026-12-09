/**
 * Text and metadata of the `config_loaded` remote log.
 *
 * At that point of the call path only the account's config is known: the
 * voice is the voice COLUMN (an OpenAI voice name), before any engine mapping
 * or admin override. The voice the call really speaks is chosen later by
 * chooseSessionVoice (src/voice-resolution.ts) and logged on the
 * `[voice] provider=... voice=... source=...` line. This log therefore labels
 * the column value as such (`columnVoice`), so a Gemini / Grok call does not
 * read as speaking an OpenAI voice.
 *
 * Pure: reads cfg, never mutates it.
 */
export interface ConfigLoadedLog {
  message: string;
  metadata: { model: string; columnVoice: string };
}

export function configLoadedLog(cfg: { model: string; voice: string }): ConfigLoadedLog {
  return {
    message: `Config loaded: ${cfg.model} / column voice ${cfg.voice} (served voice: see the [voice] line)`,
    metadata: { model: cfg.model, columnVoice: cfg.voice },
  };
}
