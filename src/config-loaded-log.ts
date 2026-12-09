/**
 * Text and metadata of the `config_loaded` remote log.
 *
 * At that point of the call path only the account's config is known: the
 * model and the voice are the account's COLUMN values (an OpenAI model and an
 * OpenAI voice name), before the engine is chosen, before any engine mapping
 * and before any admin override. The engine, model and voice the call really
 * uses are decided later (resolveRealtimeProvider, engineModelFor,
 * chooseSessionVoice) and the served engine + voice are logged on the
 * `[voice] provider=... voice=... source=...` line. This log therefore labels
 * both values as column values (`columnModel`, `columnVoice`), so a Gemini /
 * Grok call does not read as running an OpenAI model or voice.
 *
 * Pure: reads cfg, never mutates it.
 */
export interface ConfigLoadedLog {
  message: string;
  metadata: { columnModel: string; columnVoice: string };
}

export function configLoadedLog(cfg: { model: string; voice: string }): ConfigLoadedLog {
  return {
    message: `Config loaded: column model ${cfg.model} / column voice ${cfg.voice} (served engine + voice: see the [voice] line)`,
    metadata: { columnModel: cfg.model, columnVoice: cfg.voice },
  };
}
