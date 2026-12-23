/**
 * Types et interfaces partagées entre les modules du worker.
 *
 * À séparer en fichiers dédiés si le fichier dépasse ~150 lignes.
 */

/**
 * UserData attaché au JobContext LiveKit. On ne stocke rien actuellement
 * (Silero VAD retiré qui était la seule donnée portée). Le type générique
 * est conservé au cas où on en rajoute (state inter-tours partagé, etc.).
 */
export type ProcessUserData = Record<string, never>;

/**
 * Map plan × feature renvoyée par `/api/agent/config` (cf. lib/plan-features
 * côté web). Toutes les clés sont optionnelles ; on lit défensivement avec
 * `?? false` côté code worker pour éviter les "feature drop silencieux".
 */
export interface AgentFeatures {
  calendar?: boolean;
  crm?: boolean;
  whatsapp_confirm?: boolean;
  whatsapp_recap?: boolean;
}

/**
 * Config tenant complète résolue par /api/agent/config. Le payload fusionne :
 *   - agent_configs (DB per-tenant)  : persona, voix, modèle, etc.
 *   - app_settings (admin per-plan)  : directives système, fallbacks
 *   - plan_features (admin matrix)   : tools autorisés
 */
export interface FetchedConfig {
  /** System prompt assemblé (persona + admin blocks + language directive). */
  instructions: string;
  /** Phrase exacte à prononcer à l'ouverture, ou "" pour laisser le persona décider. */
  greetingInstructions: string;
  /**
   * Prénom de l'agent (facultatif, `agent_name` DB). Utilisé par le
   * fallback greeting pour éviter qu'un persona sans nom de centre
   * pousse le LLM à halluciner un nom fictif.
   */
  agentName: string;
  /**
   * Speech-to-speech engine chosen by an admin for this tenant ('openai'
   * when unset or when the web predates the field; 'openai_live' = OpenAI
   * GPT-Live, #671). See src/realtime-provider and src/engine-choice.
   */
  realtimeProvider?: 'openai' | 'gemini' | 'xai' | 'openai_live';
  /** Voice profile from the web (admin-only); resolved by src/voice-profile. */
  voiceProfile?: unknown;
  /**
   * Stored voice (contract v1 or v2) as the web serves it (`voiceConfig`).
   * Read only (src/voice-contract.ts): nothing on the call is built from it yet.
   * Absent when the web does not send it.
   */
  voiceConfig?: unknown;
  /** Loyalty v1: caller's visit history with this tenant (null = unknown). See src/client-profile. */
  clientProfile?: import('./client-profile.js').ClientProfile | null;
  /** Per-tenant call-transfer number (E.164, '' = none), web #152. */
  transferNumber?: string;
  /**
   * Template per-plan injecté quand `greetingInstructions` est vide.
   * Édité depuis `/admin` par l'admin. Placeholders : `{agent_name}`.
   * Si vide ET pas de greetingInstructions → pas d'override, persona seul.
   */
  greetingFallbackTemplate: string;
  /** Modèle OpenAI Realtime (ex. "gpt-realtime-2"). */
  model: string;
  /** Voix Realtime (ex. "marin", "coral"). */
  voice: string;
  /** Vitesse de lecture 0.5-1.5 (passée au constructor du model). */
  speed: number;
  /** Max output tokens — pas utilisé en prod (cap a cassé des greetings). */
  maxResponseTokens: number;
  /** Features actives pour ce plan. */
  features: AgentFeatures;
  /**
   * Mode BYO-agent : si présent, le cerveau vit chez le client. Le modèle
   * Realtime ne fait plus qu'écouter et parler, et chaque tour part vers ce
   * endpoint. Absent = comportement historique (le modèle répond lui-même).
   */
  agentWebhook?: { url: string; secret?: string };
  /**
   * T5 "Ask your agent": the customer's own agent, served by the web only
   * when the CLIENT_AGENT capability is active (already SSRF-checked there).
   * Parsed strictly by src/brain-mode.ts; invalid → absent. When present it
   * wins over `agentWebhook` (src/brain-mode.ts selectBrainPlan).
   */
  clientAgent?: ClientAgentConfig;
  /**
   * Connectors B3: opaque signed token served by the web on connector routes
   * only. Never parsed nor logged by the worker; echoed back unchanged in
   * /api/calls/end (src/client-agent-reach.ts connectorRouteField).
   */
  connectorRoute?: string;
  /**
   * Prise de commandes au téléphone activée (toggle "Commandes" de la tuile
   * CRM). Quand vrai, le worker enregistre le tool `record_order`. Défaut
   * false (opt-in). Absent du payload web ancien → traité comme false.
   */
  ordersEnabled?: boolean;
  /**
   * The business owner receives the end-of-call recap (WhatsApp or email).
   * Set only when the web served a literal true; absent = false: the agent
   * then never offers to pass a message on (src/owner-channel.ts).
   */
  hasOwnerChannel?: boolean;
  /**
   * The web can deliver the owner recap's "to check" line for this account
   * (same function as the recap sender). Kept only when served as a boolean;
   * absent → no key: a NOT_KNOWN write then falls back to hasOwnerChannel
   * (src/owner-channel.ts canPromiseOwnerRecap).
   */
  canDeliverOwnerRecap?: boolean;
  /**
   * A2b: the caller is the account's owner or a platform admin (web, inbound
   * payload). Set only when the web served a literal true; absent = false:
   * a provider refusal then plays the neutral message (src/refusal-message.ts).
   */
  callerIsAccountStaff?: boolean;
  /**
   * Slider 1-10 piloté depuis `/dashboard`. Mappé vers `enhancementLevel`
   * 0.1-1.0 du QVF 2.1 L à la création de la session.
   */
  noiseReductionLevel: number;
  /** Langue d'accueil (he/fr/en). Aussi utilisée comme language hint
   *  pour le STT input_audio_transcription. */
  primaryLanguage?: 'he' | 'fr' | 'en' | string;
  /**
   * EVERY language this call may use (the web's language rule of the call),
   * not only the main one. Absent = unknown: nothing is told to the engine.
   */
  callLanguages?: string[];
  /**
   * Template injecté en chatCtx au début de chaque appel. Contient des
   * placeholders runtime : `{date_fr}`, `{iso_date}`, `{time}`,
   * `{caller_hint_block}`. Édité depuis `/admin`. Vide → fallback ci-bas.
   */
  perCallContextTemplate?: string;
  /**
   * The account's IANA time zone (users.time_zone), served only when an admin
   * set one: absent → Asia/Jerusalem (src/per-call-context.ts
   * DEFAULT_TIME_ZONE). Kept only when Intl accepts it (timeZoneField).
   */
  timeZone?: string;
  /**
   * Données business structurées du tenant : identité + centres (avec
   * horaires hebdo) + soins/tarifs. Exposé via 5 tools fixes côté worker
   * (list_centres, get_centre_info, get_opening_hours, list_services,
   * find_service) — voir `tools/business.ts`.
   */
  business?: BusinessConfig;
  /**
   * The account's places for the booking tools (`calendarPlaces` in the
   * session config). Served by the web only for accounts with places,
   * behind its BOOKING_HOURS switch. Deliberately NOT `business`: the
   * business tools read `business` and stay off. Absent = no place.
   */
  calendarPlaces?: CalendarPlace[];
}

/** One place the booking tools can book at, with its weekly hours. */
export interface CalendarPlace {
  id: string;
  name: string;
  /** null: the web found this place's hours invalid (and alerted the
   *  admins); the place stays bookable by name, the web applies its
   *  no-place fallback for the slots. */
  hours: Record<BusinessWeekDay, { open: boolean; openTime: string; closeTime: string }> | null;
}

export type BusinessWeekDay =
  | 'mon'
  | 'tue'
  | 'wed'
  | 'thu'
  | 'fri'
  | 'sat'
  | 'sun';

export interface BusinessConfig {
  identity: { name: string; tagline: string; email: string };
  centres: Array<{
    id: string;
    name: string;
    address: string;
    hours: Record<
      BusinessWeekDay,
      { open: boolean; openTime: string; closeTime: string }
    >;
  }>;
  services: Array<{
    id: string;
    name: string;
    durationMinutes: number;
    priceILS: number;
    centreIds: string[] | 'all';
    description: string;
  }>;
  /** Texte libre optionnel — règles strictes centres/jours injectées dans
   *  le system prompt sous "Centers and Days Rules (STRICT)". */
  centresRules?: string;
}

/**
 * Un tour de conversation (user ou assistant). Stocké dans le tableau
 * `transcript[]` du worker, puis POSTé à `/api/calls/end` à la fin.
 */
export interface TranscriptEntry {
  role: 'user' | 'assistant';
  text: string;
}

/**
 * Source de la session — déterminée au début de l'appel via
 * `detectOrigin()`. Conditionne la résolution du tenant côté
 * /api/agent/config (?phone vs ?userId vs default).
 *
 *   - `sip`     : appel Twilio entrant, on lit `sip.trunkPhoneNumber`.
 *                 `channel` distingue PSTN (Twilio classique) et WhatsApp
 *                 (même chemin SIP, mais numéro composé préfixé `whatsapp:`).
 *                 `calledNumber` est toujours le numéro nu (préfixe retiré).
 *   - `web`     : LiveTest depuis le navigateur (Phase 2), userId via metadata
 *   - `unknown` : ni l'un ni l'autre — fallback default tenant
 */
export type CallChannel = 'pstn' | 'whatsapp';

export type SessionOrigin =
  | { kind: 'sip'; calledNumber: string; channel: CallChannel }
  | { kind: 'web'; userId: string }
  // Appel SORTANT de campagne — la metadata de dispatch porte
  // { source:'campaign', campaignId, contactId, userId }. La config runtime
  // vient de /api/agent/campaign-config et le recap part vers
  // /api/agent/campaign-result.
  | { kind: 'campaign'; campaignId: string; contactId: string; userId: string }
  // Test LIVE d'un agent sortant depuis le dashboard (navigateur). La metadata
  // de dispatch porte { source:'outbound_test', agentId, userId }. La config
  // vient de /api/agent/outbound-test-config (voix/persona/connaissance de
  // l'agent). Aucun recap (c'est un test).
  | { kind: 'outbound_test'; agentId: string; userId: string }
  // "Call me" (V7b): the tenant's receptionist calls its OWNER from the
  // dashboard. Dispatch/participant metadata { source:'call_me', userId },
  // room callme__<userId>__<ts>. Config = /api/agent/config?userId= (the
  // receptionist persona); no recap, no transfer (it's a test).
  | { kind: 'call_me'; userId: string }
  // The voice module's test microphone (src/voice-test.ts): detected ONLY from
  // the participant metadata the web sets inside our LiveKit access token
  // (verified by the LiveKit server at join, no HMAC) { source:'voice_test', userId,
  // connectorId?, profile?, maxSeconds? }. Runs as the tenant's web call; ends
  // with a marked test end (no recap, no transcript) and a 2-minute cap, or the
  // shorter `maxSeconds` the web minted (src/voice-test.ts). `profile` is opaque
  // (forwarded to the web's session-config, never interpreted here).
  | {
      kind: 'voice_test';
      userId: string;
      connectorId?: string;
      profile?: Record<string, unknown>;
      maxSeconds?: number;
      // Exactly 'reception' (a closed enum, src/voice-test.ts isVoiceTestScope):
      // the test runs with the account's own cap; forwarded to the web.
      scope?: 'reception';
    }
  | { kind: 'unknown' };

/** T5: who speaks for the customer's agent. */
export type ClientAgentMode = 'lead' | 'voice';

export interface ClientAgentConfig {
  /** https only. Never logged in full (host only). */
  url: string;
  /** HMAC key for X-Tamara-Signature. Never logged. */
  secret?: string;
  /**
   * 'lead': Tamara keeps her brain, the agent is the ask_client_agent tool.
   * 'voice': every caller turn goes to the agent, its answer is spoken verbatim.
   */
  mode: ClientAgentMode;
}
