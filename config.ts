// Realtime model defaults and the LiveKit dispatch name. No persona here:
// every persona comes from the tenant's config (/api/agent/config); the
// fallback when it can't be loaded is neutral (src/fallback-persona.ts).

import { resolveDefaultRealtimeModel } from './src/default-realtime-model.js';

/**
 * The default model's provenance (env / catalogue / legacy fallback), read by
 * agent.ts to log a degraded default once (src/default-realtime-model.ts).
 */
export const DEFAULT_REALTIME_MODEL = resolveDefaultRealtimeModel();

export const REALTIME_CONFIG = {
  // REALTIME_MODEL when set; otherwise tamara-voice's offered latest OpenAI
  // model (resolveOpenaiModel), never a model id typed here: OpenAI retires
  // ids on dated shutdowns and a literal default would outlive its model.
  model: DEFAULT_REALTIME_MODEL.model,
  voice: process.env['REALTIME_VOICE'] ?? 'marin',
  // gpt-realtime-whisper : modèle de transcription dédié au Realtime API
  // (meilleur multilingue HE/FR/EN que whisper-1, tuned pour faible latence
  // streaming). Override par REALTIME_TRANSCRIPTION_MODEL si OpenAI rename.
  transcriptionModel:
    process.env['REALTIME_TRANSCRIPTION_MODEL'] ?? 'gpt-realtime-whisper',
  apiBase: process.env['REALTIME_API_BASE'] ?? 'https://api.openai.com/v1',

  // 100% vocal — pas de canal texte côté sortie modèle
  modalities: ['audio'] as const,

  // Vitesse de parole (1.0 = naturel, 1.2 = un peu plus rapide pour latence)
  speed: 1.0,
} as const;
// Note : la longueur de réponse est contrôlée via le prompt du tenant (le SDK
// TS n'expose pas maxResponseOutputTokens publiquement).

// LiveKit dispatch name. Production inbound SIP is dispatched to
// 'appointment-agent'. A test worker (e.g. an SDK upgrade under test) MUST set
// AGENT_NAME to something else, otherwise it registers under the production
// name and LiveKit can hand it real customer calls.
export const AGENT_NAME = 'appointment-agent';

/** Read at registration time (after dotenv), not at import time. */
export function resolveAgentName(env: NodeJS.ProcessEnv = process.env): string {
  return env['AGENT_NAME']?.trim() || AGENT_NAME;
}
