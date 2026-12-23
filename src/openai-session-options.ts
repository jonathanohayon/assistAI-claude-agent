/**
 * The options of an OpenAI realtime session, as agent.ts builds them, for a
 * given model. Moved out of agent.ts unchanged (the object literal and its
 * comments) so the session a call opens is unit-testable: the first session
 * of an OpenAI-served call and the session of a failover to OpenAI
 * (src/failover-openai-model.ts) both come from here.
 *
 * The voice-profile mapping is computed FOR THE MODEL THAT RUNS: the
 * reasoning default depends on the model (tamara-voice mapOpenAI), so a
 * failover on gpt-realtime-2.1 sends what a call started on 2.1 sends.
 */
import { engineConnOptions } from './start-deadline.js';
import { mapOpenAI, type MapContext, type VoiceProfile } from './voice-profile.js';

export interface OpenAISessionInput {
  apiKey: string;
  baseURL: string;
  /** The model the session runs. */
  model: string;
  modalities: ReadonlyArray<'audio' | 'text'>;
  voice: string;
  transcriptionModel: string;
  profile: VoiceProfile;
  /** The call's mapping context; its `model` is replaced by `model` above. */
  mapCtx: MapContext;
}

export function openaiSessionOptions(input: OpenAISessionInput) {
  const oaMapped = mapOpenAI(input.profile, { ...input.mapCtx, model: input.model });
  const reasoning = oaMapped.reasoning;
  return {
    apiKey: input.apiKey,
    baseURL: input.baseURL,
    model: input.model,
    modalities: [...input.modalities],
    voice: input.voice,
    // No temperature: OpenAI Realtime GA rejects it (constructor and
    // session.update alike: `Unknown parameter: 'session.temperature'`).
    speed: oaMapped.speed,
    ...(oaMapped.noiseReduction ? { inputAudioNoiseReduction: oaMapped.noiseReduction } : {}),
    // Lowest reasoning for latency, only on the admin-only gpt-realtime-2.1.
    ...(reasoning ? { reasoning } : {}),
    // maxResponseOutputTokens : SDK default = 'inf'. On a tenté un cap
    // 220 (tunable depuis admin) le 12/05/26 — ça coupait le greeting
    // mid-phrase. La longueur de réponse est désormais gouvernée
    // uniquement par le prompt (cf. INSTRUCTIONS "max 1-2 phrases").
    inputAudioTranscription: {
      model: input.transcriptionModel,
      // Language hint pour le STT — sinon le modèle invente chinois/coréen
      // dès qu'un mot n'est pas reconnu (observé en prod : audio hébreu
      // mal transcrit en "等一下", "啾啾", "Machalt", etc.). Le primaryLanguage
      // du tenant guide le STT — 'he', 'fr', 'en'. Le LLM continue à
      // détecter changes de langue à l'oreille, mais le transcript text
      // est correctement étiqueté.
      language: oaMapped.transcriptionLanguage as 'he' | 'fr' | 'en',
    },
    // inputAudioNoiseReduction RETIRÉ — ai-coustics Quail Voice
    // Focus 2.1 L (cf. inputOptions.noiseCancellation plus bas) gère
    // toute la noise reduction côté worker AVANT que l'audio atteigne
    // OpenAI. Double pass redondant + ajoutait ~5-10ms de latence
    // inutile + altérait parfois la queue de phonèmes déjà bien isolée.
    // Optims latence aggressives (cible : TTFA p50 ~550ms, p95 <1100ms) :
    // - threshold 0.75 : VAD très confiant, ignore plus de bruits courts
    // - silence_duration_ms 350 : l'agent répond ~130ms plus vite après
    //   la fin de phrase user (vs 480 avant).
    // - prefix_padding_ms 150 : moins de buffer avant détection.
    // - create_response: true : l'API génère la réponse directement à
    //   la fin du tour user, sans attendre un trigger explicite.
    // Turn detection from the voice profile (default = server_vad 0.75 / 150 / 350 ms).
    turnDetection: oaMapped.turnDetection as never,
    // Shorter attempts than the SDK's 10 s, the first one longer (src/start-deadline.ts).
    connOptions: engineConnOptions(),
  };
}
