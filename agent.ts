// FIRST import, before anything that loads a logger: technical output keeps
// codes and counts only, here and in every job process (src/output-guard.ts).
import './src/output-guard.js';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';

// Single source of truth: load the project's .env.local from the repo root.
loadDotenv({
  path: resolve(dirname(fileURLToPath(import.meta.url)), '..', '.env.local'),
});

import {
  AutoSubscribe,
  type JobContext,
  WorkerOptions,
  cli,
  defineAgent,
  llm,
  voice,
} from '@livekit/agents';
import * as google from '@livekit/agents-plugin-google';
import * as openai from '@livekit/agents-plugin-openai';
import * as xai from '@livekit/agents-plugin-xai';
// 2026-05-15 : ai-coustics **Quail Voice Focus 2.1 L** comme NR unique.
// Modèle 20 MB, window 15ms, latence 30ms, optimisé CPU temps réel.
// Bench interne : -81% WER vs API Realtime standard sur 7 STT
// (AssemblyAI/Deepgram/Soniox/Mistral/Cartesia/Gladia/Speechmatics).
// ⚠️ ai-coustics avait été retiré le 10/05 pour saturation CPU sur
// l'ancien modèle. QVF 2.1 L est ≈4× plus léger — à monitorer post-deploy
// via logs "inference is slower than realtime". Si re-sature, fallback :
// model "quailVfS" (5.3 MB, même fenêtre 15ms).
import { audioEnhancement } from '@livekit/plugins-ai-coustics';
import { RoomEvent } from '@livekit/rtc-node';

import {
  DEFAULT_REALTIME_MODEL,
  REALTIME_CONFIG,
  resolveAgentName,
} from './config.js';
import { reportDefaultModelFallback } from './src/default-realtime-model.js';
import {
  callAgentWebhook,
  stallLine,
  type WebhookTurn,
} from './src/agent-webhook.js';
import { getTtsEngine } from './src/tts/index.js';
import { makeSpeakVerbatim } from './src/speak-verbatim.js';
import { makeHoldingLine } from './src/holding-line.js';
import { closeWithTimeout, createZombieWatch } from './src/realtime-shutdown.js';
import { withSessionHook } from './src/session-hook.js';
import { grokSpeedOption, grokTranscriptionOption, installGrokReplace } from './src/grok-native.js';
import { servedVoiceGender } from './src/voice-gender.js';
import type { ClosableSession } from './src/realtime-shutdown.js';
import {
  geminiLiveOptions,
  gptLiveOptions,
  grokOptions,
  providerLanguageWarning,
} from './src/realtime-provider.js';
import { buildFirstRealtimeModel, chooseRealtimeEngine, reportEngineChoice } from './src/engine-choice.js';
import type { RealtimeProvider } from './src/realtime-provider.js';
import { chooseSessionVoice, logSafe, logSessionVoice } from './src/voice-resolution.js';
import { callEndedEvent, callStartedEvent, connectPhasesEvent, originLabel } from './src/call-events.js';
import { configLoadedLog } from './src/config-loaded-log.js';
import { readStoredVoice } from './src/voice-contract.js';
import { reportUsage, usageCallId } from './src/usage-report.js';
import { errorFactsMetadata, errorFactsText } from './src/error-facts.js';
import { chatctxSnapshotMetadata } from './src/console-scrub.js';
import { classifyRealtimeError, createFatalGate, geminiErrorCode } from './src/realtime-errors.js';
import { fetchConfig, isFallbackConfig } from './src/config-fetcher.js';
import { callEndSkipped, callMeConfig } from './src/call-me.js';
import { canPromiseOwnerRecap, ownerChannelBlock, ownerChannelLogLine, ownerChannelServed } from './src/owner-channel.js';
import { makeUnconfirmedWrites, withUnconfirmedWrites, type UnconfirmedWrites } from './src/unconfirmed-writes.js';
import { ConfigRefusedError } from './src/config-refusal.js';
import { handleConfigRefusal } from './src/config-refusal-play.js';
import { deleteRoom } from './src/hangup.js';
import {
  END_CALL_HARD_CAP_MS,
  END_CALL_TRAILING_MS,
  SILENCE_GRACE_START_MS,
} from './src/constants.js';
import { describeOpenAiKey, resolveOpenAiKey } from './src/openai-key.js';
import { fetchOpenerPcm, pcmToFrameStream } from './src/greeting-player.js';
import { runPrerenderedOpenerStep } from './src/opener-gate.js';
import { logLangSniff, sniffLang } from './src/lang-sniff.js';
import { languageReminder } from './src/language-reminder.js';
import { createCallerLines, sameAsLast } from './src/caller-line-once.js';
import { createGptLiveTiming, installGptLiveTiming, wireGptLiveTiming } from './src/gpt-live-timing.js';
import { callerLanguageOf, callerSaidLogLine, createCallerTurnTracker, finalAfterLogLine } from './src/caller-turn.js';
import { createStallGate } from './src/stall-gate.js';
import { detectOrigin, sipFromOf, sipToOf } from './src/origin.js';
import { reportUnsuffixedSipRoom } from './src/sip-room-name.js';
import { roomInputOptions } from './src/text-input.js';
import { startHeartbeat } from './src/heartbeat.js';
import { buildPerCallContext, buildSessionInstructions, callTimeZone, withClosingLanguageRule } from './src/per-call-context.js';
import { clientProfileLine } from './src/client-profile.js';
import { findSipCallerIdentity, transferCall, transferEligible, transferToolFor } from './src/transfer.js';
import { makeTransferFlow } from './src/transfer-flow.js';
import {
  DEFAULT_VOICE_PROFILE,
  mapGemini,
  mapGrok,
  mapOpenAI,
  mapSession,
  profileInstructions,
  PROMPT_LANGUAGE,
  grokNative,
  resolveVoiceProfile,
} from './src/voice-profile.js';
import { callerNumber } from './src/phone.js';
import { postCallEnd, postCampaignResult, postVoiceTestEnd } from './src/post-call.js';
import { createTestAgentMessage } from './src/test-agent-message.js';
import { createTestEngineMessage } from './src/test-engine-message.js';
import {
  inboundTestEndOf,
  maxDurationReached,
  sendInboundCallEnd,
  sessionMaxDurationMs,
  splitVoiceTest,
} from './src/voice-test.js';
import {
  callEndExtras,
  clientAgentReachLogLine,
  createClientAgentReachTracker,
} from './src/client-agent-reach.js';
import { createCampaignProgressReporter } from './src/campaign-progress.js';
import { computeCallCostUsd } from './src/pricing.js';
import { probeRegionsInBackground } from './src/region-probe.js';
import { enterSession, remoteLog } from './src/remote-log.js';
import { createProviderRefusalReporter } from './src/provider-refusal.js';
import { createFailoverOpenaiModel } from './src/failover-openai-model.js';
import { GPTLiveModel } from '@livekit/agents/llm/openai_realtime/gpt_live_model';
import { greetingInstructionsText } from './src/greeting-instructions.js';
import {
  customerAgentOnly,
  gptLiveModelOptions,
  withLiveHandOver,
  gptLiveSeedsGreeting,
  initialAgentChatCtx,
  installGreetingOnce,
  withGptLiveRecap,
  type GreetingOnceState,
} from './src/gpt-live.js';
import { grokModelOptions } from './src/grok-connection.js';
import { installConnectGuard } from './src/connect-guard.js';
import { geminiModelOptions } from './src/gemini-live.js';
import { openaiSessionOptions } from './src/openai-session-options.js';
import { createRefusalMessage } from './src/refusal-message.js';
import { RESUME_INSTRUCTIONS, alreadyGreetedBlock, createAgentAudio, openingAfterFailover } from './src/agent-audio.js';
import { createClosingSentence, speaksClosingSentence, type ClosingKind } from './src/closing-sentence.js';
import { endingInstructions, endingText } from './src/ending-sentences.js';
import { createStartDeadline } from './src/start-deadline.js';
import { createStandby, withStandby } from './src/standby.js';
import { playPcmInRoom } from './src/refusal-playout.js';
import {
  createProviderFailover,
  fallbackAgentOptions,
  fallbackVoiceFor,
  installCloseGate,
  type ProviderFailover,
} from './src/provider-fallback.js';
import { logToolCall, END_CALL_REASONS, reasonToken } from './src/tool-log.js';
import { callIdFromRoomName, callIds, currentCallId } from './src/session-context.js';
import {
  callMetricsFields,
  createTurnMetricsTracker,
  latencyMetricsEnabled,
  logTurnLatencies,
  wireTurnMetrics,
} from './src/turn-metrics.js';
import { extractText, withoutSayTags } from './src/transcript.js';
import { installNeutralToolErrors } from './src/neutral-tool-errors.js';
import type {
  ProcessUserData,
  TranscriptEntry,
} from './src/types.js';
import { makeBusinessTools } from './tools/business.js';
import { makeCalendarTools } from './tools/calendar.js';
import { demoFallbackWarnings } from './src/demo-fallback-warning.js';
import { makeClientAgentTools } from './tools/client-agent.js';
import {
  clientAgentOpening,
  createVoiceTurnQueue,
  runClientAgentVoiceTurn,
  selectBrainPlan,
  urlHost,
  urlOrigin,
} from './src/brain-mode.js';
import { makeOrdersTools } from './tools/orders.js';
import { END_CALL_SPEC, TRANSFER_CALL_SPEC } from './tools/call-control.js';

export default defineAgent<ProcessUserData>({
  // Silero VAD désactivé : en Realtime mode, OpenAI gère server_vad pour
  // la détection de tour. Le Silero local servait uniquement à
  // l'interrupt detection. Sur le worker Railway, son inférence saturait
  // le CPU (logs "inference is slower than realtime delay=2800ms")
  // créant un backlog audio qui décalait TOUT le pipeline :
  //   - greeting 33s (au lieu de ~2s)
  //   - détection user speech/silence en retard de 3s
  //   - agent réagit aux mauvais moments
  // Les events OpenAI input_audio_buffer.speech_started / stopped
  // suffisent pour gérer l'interrupt côté agent SDK.
  prewarm: async () => {
    // Fail-fast : valider la clé API Realtime AVANT qu'un appel sonne.
    // Sans clé, chaque appel entrant crasherait au moment de construire le
    // RealtimeModel (client entend du silence puis raccroche). Throw ici =
    // le worker ne s'enregistre pas auprès de LiveKit → l'erreur est
    // visible au boot Railway, pas au premier appel. Le requireEnv per-call
    // dans entry() est conservé (belt & braces).
    console.log(describeOpenAiKey(resolveOpenAiKey()));

    // Probe région : mesure RTT réels depuis le container LK Cloud Agent
    // vers Twilio / LK SFU / OpenAI / Web. Loggé dans /dashboard/logs
    // sous l'event `infra_region_probe` pour corréler env INFRA_* vs réalité.
    // In the background: awaited, a web app that accepts and never answers held
    // it 5 s + 5 s, past the SDK's 10 s start limit, and no process could start.
    probeRegionsInBackground();
  },

  entry: async (ctx: JobContext<ProcessUserData>) => {
    // The job id + call id on every event from the first one (connect_phases):
    // the same job_id as the SDK's own lines (src/session-context.ts).
    enterSession(callIds(ctx.job));
    const apiKey = resolveOpenAiKey().key;

    // Phase timings — Date.now() pris à chaque transition pour identifier
    // exactement où le temps passe entre l'entry() et le moment où le
    // greeting commence à sortir. Inclus dans call_metrics à la fin.
    const phaseT0 = Date.now();
    let tConnectDone = 0;
    let tSipResolved = 0;
    let tConfigFetched = 0;
    let tSessionStarted = 0;

    // Instrumentation détaillée du connect — décompose les phases pour
    // identifier où passent les 400-600ms du `setupConnect`. Capture les
    // events Room qui fire pendant ctx.connect() : Connected (= signaling
    // + ICE + DTLS done), RoomSidChanged (= SFU node assigned us).
    const connectPhases: Record<string, number> = {};
    const markConnectPhase = (label: string) => {
      if (connectPhases[label] === undefined) {
        connectPhases[label] = Date.now() - phaseT0;
      }
    };
    ctx.room.once(RoomEvent.RoomSidChanged, () => markConnectPhase('roomSidAssigned'));
    ctx.room.once(RoomEvent.Connected, () => markConnectPhase('connectedEvent'));
    ctx.room.once(RoomEvent.Reconnecting, () => markConnectPhase('reconnecting'));
    await ctx.connect(undefined, AutoSubscribe.SUBSCRIBE_ALL);
    tConnectDone = Date.now();
    markConnectPhase('ctxConnectReturned');
    // Capture room metadata + participant list for diagnostics
    const roomSid = await ctx.room.getSid().catch(() => null);
    const roomDiag = {
      sid: roomSid,
      name: ctx.room.name,
      serverUrl: ctx.room.serverUrl ?? null,
      remoteParticipantCount: ctx.room.remoteParticipants.size,
    };
    {
      // Posted unchanged; the console mirror shows the call id, not the room name.
      const e = connectPhasesEvent(connectPhases, tConnectDone - phaseT0, roomDiag);
      void remoteLog('latency', 'connect_phases', e.message, 'info', e.metadata);
    }

    // Résout l'origine (SIP Twilio ou Web LiveTest) AVANT le fetch config.
    // Les attributes/metadata arrivent un beat après `connect()` — on
    // wait briefly. Réduit à 1.5s : sur les tests prod les attrs SIP
    // arrivent en <500ms. Au-delà de 1.5s on tombe sur 'unknown' →
    // fetchConfig fallback default-tenant.
    // A voice_test (test microphone, src/voice-test.ts) runs as the tenant's
    // web call: `origin` is never 'voice_test'; `voiceTest` marks the session
    // (marked test end, 2-minute cap). Any other origin passes unchanged.
    const { origin, voiceTest } = splitVoiceTest(await detectOrigin(ctx, 1_500));
    if (voiceTest) {
      console.log(`[voice_test] test microphone session${voiceTest.connectorId ? ' (connector)' : ''}`);
    }
    tSipResolved = Date.now();
    // Propage origin à tous les remoteLog suivants via AsyncLocalStorage —
    // permet à lib/logger.ts côté web de résoudre user_id même sur les
    // events qui ne portent pas de toNumber (config_loaded, auto_hangup,
    // realtime_server_error, call_ended, etc.) sans avoir à les passer
    // explicitement à chaque appel.
    // callId = hash of the LiveKit room name (unique per call; the raw name
    // embeds the caller's number): stamped on every web request and event
    // of this call (src/session-context.ts).
    enterSession({ origin, ...callIds(ctx.job, ctx.room.name) });
    // Inbound SIP: the call id is only safe while LiveKit adds its random
    // suffix to the room name; one admin event if the dispatch rule dropped
    // it (src/sip-room-name.ts). Never throws, never awaited.
    reportUnsuffixedSipRoom(origin, ctx.room.name, remoteLog);

    // Outbound campaign: report live call progress (ringing / answered /
    // ended) to the admin console from the callee's `sip.callStatus`.
    const campaignProgress =
      origin.kind === 'campaign'
        ? createCampaignProgressReporter({
            campaignId: origin.campaignId,
            contactId: origin.contactId,
          })
        : null;
    if (campaignProgress) {
      const isCallee = (p: { identity: string; attributes: Record<string, string> }) =>
        p.identity.startsWith('callee-') || 'sip.callStatus' in p.attributes;
      const feed = (p: { identity: string; attributes: Record<string, string> }) => {
        if (isCallee(p)) campaignProgress.onSipStatus(p.attributes['sip.callStatus']);
      };
      for (const [, p] of ctx.room.remoteParticipants) feed(p);
      ctx.room.on(RoomEvent.ParticipantConnected, feed);
      ctx.room.on(RoomEvent.ParticipantAttributesChanged, (_changed, p) => feed(p));
      ctx.room.on(RoomEvent.ParticipantDisconnected, (p) => {
        if (isCallee(p)) campaignProgress.ended();
      });
    }
    // fire-and-forget : ne jamais bloquer le chemin d'appel sur la télémétrie
    {
      // Posted unchanged; the console mirror shows the call id, not the room name.
      const e = callStartedEvent(origin, ctx.room.name);
      void remoteLog('agent', 'call_started', e.message, 'info', e.metadata);
    }

    let cfg: Awaited<ReturnType<typeof fetchConfig>>;
    try {
      // Caller (From) for the loyalty profile: SIP attrs are there once
      // detectOrigin resolved; withheld number → no profile.
      let caller = '';
      for (const [, p] of ctx.room.remoteParticipants) caller ||= sipFromOf(p);
      // A call-me: no transfer number, no recap promise (src/call-me.ts).
      cfg = callMeConfig(origin, await fetchConfig(origin, { caller, voiceTest }));
    } catch (e) {
      if (!(e instanceof ConfigRefusedError)) throw e;
      // The web refused this call (unknown number, trial over), or an
      // outbound call has no config: one error event, then drop the line.
      // An inbound trial_exhausted first plays the neutral recorded message
      // in the web's language (src/config-refusal-play.ts). Nothing else is
      // posted: no transcript, no recap, no minutes.
      // An outbound call dropped for lack of config (config_unavailable) must
      // not stay "in call" on the console. Idempotent.
      await handleConfigRefusal({
        reason: e.reason,
        language: e.language,
        outbound: origin.kind === 'campaign' || origin.kind === 'outbound_test',
        message: `Appel refusé (${e.reason}) — ${originLabel(origin)}`,
        metadata: { reason: e.reason, origin },
        play: (pcm) => playPcmInRoom(ctx.room, pcm, 'config-refusal-message'),
        hangup: async () => {
          campaignProgress?.ended();
          await deleteRoom(ctx.room.name ?? '');
        },
        remoteLog,
      });
      return;
    }

    // ── Mode BYO-agent ──────────────────────────────────────────────────
    // Quand le tenant a branché son propre agent, le modèle Realtime cesse
    // d'être le cerveau : il transcrit et il parle, et chaque tour part vers
    // le endpoint du client. Absent → comportement historique intact.
    // Brain selection (src/brain-mode.ts): T5c clientAgent ("lead" = tool,
    // "voice" = verbatim) wins over the legacy agentWebhook; no clientAgent →
    // exactly the previous selection.
    const { plan: brainPlan, overridesLegacyWebhook } = selectBrainPlan(cfg);
    // T5c "lead": same tool, pointed at clientAgent.url.
    const clientAgentLead = brainPlan.kind === 'tool' && brainPlan.source === 'client_agent';
    const toolEndpoint = brainPlan.kind === 'tool' ? brainPlan.endpoint : undefined;
    // Verbatim (create_response off): legacy webhook, or T5c "voice".
    const webhookMode = brainPlan.kind === 'verbatim';
    const agentWebhook = brainPlan.kind === 'verbatim' ? brainPlan.endpoint : undefined;
    const clientAgentVoice = brainPlan.kind === 'verbatim' && brainPlan.contract === 'client_agent';
    // Connectors B3: whether this call reached the T5c clientAgent, sent as
    // `clientAgentReached` in /api/calls/end (src/client-agent-reach.ts).
    // Only T5c lead/voice record into it: the legacy webhook never does, so
    // its payloads are unchanged.
    // Per-turn response times (src/turn-metrics.ts), t_ms from the room join.
    const turnMetrics = createTurnMetricsTracker({ callStartMs: tConnectDone || phaseT0, mode: brainPlan.kind });
    // GPT-Live: the steps between a question and its answer (src/gpt-live-timing.ts); empty on every other engine.
    const gptLiveTiming = createGptLiveTiming();
    const clientAgentReach = createClientAgentReachTracker({
      onAgentTiming: (timing) => {
        turnMetrics.agentAnswered(timing);
        gptLiveTiming.agentAnswered(timing);
      },
    });
    if (clientAgentLead) {
      console.log(`[client_agent] lead mode → ${urlHost(toolEndpoint!.url)}`);
    }
    if (clientAgentVoice) {
      console.log(`[client_agent] voice mode → ${urlHost(agentWebhook!.url)}`);
    } else if (webhookMode) {
      console.log(`[webhook_agent] mode actif → ${urlOrigin(agentWebhook!.url)}`);
    }
    if (overridesLegacyWebhook) {
      // Ids only: the hashed call id, never a url, a secret or the room name.
      console.warn('[client_agent] client_agent_overrides_legacy_webhook');
      void remoteLog(
        'agent',
        'client_agent_overrides_legacy_webhook',
        'clientAgent present: the legacy agentWebhook is ignored for this call',
        'warn',
        { callId: currentCallId() ?? '', mode: cfg.clientAgent?.mode ?? '' },
      );
    }
    tConfigFetched = Date.now();
    // fire-and-forget : ne jamais bloquer le chemin d'appel sur la télémétrie
    // The model and voice here are the account's column values; the served
    // engine + voice are the `[voice]` line logged once chooseSessionVoice
    // has run (below).
    const configLoaded = configLoadedLog(cfg);
    void remoteLog(
      'agent',
      'config_loaded',
      configLoaded.message,
      'info',
      configLoaded.metadata,
    );
    // Once per process: the default model fell back (catalogue resolver failed).
    reportDefaultModelFallback(DEFAULT_REALTIME_MODEL, remoteLog);

    // Accueil instantané : on lance le fetch de l'opener pré-généré DÈS
    // maintenant (en parallèle du reste du setup) pour qu'il soit prêt à
    // l'entrée de l'agent. SIP uniquement (l'endpoint route par numéro).
    // null si indispo → onEnter retombe sur l'accueil modèle.
    const dialedNumber =
      origin.kind === 'sip' ? origin.calledNumber : '';
    // creds APP_URL/INTERNAL_SECRET désormais injectés par src/web-api.ts
    // Neutral fallback (config not loaded): never the tenant's pre-rendered
    // opener — it would greet as a business the fallback knows nothing of.
    const openerPromise = dialedNumber && !isFallbackConfig(cfg)
      ? fetchOpenerPcm(dialedNumber).catch(() => null)
      : Promise.resolve(null);

    // ── OpenAI Realtime server-event timings ─────────────────────────────
    // En mode Realtime, le SDK LiveKit n'expose pas transcriptionDelay /
    // endOfUtteranceDelay (eou_metrics laissé à undefined — OpenAI gère STT
    // et turn detection en interne). On les calcule nous-mêmes depuis les
    // events serveur OpenAI :
    //   - input_audio_buffer.speech_stopped  → user finished speaking
    //   - conversation.item.input_audio_transcription.completed  → STT done
    //   - response.created  → agent starts generating
    //   - response.output_audio.delta (1er) → first audio token
    //
    // Du coup :
    //   transcriptionDelayMs = transcription.completed - speech_stopped
    //   endOfUtteranceDelayMs = response.created - speech_stopped
    //   firstAudioDelayMs = response.audio.delta[0] - response.created
    //
    // Important : declared BEFORE class LoggingRealtimeModel pour que le
    // closure capture les bonnes refs au moment du handler.
    const serverTranscriptionDelayMs: number[] = [];
    const serverEouDelayMs: number[] = [];
    const serverFirstAudioDelayMs: number[] = [];
    // 2 refs séparées : OpenAI envoie transcription.completed APRÈS
    // response.created (Whisper async). Un seul ref nullé à response.created
    // raterait transcription.completed. Un seul ref non-nullé risquerait la
    // race au prochain speech_stopped (turn N+1 overwrite avant turn N
    // transcription.completed arrive). Séparer = chaque event consomme sa
    // ref et la nulle, et speech_stopped les re-pose toutes les deux.
    let speechStoppedForEouMs: number | null = null;
    let speechStoppedForTransMs: number | null = null;
    let lastResponseCreatedAtMs: number | null = null;
    let firstAudioCapturedForResponse = false;

    // Generic OpenAI server-event listener : capture les timings clés pour
    // l'instrumentation latence, et log les errors serveur.
    // Captured ref to the active RealtimeSession, for custom ClientEvents.
    // Set by the withSessionHook callbacks (src/session-hook.ts).
    let capturedRtSession: ClosableSession | null = null;
    // Flags a Realtime WebSocket that outlives the job (src/realtime-shutdown).
    const zombieWatch = createZombieWatch();
    ctx.addShutdownCallback(async () => {
      const { lastEventAgoMs } = zombieWatch.markShutdown();
      startDeadline.stop();
      const result = await closeWithTimeout(capturedRtSession, 3_000);
      void remoteLog(
        'agent',
        'realtime_session_shutdown',
        `Realtime session at job shutdown: ${result} (last server event ${lastEventAgoMs ?? '?'} ms before)`,
        result === 'timeout' || result === 'error' ? 'warn' : 'info',
        { result, lastEventAgoMs },
      );
    });
    // B (src/provider-fallback.ts): set once the session exists.
    let failover: ProviderFailover | null = null;
    // What the caller heard, and whether the ENGINE itself spoke (src/agent-audio.ts).
    const agentAudio = createAgentAudio();
    // Bounds the wait for the engine's connection (src/start-deadline.ts).
    // A slow start: the second connection, and the one of the engine left (src/standby.ts).
    const standby = createStandby();
    const startDeadline = createStartDeadline({
      engineSpoke: agentAudio.engineSpoke,
      canMove: () => failover?.eligible() ?? false,
      standby,
      other: () => failover?.prepare() ?? null,
      wayBack: () => failover?.wayBack() ?? null,
      greeted: agentAudio.heard,
    });
    // A fatal error (each session has its own createFatalGate, src/realtime-errors):
    // the other engine takes the call at once, else a recorded sentence, then the
    // line closes. From a provider the fallback already replaced: nothing.
    const fatalClose = (provider: RealtimeProvider, reason: string, error: unknown): void => {
      if (failover) failover.onFatalError(provider, error);
      else void closeSession(reason);
    };

    const LoggingRealtimeModel = withSessionHook(withStandby(openai.realtime, 'openai', standby), (sess) => {
      capturedRtSession = sess;
      const fatalGate = createFatalGate();
      startDeadline.watch(sess, 'openai');
      // A connection closed again and again before the agent spoke → one
      // unrecoverable error → the failover (src/connect-guard.ts).
      installConnectGuard(sess, { engine: 'openai', hasAgentAudio: agentAudio.engineSpoke });
      sess.on('openai_server_event_received', (event: unknown) => {
        if (zombieWatch.onEvent()) {
          // The job is over but OpenAI is still talking to us: a surviving
          // WebSocket. Reported once; close it again.
          void remoteLog(
            'agent',
            'realtime_zombie_detected',
            'OpenAI Realtime event received after job shutdown — closing the session again',
            'error',
            { eventType: (event as { type?: string })?.type ?? null },
          );
          void closeWithTimeout(sess, 3_000);
        }
        const e = event as {
          type?: string;
          error?: { code?: string; message?: string; param?: string };
        };
        const now = Date.now();
        switch (e?.type) {
          case 'input_audio_buffer.speech_stopped':
            speechStoppedForEouMs = now;
            speechStoppedForTransMs = now;
            break;
          case 'conversation.item.input_audio_transcription.completed':
            if (speechStoppedForTransMs !== null) {
              const delta = now - speechStoppedForTransMs;
              if (delta >= 0) serverTranscriptionDelayMs.push(delta);
              speechStoppedForTransMs = null;
            }
            break;
          case 'response.created':
            if (speechStoppedForEouMs !== null) {
              const delta = now - speechStoppedForEouMs;
              if (delta >= 0) serverEouDelayMs.push(delta);
              speechStoppedForEouMs = null;
            }
            lastResponseCreatedAtMs = now;
            firstAudioCapturedForResponse = false;
            break;
          case 'response.output_audio.delta':
            // OpenAI envoie plusieurs deltas par réponse, on garde
            // uniquement le 1er pour mesurer la latence "time to first
            // audio chunk côté serveur".
            if (!firstAudioCapturedForResponse && lastResponseCreatedAtMs !== null) {
              const delta = now - lastResponseCreatedAtMs;
              if (delta >= 0) serverFirstAudioDelayMs.push(delta);
              firstAudioCapturedForResponse = true;
            }
            break;
          case 'error': {
            const errCode = e.error?.code ?? '';
            // Written: code, type, status, a known sentence (src/error-facts.ts).
            const facts = errorFactsText(e.error);
            const factsMetadata = { ...errorFactsMetadata(e.error), provider: 'openai' };
            const kind = classifyRealtimeError(errCode);
            if (kind === 'fatal') {
              // Non-retryable (bad key, no quota…): report once, end the
              // call. Repeats until teardown are dropped on purpose.
              if (fatalGate(errCode)) {
                console.error('[realtime_fatal_error]', 'openai', facts);
                void remoteLog(
                  'agent',
                  'realtime_fatal_error',
                  `OpenAI Realtime fatal (${errCode}) — call ended: ${facts}`,
                  'error',
                  { ...factsMetadata, code: errCode },
                );
                fatalClose('openai', `openai_fatal:${errCode}`, { message: e.error?.message, body: e.error });
              }
              break;
            }
            // Benign: cancel/response races between the SDK and OpenAI,
            // no runtime impact. Kept visible as warn, not error.
            if (kind === 'benign') {
              void remoteLog(
                'agent',
                'realtime_server_warning',
                `OpenAI bénin (${errCode}) : ${facts}`,
                'warn',
                factsMetadata,
              );
              break;
            }
            console.warn('[realtime_server_error]', 'openai', facts);
            void remoteLog(
              'agent',
              'realtime_server_error',
              `OpenAI Realtime error : ${facts}`,
              'error',
              factsMetadata,
            );
            break;
          }
        }
      });
    });

    // Engine: the tenant's admin-only setting (cfg.realtimeProvider), with
    // REALTIME_PROVIDER as a worker-staging override. BYO external-brain mode
    // stays on OpenAI (it relies on create_response). A provider without its
    // API key falls back to OpenAI, loudly, rather than a silent call.
    // Pure decision + its two loud lines: src/engine-choice.ts (unit-tested).
    const engineChoice = chooseRealtimeEngine({
      configProvider: cfg.realtimeProvider,
      env: process.env,
      webhookMode,
      primaryLanguage: cfg.primaryLanguage,
    });
    const requestedProvider: RealtimeProvider = engineChoice.requested;
    const missingKey = engineChoice.missingKey;
    let realtimeProvider: RealtimeProvider = engineChoice.provider;
    reportEngineChoice(engineChoice, remoteLog);
    const languageWarning = providerLanguageWarning(realtimeProvider, cfg.primaryLanguage);
    if (languageWarning) {
      void remoteLog('agent', 'provider_language_warning', languageWarning, 'warn', {
        provider: realtimeProvider,
        language: cfg.primaryLanguage,
      });
    }

    const grokMapped = mapGrok(resolveVoiceProfile(cfg.voiceProfile), {
      model: cfg.model,
      speed: cfg.speed,
      primaryLanguage: cfg.primaryLanguage,
      webhookMode,
    });
    // Grok Voice (xAI): OpenAI-compatible Realtime. Session captured for the
    // shutdown close (#14); its error events go through the same fatal gate.
    const LoggingGrokModel = withSessionHook(withStandby(xai.realtime, 'xai', standby), (sess) => {
      capturedRtSession = sess;
      const fatalGate = createFatalGate();
      startDeadline.watch(sess, 'xai');
      // Same reconnect loop as OpenAI's base session: same guard (src/connect-guard.ts).
      installConnectGuard(sess, { engine: 'xai', hasAgentAudio: agentAudio.engineSpoke });
      // xAI reasoning.effort (session.update; default "high"). plugin-xai
      // 1.9.5 to 1.12.0 does not send it, so we do, only when the profile says "none".
      // This update reaches the FIRST socket only: the same effort also rides on
      // the connection URL (grokModelOptions, src/grok-connection.ts), which every reconnect keeps.
      if (grokMapped.reasoningEffort) {
        sess.sendEvent({ type: 'session.update', session: { reasoning: { effort: grokMapped.reasoningEffort } } } as never);
      }
      // Pronunciations (xAI `replace`): at start and after every 20-min reconnect.
      installGrokReplace(sess as never, grokNativeFields.replace);
      sess.on('error', (ev: { error?: { code?: string; message?: string; body?: { code?: string } } }) => {
        const errCode = ev?.error?.code ?? ev?.error?.body?.code ?? '';
        if (errCode && fatalGate(errCode)) {
          const facts = errorFactsText(ev?.error);
          console.error('[realtime_fatal_error]', 'xai', errCode, facts);
          void remoteLog(
            'agent',
            'realtime_fatal_error',
            `Grok Voice fatal (${errCode}) — call ended: ${facts}`,
            'error',
            { ...errorFactsMetadata(ev?.error), code: errCode, provider: 'xai' },
          );
          fatalClose('xai', `xai_fatal:${errCode}`, ev?.error);
        }
      });
    });

    // GPT-Live: the seeded greeting goes out once per CALL, never again on a
    // reconnect (src/gpt-live.ts installGreetingOnce). No-op without a seed.
    const greetingOnce: GreetingOnceState = { greeted: false };
    const GreetOnceGPTLiveModel = withSessionHook(GPTLiveModel, (sess) => {
      installGreetingOnce(sess, greetingOnce);
      installGptLiveTiming(sess, gptLiveTiming);
      startDeadline.watch(sess, 'openai_live');
    });

    // Gemini Live: same capture of the session for the shutdown close (#14).
    // The OpenAI-only raw-event latency breakdown and the fatal-error gate
    // (#11) do not apply to it; TTFA and tokens still come from MetricsCollected.
    const LoggingGeminiModel = withSessionHook(google.realtime.RealtimeModel, (sess) => {
      capturedRtSession = sess;
      const fatalGate = createFatalGate();
      startDeadline.watch(sess, 'gemini');
      // Same fatal gate as OpenAI (#11): bad key / no billing / unknown
      // model ends the call once, loudly, instead of a silent line.
      sess.on('error', (ev: { error?: unknown }) => {
        const errCode = geminiErrorCode(ev?.error);
        if (errCode && fatalGate(errCode)) {
          const facts = errorFactsText(ev?.error);
          console.error('[realtime_fatal_error]', 'gemini', errCode, facts);
          void remoteLog(
            'agent',
            'realtime_fatal_error',
            `Gemini Live fatal (${errCode}) — call ended: ${facts}`,
            'error',
            { ...errorFactsMetadata(ev?.error), code: errCode, provider: 'gemini' },
          );
          fatalClose('gemini', `gemini_fatal:${errCode}`, ev?.error);
        }
      });
    });

    // Voice profile (admin-only): per-engine options. The default profile maps
    // to exactly the options used before (tests/voice-profile.test.ts).
    const profile = resolveVoiceProfile(cfg.voiceProfile);
    const mapCtx = {
      model: cfg.model,
      speed: cfg.speed,
      primaryLanguage: cfg.primaryLanguage,
      webhookMode,
      // v2 (tamara-voice 0.6.0): the holding sentence when a slow lookup tool is
      // registered (the same conditions as the tool maps below). Its gender is the
      // SERVED voice's, added per engine where the voice-profile block is built.
      slowTools: cfg.features.calendar !== false || cfg.ordersEnabled === true,
      // The language block is written in the PROMPT's language (VP Q10): our
      // prompts are French (PROMPT_LANGUAGE, as the web's), whatever the call's language.
      promptLanguage: PROMPT_LANGUAGE,
    };
    const oaMapped = mapOpenAI(profile, mapCtx);
    // Grok native fields (tamara-voice grokNative; wiring in src/grok-native.ts):
    // pronunciations → `replace`, key terms + call language → input transcription.
    // On Grok the prompt keeps only the pronunciations `replace` could not take.
    const grokNativeFields = grokNative(profile, mapCtx);
    const geminiMapped = mapGemini(profile, mapCtx);
    const sessionMapped = mapSession(profile);
    const reasoning = oaMapped.reasoning;
    // The engine that actually takes this call, with its real model id: on
    // every per-call event (Monitoring card, Finance, calls row).
    const engineModelFor = (p: RealtimeProvider): string =>
      p === 'gemini'
        ? geminiLiveOptions(cfg, process.env).model
        : p === 'xai'
          ? grokOptions(cfg, process.env).model
          : p === 'openai_live'
            ? gptLiveOptions(cfg, process.env).model
            : cfg.model;
    // Mutable: B's fallback (src/provider-fallback.ts) points it at the
    // provider that really served the call (cost, usage, call_ended).
    const engine: { provider: RealtimeProvider; model: string } = {
      provider: realtimeProvider,
      model: engineModelFor(realtimeProvider),
    };
    // The voice the session really speaks, with its source, logged as one
    // `[voice]` line after the provider log. Fail-open: today's voice on error.
    const sessionVoice = chooseSessionVoice(realtimeProvider, cfg, profile);
    // Stored voice contract (v1 / v2), read only: logged, never applied yet.
    // Fail-open: 0 when absent, unreadable or on any throw.
    const storedVoice = readStoredVoice(cfg.voiceConfig);
    // One builder for the first model and B's fallback model (same options,
    // the voice given by the caller). The OpenAI model is the call's own
    // (cfg.model) unless the caller names another (a failover, below).
    const buildOpenaiModel = (voiceName: string, openaiModel: string) =>
      new LoggingRealtimeModel(
        openaiSessionOptions({
          apiKey,
          baseURL: REALTIME_CONFIG.apiBase,
          model: openaiModel,
          modalities: REALTIME_CONFIG.modalities,
          voice: voiceName,
          transcriptionModel: REALTIME_CONFIG.transcriptionModel,
          profile,
          mapCtx,
        }),
      );
    const buildRealtimeModel = (rtProvider: RealtimeProvider, voiceName: string, openaiModel: string = cfg.model) => rtProvider === 'openai_live'
      ? // #671: GPT-Live, the tools through the backend Responses model (delegation 'responses');
        // its business rules = the account's instructions. `voiceName` is already GPT-Live's
        // (resolveSessionVoice). May THROW (no key / bad options): the caller falls back (rtModel below).
        new GreetOnceGPTLiveModel(gptLiveModelOptions(cfg, voiceName, process.env))
      : rtProvider === 'gemini'
      ? new LoggingGeminiModel(geminiModelOptions(geminiLiveOptions(cfg, process.env), geminiMapped, voiceName))
      : rtProvider === 'xai'
        ? new LoggingGrokModel({
            ...grokModelOptions(grokOptions(cfg, process.env), grokMapped, voiceName),
            // v2: key terms + call language (src/grok-native.ts) and the native speed (none at the middle stop).
            ...grokTranscriptionOption(grokNativeFields),
            ...grokSpeedOption(grokMapped.speed),
          })
        : buildOpenaiModel(voiceName, openaiModel);
    // #671 fail open: a GPT-Live model that can't be built → OpenAI on the failover's model (2.1),
    // the call's provider + records follow, one log line. Every other engine: as before.
    // The voice this session speaks (the voice-profile block's gender).
    const firstModel = buildFirstRealtimeModel({
      provider: realtimeProvider,
      voice: sessionVoice.voice,
      build: () => buildRealtimeModel(realtimeProvider, sessionVoice.voice),
      failoverOpenaiModel: () => createFailoverOpenaiModel({ storedModel: cfg.model, engineModelFor, remoteLog }).openaiModel(),
      // The account's own OpenAI voice (the GPT-Live one may not exist on OpenAI).
      openaiVoice: fallbackVoiceFor('openai', cfg.voice),
      buildOpenai: buildOpenaiModel,
      remoteLog,
    });
    const rtModel = firstModel.model;
    let servedVoice = firstModel.voice;
    /** The same model again, for a call that comes back to its first engine. */
    const rebuildFirstModel = () => buildRealtimeModel(firstModel.provider, firstModel.voice, firstModel.failedOver?.openaiModel);
    if (firstModel.failedOver) {
      realtimeProvider = 'openai';
      engine.provider = 'openai';
      engine.model = firstModel.failedOver.openaiModel;
    }

    void remoteLog(
      'agent',
      'realtime_provider',
      `Realtime provider: ${realtimeProvider} · reasoning ${realtimeProvider === 'openai' ? (reasoning?.effort ?? 'none') : 'n/a'}`,
      'info',
      {
        provider: realtimeProvider,
        model: engine.model,
        engine,
        ...(missingKey ? { fallbackFrom: requestedProvider } : {}),
        // The effort actually sent to OpenAI ('none' = no reasoning param).
        reasoning: realtimeProvider === 'openai' ? (reasoning?.effort ?? 'none') : 'n/a',
        // Stored voice contract version the worker read (0 = absent / unreadable).
        voiceContract: storedVoice.version,
        // Voice-profile settings that differ from the default (names + values),
        // so a call proves which profile it ran with.
        voiceProfile: Object.fromEntries(
          Object.entries(profile).filter(
            ([k, v]) => JSON.stringify(v) !== JSON.stringify(DEFAULT_VOICE_PROFILE[k as keyof typeof DEFAULT_VOICE_PROFILE]),
          ),
        ),
      },
    );
    logSessionVoice(sessionVoice.logLine);

    const session = new voice.AgentSession({
      // Pas de VAD local (Silero retiré car saturait le CPU du worker).
      // OpenAI server_vad gère la détection de tour côté serveur.
      llm: rtModel,
      // Interruption settings from the voice profile; SDK defaults otherwise.
      ...(sessionMapped.interruption ? { turnHandling: { interruption: sessionMapped.interruption } } : {}),
    });

    // A realtime provider refusing the key (no credits, team blocked, bad key,
    // rate limit) gets ONE named line + a `realtime_provider_refused` event on
    // the account's call log. Log only: the call ends exactly as before.
    //
    // A2a: when the provider error is UNRECOVERABLE (the session closes) and
    // comes BEFORE the agent produced any audio, the
    // caller hears a short pre-recorded "temporarily unavailable" message
    // (assets/refusal/), then the line closes. Mid-conversation: a recorded
    // "a technical problem is ending this call". At most once, and the line
    // always closes (src/refusal-message.ts). A2b: the account's owner or an
    // admin (web's callerIsAccountStaff) hears why instead, before any audio.
    session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
      if ((ev as { newState?: string }).newState === 'speaking') agentAudio.speaking();
      // The engine is heard: the other connection is closed.
      if (agentAudio.engineSpoke()) standby.spoke(engine.provider);
    });
    // An owner's mic test only: the page is told which engine speaks
    // (src/test-engine-message.ts). A no-op on every other session.
    const tellTestEngine = createTestEngineMessage({
      voiceTest,
      webhookMode,
      configProvider: cfg.realtimeProvider,
      engine: () => engine.provider,
      publish: (payload) => ctx.room.localParticipant?.publishData(payload, { reliable: true }),
    });
    session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
      if ((ev as { newState?: string }).newState === 'speaking') tellTestEngine();
    });
    // Same test, same channel: how many questions the customer's agent answered
    // or not (src/test-agent-message.ts). The questions record on
    // `questionReach`; the opening line keeps `clientAgentReach` (not a question).
    const testAgentMessage = createTestAgentMessage({
      voiceTest,
      legacyWebhook: webhookMode && !clientAgentVoice,
      publish: (payload) => ctx.room.localParticipant?.publishData(payload, { reliable: true }),
    });
    const questionReach = testAgentMessage.watch(clientAgentReach);
    session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
      if ((ev as { newState?: string }).newState === 'speaking') testAgentMessage.spoke();
    });
    const makeRefusalMessage = (provider: RealtimeProvider) =>
      createRefusalMessage({
        provider,
        primaryLanguage: cfg.primaryLanguage,
        // A2b: the account's owner / an admin hears WHY (owner variant).
        callerIsAccountStaff: cfg.callerIsAccountStaff,
        hasAgentAudio: agentAudio.heard,
        callLanguage: () => callerLanguage(),
        nothingToSay: () => closing || endCall === 'said' || ctx.room.remoteParticipants.size === 0,
        // A transfer under way does not need the engine: let it finish first.
        transferInFlight: () =>
          transferPending() || transferFlow.state().ok === true
            ? transferFlow.background().then(() => transferFlow.state().ok === true)
            : null,
        play: (pcm) => {
          // After a fatal error flagged recoverable the session still runs:
          // nothing it is playing (our greeting included) covers the message.
          try {
            session.interrupt({ force: true });
          } catch {
            // already closed
          }
          return playPcmInRoom(ctx.room, pcm);
        },
        hangup: () => closeSession('provider_refused_message'),
        remoteLog,
      });
    // B: an unrecoverable refusal before the agent spoke retries ONCE on the
    // other configured provider (src/provider-fallback.ts) on this same
    // AgentSession; the close gate keeps the SDK from closing the session on
    // that one error. #67's report and #68 / #69's message are run by the
    // failover: the message names the provider that refused last.
    const closeGateInstalled = installCloseGate(session, (e) => failover?.shouldDropError(e) ?? false);
    if (!closeGateInstalled) {
      console.warn('[realtime] close gate unavailable (SDK internals changed): no provider fallback on this call');
    }
    // The model a failover session runs and the call's records then name.
    const failoverModel = createFailoverOpenaiModel({ storedModel: cfg.model, engineModelFor, remoteLog });
    const firstEngineModel = engine.model;
    failover = createProviderFailover({
      initialProvider: realtimeProvider,
      initialModel: rtModel as unknown,
      webhookMode,
      gateInstalled: closeGateInstalled,
      hasAgentAudio: agentAudio.engineSpoke,
      // The fallback voice onto OpenAI: the account's (fallbackVoiceFor, the build-fail path's rule too).
      accountVoice: cfg.voice,
      // A failover to OpenAI runs tamara-voice's OpenAI model rule, not the
      // stored legacy default (src/failover-openai-model.ts).
      buildModel: (provider, voiceName) =>
        buildRealtimeModel(provider, voiceName, provider === 'openai' ? failoverModel.openaiModel() : undefined) as unknown,
      buildFirstModel: () => rebuildFirstModel() as unknown,
      mayMove: startDeadline.mayMove,
      standby,
      swapModel: (model, provider, back) => {
        const swap = () => {
          // The engine has not spoken: cancel the failed provider's pending
          // greeting so the old activity drains at once, then hand over. The
          // pre-rendered greeting is not the engine's: it plays to its end.
          if (!agentAudio.openerPlaying()) {
            try {
              const pending = session.interrupt({ force: true }) as unknown as { await?: Promise<unknown> };
              void pending?.await?.catch(() => {});
            } catch {
              // nothing to interrupt
            }
          }
          session.updateAgent(fallbackAgent(model as typeof rtModel, provider, back));
        };
        // Before session.start() has returned, updateAgent would not start the
        // new agent (AgentSession.updateAgent returns early): done right after.
        if (sessionReadyAtMs === null) pendingSwap = swap;
        else swap();
        engine.provider = provider;
        engine.model = back ? firstEngineModel : failoverModel.engineModel(provider);
        logSessionVoice(
          back
            ? `[voice] provider=${provider} voice=${logSafe(servedVoice)} source=first_engine`
            : `[voice] provider=${provider} voice=${logSafe(fallbackVoiceFor(provider, cfg.voice))} source=fallback`,
        );
      },
      makeRefusalMessage,
      makeRefusalReporter: (provider) => createProviderRefusalReporter({ provider, remoteLog }),
      remoteLog,
    });
    const activeFailover = failover;
    session.on(voice.AgentSessionEventTypes.Error, (ev) => {
      // #67's log (may report a recoverable 429 too), A2b's credits memory,
      // then B's fallback or #68's message + hangup, ONLY when the session is
      // closing (unrecoverable): a recoverable refusal may still recover.
      activeFailover.onSessionError(ev);
    });

    // ── Transcript capture ──────────────────────────────────────────────
    const transcript: TranscriptEntry[] = [];
    /**
     * T5c: the caller's language for the customer's agent (Hebrew sniffed,
     * else the tenant's). The one source for "lead" and "voice".
     */
    const callerLanguage = (): string =>
      callerLanguageOf([...transcript].reverse().find((t) => t.role === 'user')?.text, cfg.primaryLanguage);
    // THE one predicate for any promise to pass a message on (transfer, the
    // per-call block, the [owner-channel] line): canDeliverOwnerRecap when
    // served, else hasOwnerChannel; never true by default.
    const promiseOwnerRecap = canPromiseOwnerRecap(cfg.canDeliverOwnerRecap, cfg.hasOwnerChannel);
    /** T5c "lead": the caller's last final transcript, awaited when still in flight. */
    const callerTurns = createCallerTurnTracker({
      // Lead calls only: the late final of a turn the tool did not wait for.
      // Numbers only, never the caller's words.
      ...(clientAgentLead ? { onLateFinal: (ms: number, turn: number) => console.log(finalAfterLogLine(ms, turn)) } : {}),
      // GPT-Live's plugin gives a turn's text before its end (src/caller-turn.ts).
      finalBeforeStop: () => engine.provider === 'openai_live',
    });
    /** T5c: the session is closed or closing; a finishing turn says nothing. */
    let voiceSessionClosed = false;
    const isSessionClosed = (): boolean =>
      voiceSessionClosed || (session as unknown as { _closing?: boolean })._closing === true;
    // État du mode BYO-agent : un tour à la fois, numérotés pour les logs.
    let webhookTurnInFlight = false;
    let webhookTurnId = 0;

    /**
     * Prononce un texte **mot pour mot**.
     *
     * En BYO, les mots appartiennent au client : les faire passer par le
     * modèle (« dis exactement ceci ») le laisse libre de reformuler, et les
     * reformulations tombent là où c'est inacceptable — prix, numéros,
     * mentions légales. Un TTS n'a pas cette latitude.
     *
     * Repli sur le modèle si aucun moteur n'est configuré : un agent qui
     * paraphrase reste préférable à un agent muet (src/speak-verbatim.ts).
     */
    const speakVerbatim = makeSpeakVerbatim({
      getTts: getTtsEngine,
      session,
      voice: cfg.voice,
      language: cfg.primaryLanguage ?? 'fr',
      speed: cfg.speed,
    });

    /**
     * T5c "voice": every caller turn goes to the customer's agent through
     * this queue (src/brain-mode.ts createVoiceTurnQueue): never two requests
     * in flight, and a turn said while one is in flight (e.g. "Au revoir.")
     * is sent right after it instead of being dropped. History is read when
     * the turn is actually sent, so it includes every turn said meanwhile.
     */
    const voiceStallGate = createStallGate();
    const clientAgentVoiceQueue =
      clientAgentVoice && agentWebhook
        ? createVoiceTurnQueue((callerSaid, turnId, turn) =>
            runClientAgentVoiceTurn({
              endpoint: agentWebhook,
              callId: currentCallId() ?? callIdFromRoomName(ctx.room.name ?? 'call'),
              turnId,
              language: callerLanguage(),
              callerSaid,
              history: transcript.map((entry) => ({
                role: entry.role === 'assistant' ? ('agent' as const) : ('user' as const),
                text: entry.text,
              })),
              speak: speakVerbatim,
              stallGate: voiceStallGate,
              isStale: turn.isStale,
              isClosed: isSessionClosed,
              reach: questionReach,
              onHolding: () => turnMetrics.fillerStarted(),
              onAnswer: (startedAt) => turnMetrics.answerReady(startedAt),
            }),
          )
        : null;
    session.once(voice.AgentSessionEventTypes.Close, (ev) => {
      voiceSessionClosed = true;
      clientAgentVoiceQueue?.stop();
      // The SDK gave the session up on an error: it never closes the ROOM, so
      // the caller would stay on an open silent line. No-op when the error path
      // above already took care of it.
      if ((ev as { reason?: string }).reason === 'error' && !closing) void activeFailover.lineLost();
    });
    // The caller stopped speaking: its final transcript is on its way.
    session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
      if ((ev as { oldState?: string }).oldState === 'speaking') callerTurns.speechEnded();
    });
    // Turn metrics: speech_stopped opens a turn, the next 'speaking' closes
    // its reply_ms (src/turn-metrics.ts). The tracker never throws.
    wireTurnMetrics(session, turnMetrics);
    wireGptLiveTiming(session, gptLiveTiming);
    let fromNumber = '';
    let toNumber = origin.kind === 'sip' ? origin.calledNumber : '';
    let recapSent = false;
    // This call's NOT_KNOWN writes. Set when the tools are built (further
    // down); read LAZILY by triggerRecap, so a call that ends before the
    // tools exist sends today's payload.
    let unconfirmedWrites: UnconfirmedWrites | undefined;

    /**
     * Capture les numéros SIP (From/To) depuis les attributes d'un
     * participant remote et met à jour `fromNumber`/`toNumber`.
     *
     * Contrat :
     *   - Synchrone, n'await rien, ne throw jamais (lecture d'attributes).
     *   - Idempotent : ré-appelable à chaque event participant ; n'écrase
     *     une valeur déjà capturée QUE si l'attribute est présent (un
     *     event tardif sans attrs ne vide pas un numéro déjà résolu).
     *   - Safe à appeler à tout moment après `ctx.connect()` — branché sur
     *     ParticipantConnected + ParticipantAttributesChanged car les
     *     attrs SIP arrivent souvent APRÈS la connexion (race Twilio).
     */
    const captureNumbers = (p: {
      attributes: Record<string, string>;
      identity: string;
    }) => {
      const f = sipFromOf(p);
      const t = sipToOf(p);
      if (f) fromNumber = f;
      // t.calledNumber = numéro nu (préfixe `whatsapp:` retiré) — cohérent
      // avec l'init depuis origin.calledNumber et avec ce qu'on POST à
      // /api/calls/end (jamais le préfixe whatsapp:).
      // "Call me": the leg's trunk number is OUR caller id, not a dialled
      // tenant line — never route tools by it (cross-tenant risk); they use
      // the userId instead.
      if (t.raw && origin.kind !== 'call_me') toNumber = t.calledNumber;
    };
    for (const [, p] of ctx.room.remoteParticipants) captureNumbers(p);
    ctx.room.on(RoomEvent.ParticipantConnected, (p) => captureNumbers(p));
    ctx.room.on(RoomEvent.ParticipantAttributesChanged, (_changed, p) => {
      captureNumbers(p);
    });

    /**
     * Publie un tour de transcript sur le data channel de la room pour que
     * la UI navigateur (LiveTest entrant / test live d'agent sortant)
     * affiche la transcription en temps réel. Encodage JSON utf-8 simple.
     *
     * Contrat :
     *   - No-op pour les origines non-web (SIP/campagne : Twilio n'écoute
     *     pas le data channel).
     *   - Best-effort, ne throw jamais (publishData wrappé try/catch) et
     *     n'await rien — `publishData` est fire-and-forget côté SDK.
     *   - Safe à appeler à tout moment, y compris pendant la fermeture
     *     (un publish raté est juste warn en console).
     */
    const publishWebTranscript = (entry: TranscriptEntry) => {
      // Web (LiveTest entrant) ET test live d'agent sortant : la UI navigateur
      // affiche la transcription via le data channel.
      if (origin.kind !== 'web' && origin.kind !== 'outbound_test') return;
      try {
        const payload = new TextEncoder().encode(
          JSON.stringify({ type: 'transcript', ...entry }),
        );
        // reliable = true : l'utilisateur préfère un texte qui arrive un
        // peu plus tard plutôt que des bouts perdus.
        ctx.room.localParticipant?.publishData(payload, { reliable: true });
      } catch (err) {
        console.warn('[web_transcript] publish failed:', (err as Error).message);
      }
    };

    const callerLines = createCallerLines();
    // Belt & braces: realtime models commit final user turns via
    // ConversationItemAdded too, but UserInputTranscribed is the canonical
    // STT-style event. Keep both, dedupe by skipping empty text.
    session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (ev) => {
      if (!ev.isFinal) {
        // T5c "lead": the caller's words so far, used when the tool runs
        // before this turn's final transcript (src/caller-turn.ts).
        // A finished sentence Grok sends again is not the caller's new words.
        if (callerLines.alreadyFinal(ev.itemId, (ev.transcript ?? '').trim())) return;
        callerTurns.interimTranscript(ev.transcript ?? '', ev.itemId);
        return;
      }
      const text = (ev.transcript ?? '').trim();
      // Grok can finalise the same item again after it spoke: not a new turn, so
      // neither tracker below may see it (a tool waiting for the next question
      // would be released with the previous one).
      if (text && callerLines.repeated(ev.itemId, text)) return;
      // Before the empty check: an empty final transcript ends the turn too.
      callerTurns.finalTranscript(text, ev.itemId);
      // Turn metrics: an empty caller turn is never blamed on the agent.
      turnMetrics.callerFinalTranscript(text);
      if (!text) return;
      const entry: TranscriptEntry = { role: 'user', text };
      transcript.push(entry);
      publishWebTranscript(entry);
      // Sniff charset cheap : log le script dominant pour vérifier après
      // coup que les tours hébreux sont transcrits en hébreu, pas en
      // charabia français (whisper-1 faisait ça). Unifié (2026-06) sur la
      // variante STRICTE de src/lang-sniff.ts — même fonction que le
      // language-enforcement de onUserTurnCompleted.
      logLangSniff(text);

      // ── BYO-agent : le tour part chez le client ───────────────────────
      // Volontairement pas un tool Realtime : le SDK laisse tomber un tool
      // call quand le modèle y mêle de l'audio de remplissage. On appelle
      // hors du flux vocal, puis on fait prononcer la réponse.
      if (!webhookMode || !agentWebhook) return;

      if (clientAgentVoiceQueue) {
        // T5c "voice": one request in flight at a time, and a turn that
        // arrives meanwhile is sent right after, not dropped (the newest
        // pending turn wins, see createVoiceTurnQueue).
        clientAgentVoiceQueue.submit(text);
        return;
      }

      if (webhookTurnInFlight) {
        // L'appelant a enchaîné avant qu'on ait répondu. On ignore le tour
        // précédent plutôt que d'empiler deux réponses qui se parleraient
        // dessus.
        console.warn('[webhook_agent] tour ignoré : requête déjà en vol');
        return;
      }
      webhookTurnInFlight = true;
      webhookTurnId += 1;
      const turnId = webhookTurnId;

      const webhookStartedAt = Date.now();
      void (async () => {
        // Filet anti-silence : si le client dépasse ~700 ms, on meuble. Un
        // blanc au téléphone est indistinguable d'une ligne coupée.
        const stallTimer = setTimeout(() => {
          // La phrase d'attente ne doit jamais bloquer : on ne l'attend pas.
          turnMetrics.fillerStarted();
          void speakVerbatim(stallLine(cfg.primaryLanguage ?? 'fr')).catch(
            () => {
              /* jamais bloquant */
            },
          );
        }, 700);

        try {
          const history: WebhookTurn[] = transcript.map((entry) => ({
            role: entry.role === 'assistant' ? 'agent' : 'user',
            text: entry.text,
          }));

          const result = await callAgentWebhook(agentWebhook, {
            roomName: ctx.room.name ?? 'call',
            turnId,
            language: cfg.primaryLanguage ?? 'fr',
            transcript: text,
            history,
          });
          clearTimeout(stallTimer);

          console.log(
            `[webhook_agent] turn ${turnId} → ${result.reply ? 'ok' : result.failure} in ${result.elapsedMs}ms`,
          );

          if (result.reply) {
            turnMetrics.answerReady(webhookStartedAt);
            await speakVerbatim(result.reply);
            return;
          }

          void remoteLog(
            'agent',
            'webhook_agent_turn_failed',
            `Agent client injoignable ou hors contrat (${result.failure}, ${result.elapsedMs}ms)`,
            'warn',
            { turnId, failure: result.failure, status: result.status },
          );
          await speakVerbatim(stallLine(cfg.primaryLanguage ?? 'fr'));
        } catch (err) {
          clearTimeout(stallTimer);
          console.warn(
            `[webhook_agent] tour ${turnId} en erreur : ${(err as Error).message}`,
          );
        } finally {
          webhookTurnInFlight = false;
        }
      })();
    });

    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      const item = ev.item as {
        id?: string;
        type?: string;
        role?: string;
        content?: unknown;
      };
      if (item?.type !== 'message') return;
      if (item.role !== 'assistant' && item.role !== 'user') return;
      const said = extractText(item.content);
      const text = item.role === 'assistant' ? withoutSayTags(said) : said;
      if (!text) return;
      // Dedupe vs the parallel UserInputTranscribed stream.
      if (sameAsLast(transcript, item.role, text)) return;
      // A copy that arrives after the agent's line (src/caller-line-once.ts).
      if (item.role === 'user' && callerLines.repeated(item.id, text)) return;
      const entry: TranscriptEntry = {
        role: item.role as 'user' | 'assistant',
        text,
      };
      transcript.push(entry);
      publishWebTranscript(entry);
    });

    // ── End-of-call recap ───────────────────────────────────────────────
    /**
     * Déclenche le pipeline post-appel selon l'origine : campagne →
     * `/api/agent/campaign-result`, inbound SIP → `/api/calls/end`, test live
     * réception (web) / voice_test → fin de test marquée (`isTest`, sans
     * transcript ni recap), test live d'agent sortant → rien.
     *
     * Contrat :
     *   - Idempotent : le flag `recapSent` garantit un seul envoi même si
     *     appelé plusieurs fois (Close event + finally).
     *   - Awaité jusqu'au POST final inclus (retries/backoff compris, cf.
     *     src/post-call.ts) — l'appelant DOIT await pour ne pas tuer le
     *     process avant l'envoi. Ne throw jamais (postCallEnd /
     *     postCampaignResult sont best-effort avec dump de recovery).
     *   - Safe à appeler dès que `transcript`/`fromNumber`/`toNumber` sont
     *     déclarés ; en pratique appelé uniquement dans le finally de
     *     entry() une fois la session fermée.
     */
    const triggerRecap = async () => {
      if (recapSent) return;
      recapSent = true;
      // Test live d'un agent (dashboard) → aucun recap ni persistance.
      if (callEndSkipped(origin)) return;
      // Appel sortant de campagne → résultat vers /api/agent/campaign-result
      // (analyse IA + transition contact côté web), pas le pipeline inbound.
      if (origin.kind === 'campaign') {
        campaignProgress?.ended();
        await postCampaignResult(
          origin.campaignId,
          origin.contactId,
          transcript,
          Math.round((Date.now() - sessionStartedAt) / 1000),
        );
        return;
      }
      const reached = clientAgentReach.reached;
      const reachLine = clientAgentReachLogLine(reached, cfg.connectorRoute);
      if (reachLine) console.log(reachLine);
      const measured = turnMetrics.turns();
      // The provider that served the call, after any failover (`engine` is updated by it).
      const clientAgentMode = clientAgentLead ? 'lead' : clientAgentVoice ? 'voice' : undefined;
      logTurnLatencies(currentCallId() ?? 'none', measured, { engine: engine.provider, mode: clientAgentMode });
      for (const line of gptLiveTiming.lines(currentCallId() ?? 'none')) console.log(line);
      const metricsFields = callMetricsFields(measured, {
        // The mode the call was made in, recorded now (old calls keep their meaning).
        clientAgentMode,
        latencyMetricsOn: latencyMetricsEnabled(),
      });
      // + the owner recap's "to check" lines (omitted when none).
      // #671: a call GPT-Live SERVED (engine.provider after any failover) → the recap states the caller's side only.
      const baseExtras = withGptLiveRecap(withUnconfirmedWrites(callEndExtras(reached, cfg.connectorRoute), unconfirmedWrites?.list()), engine.provider);
      // A voice_test, the dashboard's live test (origin 'web') or a call-me
      // (origin call_me) sends one marked test end (no transcript, no recap;
      // the minutes count); every other call sends exactly the postCallEnd it
      // sent before.
      await sendInboundCallEnd(
        inboundTestEndOf(origin, voiceTest),
        {
          transcript,
          fromNumber,
          toNumber,
          userId: origin.kind === 'web' ? origin.userId : undefined,
          channel: origin.kind === 'sip' ? origin.channel : undefined,
          durationSeconds: (Date.now() - sessionStartedAt) / 1000,
          engine,
          extras: metricsFields ? { ...baseExtras, ...metricsFields } : baseExtras,
        },
        { postCallEnd, postVoiceTestEnd },
      );
    };

    // ── Auto-hangup ─────────────────────────────────────────────────────
    // Two triggers:
    //   1. The LLM calls the `end_call` tool when the conversation is done.
    //   2. No activity (user speech / agent speech / tool execution) for
    //      SILENCE_HANGUP_MS — the call is dead, hang up.
    const sessionStartedAt = Date.now();
    let lastActivity = sessionStartedAt;
    let closing = false;
    // État courant de l'agent. Tant que l'agent parle/réfléchit (≠ 'listening'),
    // on ne compte PAS de silence — sinon un long monologue (ex. argumentaire de
    // vente > SILENCE_HANGUP_MS) déclenchait un auto_hangup en plein milieu.
    let agentState = 'initializing';
    // end_call: 'requested' while the goodbye plays, 'said' once it has.
    let endCall: 'none' | 'requested' | 'said' = 'none';
    /** A failover decided before session.start() returned (swapModel). */
    let pendingSwap: (() => void) | null = null;
    const resetActivity = () => {
      lastActivity = Date.now();
    };
    /**
     * Ferme la session ET raccroche réellement la ligne (deleteRoom — sans
     * ça Twilio garde la ligne SIP ouverte et facture).
     *
     * Contrat :
     *   - Idempotent : le guard `closing` rend tout appel concurrent ou
     *     répété no-op — safe depuis le watchdog, end_call, le catch de
     *     session.start(), etc., sans coordination.
     *   - Awaité : `session.close()` puis `svc.deleteRoom()`. Les deux sont
     *     wrappés try/catch → la fonction ne throw jamais.
     *   - La télémétrie (`auto_hangup`) est fire-and-forget, jamais sur le
     *     chemin de fermeture.
     *   - Safe à appeler à TOUT moment après la création de `session`,
     *     y compris si `session.start()` n'a jamais abouti.
     */
    const closeSession = async (reason: string) => {
      if (closing) return;
      closing = true;
      // fire-and-forget : ne jamais bloquer le chemin d'appel sur la télémétrie
      void remoteLog(
        'agent',
        'auto_hangup',
        `Hangup auto: ${reason}`,
        'info',
        { reason, transcriptEntries: transcript.length },
      );
      try {
        await session.close();
      } catch (e) {
        console.warn('[hangup] session.close threw:', (e as Error).message);
      }
      // A refusal message in flight (src/refusal-message.ts) is not cut by
      // another path's hangup (fatal-error gate): wait for its end. Bounded
      // inside refusal-message (recording length + margin); never rejects.
      await activeFailover.playout();
      // session.close() only stops the agent's audio pipeline. To actually
      // hang up the SIP call (= make Twilio drop the line + stop billing),
      // we must delete the LiveKit room — this disconnects ALL participants
      // including the SIP one. Without this, the caller hears silence after
      // the agent's last words but the line stays open.
      await deleteRoom(ctx.room.name ?? '');
    };

    // ── Latency instrumentation ─────────────────────────────────────────
    // Sources :
    //   - Native LiveKit `MetricsCollected` events (canonical TTFA, EOU,
    //     transcription delays, token counts incl. cache hit ratio).
    //   - Manual fallback (greetingMs / wallclockTurnLatenciesMs) en cas
    //     où les métriques natives ne fire pas (différence de provider,
    //     cancelled responses, etc.) — sert aussi de cross-check.
    // Posé APRÈS session.start() (session prête à parler) — à ne pas
    // confondre avec `sessionStartedAt` (début d'appel, base des watchdogs).
    let sessionReadyAtMs: number | null = null;
    let greetingMs: number | null = null;
    // 'prerendered' = accueil joué via session.say (audio pré-généré), 'model'
    // = accueil généré par le LLM (fallback). Loggé dans call_metrics.
    let greetingSource: 'prerendered' | 'model' | 'webhook' = 'model';
    let lastUserDoneAtMs: number | null = null;
    const wallclockTurnLatenciesMs: number[] = [];

    // Native realtime model metrics — TTFT (time-to-first-audio-token), the
    // primary user-perceived latency for Realtime API. We collect every
    // sample so we can compute mean, p50, p95 at call end.
    const ttftMsList: number[] = [];
    const responseDurationMs: number[] = [];
    // Cache hit accounting (input tokens cached vs total) — confirms the
    // prompt-cache optimization is working tenant-by-tenant.
    let inputTokensTotal = 0;
    let cachedInputTokens = 0;
    let outputTokensTotal = 0;
    // Breakdown audio/texte/cached pour le calcul de coût USD (cf. src/pricing).
    // L'audio domine le coût ; les tarifs audio/texte/cached diffèrent d'un
    // ordre de grandeur → on accumule chaque bucket séparément par tour.
    let inAudioTokens = 0;
    let inTextTokens = 0;
    let inCachedAudioTokens = 0;
    let inCachedTextTokens = 0;
    let outAudioTokens = 0;
    let outTextTokens = 0;
    // EOU (end-of-utterance) and transcription latency — useful to split
    // "where did the time go" between VAD/STT/LLM.
    const transcriptionDelayMs: number[] = [];
    const endOfUtteranceDelayMs: number[] = [];

    session.on(voice.AgentSessionEventTypes.MetricsCollected, (ev) => {
      // ev.metrics is a discriminated union by `type`.
      const m = (ev as { metrics?: { type?: string } }).metrics;
      if (!m || typeof m !== 'object') return;
      const t = m.type;
      const r = m as Record<string, unknown>;
      if (t === 'realtime_model_metrics') {
        const ttft = Number(r['ttftMs']);
        if (Number.isFinite(ttft) && ttft > 0) ttftMsList.push(ttft);
        const dur = Number(r['durationMs']);
        if (Number.isFinite(dur) && dur > 0) responseDurationMs.push(dur);
        const inT = Number(r['inputTokens']);
        if (Number.isFinite(inT)) inputTokensTotal += inT;
        const outT = Number(r['outputTokens']);
        if (Number.isFinite(outT)) outputTokensTotal += outT;
        const inputDetails = r['inputTokenDetails'] as
          | {
              audioTokens?: number;
              textTokens?: number;
              cachedTokens?: number;
              cachedTokensDetails?: { audioTokens?: number; textTokens?: number };
            }
          | undefined;
        if (inputDetails) {
          const cached = Number(inputDetails.cachedTokens) || 0;
          if (Number.isFinite(cached)) cachedInputTokens += cached;
          inAudioTokens += Number(inputDetails.audioTokens) || 0;
          inTextTokens += Number(inputDetails.textTokens) || 0;
          const cd = inputDetails.cachedTokensDetails;
          if (cd) {
            // Split cached connu → exact.
            inCachedAudioTokens += Number(cd.audioTokens) || 0;
            inCachedTextTokens += Number(cd.textTokens) || 0;
          } else {
            // Fallback : le cache Realtime porte sur le prompt (texte).
            inCachedTextTokens += cached;
          }
        }
        const outputDetails = r['outputTokenDetails'] as
          | { audioTokens?: number; textTokens?: number }
          | undefined;
        if (outputDetails) {
          outAudioTokens += Number(outputDetails.audioTokens) || 0;
          outTextTokens += Number(outputDetails.textTokens) || 0;
        }
      } else if (t === 'eou_metrics') {
        const td = Number(r['transcriptionDelayMs']);
        if (Number.isFinite(td) && td >= 0) transcriptionDelayMs.push(td);
        const eou = Number(r['endOfUtteranceDelayMs']);
        if (Number.isFinite(eou) && eou >= 0) endOfUtteranceDelayMs.push(eou);
      }
    });

    // Gemini watchdog: a generation that never produces audio leaves the
    // caller in silence (seen on staging after an interrupted greeting). If
    // the agent stays "thinking" for 4 s without speaking, interrupt it and
    // ask for the reply again, at most twice per call.
    if (realtimeProvider === 'gemini') {
      const SILENT_GEN_MS = 4_000;
      const MAX_SILENT_RETRIES = 2;
      let silentRetries = 0;
      let silentTimer: ReturnType<typeof setTimeout> | null = null;
      session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
        const next = (ev as { newState?: string }).newState;
        if (silentTimer) {
          clearTimeout(silentTimer);
          silentTimer = null;
        }
        // B: after a fallback to OpenAI this watchdog no longer applies.
        if (activeFailover.provider() !== 'gemini') return;
        if (next !== 'thinking' || silentRetries >= MAX_SILENT_RETRIES) return;
        silentTimer = setTimeout(() => {
          silentTimer = null;
          silentRetries += 1;
          console.warn(`[gemini_silent_gen] no audio after ${SILENT_GEN_MS} ms, retry ${silentRetries}/${MAX_SILENT_RETRIES}`);
          void remoteLog(
            'agent',
            'gemini_silent_gen',
            `Gemini generation produced no audio in ${SILENT_GEN_MS} ms — reply re-issued (${silentRetries}/${MAX_SILENT_RETRIES})`,
            'warn',
            { retry: silentRetries },
          );
          void (async () => {
            try {
              await session.interrupt();
            } catch {
              /* nothing to interrupt */
            }
            session.generateReply();
          })();
        }, SILENT_GEN_MS);
      });
      // A tool round-trip also shows as "thinking": restart the clock when
      // tools finish so a slow calendar call isn't taken for silence.
      session.on(voice.AgentSessionEventTypes.FunctionToolsExecuted, () => {
        if (silentTimer) {
          clearTimeout(silentTimer);
          silentTimer = null;
        }
      });
    }

    // Reset on any activity that means "the call is alive".
    session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (ev) => {
      resetActivity();
      if ((ev as { transcript?: string }).transcript?.trim()) closingSentence.callerSpoke();
    });
    session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
      const next = (ev as { newState?: string }).newState;
      const old = (ev as { oldState?: string }).oldState;
      if (next === 'speaking') {
        resetActivity();
        closingSentence.callerSpoke();
      }
      // User just finished speaking → start the responsiveness timer.
      if (old === 'speaking' && (next === 'listening' || next === 'away')) {
        lastUserDoneAtMs = Date.now();
      }
    });
    session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
      const next = (ev as { newState?: string }).newState;
      if (next) agentState = next;
      if (next === 'speaking') closingSentence.agentSpeaking();
      // 'listening' is the idle state where we WANT to count silence — only
      // reset on 'speaking' / 'thinking' / 'initializing' which represent
      // active processing.
      if (next && next !== 'listening') resetActivity();
      // First time the agent starts speaking after session start = greeting.
      if (next === 'speaking' && greetingMs === null && sessionReadyAtMs !== null) {
        greetingMs = Date.now() - sessionReadyAtMs;
      }
      // Agent reply just started → close the per-turn responsiveness window.
      if (next === 'speaking' && lastUserDoneAtMs !== null) {
        wallclockTurnLatenciesMs.push(Date.now() - lastUserDoneAtMs);
        lastUserDoneAtMs = null;
      }
    });
    // Tool execution counts as activity — calendar lookups can take seconds.
    session.on(voice.AgentSessionEventTypes.FunctionToolsExecuted, resetActivity);

    // A voice_test ends by itself at 2 minutes, or at its minted maxSeconds
    // (no closing line: the browser shows the end); every other call keeps
    // the profile's cap.
    const maxDurationMs = sessionMaxDurationMs(sessionMapped.maxDurationMs, voiceTest);
    // One sentence by the live engine before these two hang-ups (src/closing-sentence.ts).
    const closingSentence = createClosingSentence({
      say: async (kind) => {
        // External-brain mode with a TTS: the TTS is the call's voice.
        if (webhookMode && getTtsEngine()) return speakVerbatim(endingText(kind, callerLanguage()));
        return session.generateReply({ instructions: endingInstructions(kind, callerLanguage()) }).waitForPlayout();
      },
      close: (reason) => closeSession(reason),
      trailingMs: END_CALL_TRAILING_MS,
    });
    const hangUpAfterSentence = (kind: ClosingKind, reason: string): void => {
      if (!speaksClosingSentence(origin.kind, voiceTest)) {
        void closeSession(reason);
        return;
      }
      // The agent always speaks first: not one sound by now is an engine that
      // connected and never spoke. It is not asked for the sentence: the other
      // engine takes the call, else the recorded one, then the line closes.
      if (kind === 'silence' && !agentAudio.heard()) {
        resetActivity();
        activeFailover.onFatalError(activeFailover.provider(), new Error('connected and never spoke'));
        return;
      }
      if (kind === 'max_duration') {
        try {
          session.interrupt(); // a long answer would hold the sentence back
        } catch {
          // nothing to interrupt
        }
      }
      closingSentence.start(kind, reason);
    };
    const transferPending = (): boolean => {
      const t = transferFlow.state();
      return t.attempted && t.ok === undefined;
    };
    const silenceWatcher = setInterval(() => {
      if (closing || closingSentence.active()) return;
      // end_call closes the line itself (8.6 s at most); a transfer is bounded
      // too (src/transfer-flow.ts): neither is talked over or cut.
      if (endCall !== 'none' || transferPending()) return;
      // Hard-cap durée d'appel : au-delà de MAX_CALL_DURATION_MS, c'est
      // presque toujours une ligne zombie (SIP pas raccroché, boucle LLM)
      // qui facture Twilio + OpenAI pour rien. Même chemin de fermeture
      // que le silence, quel que soit l'état de l'agent.
      if (maxDurationReached(Date.now() - sessionStartedAt, maxDurationMs)) {
        hangUpAfterSentence('max_duration', 'max_duration');
        return;
      }
      // Grace period at the start: don't hang up just because the customer
      // takes a beat to respond to the greeting.
      if (Date.now() - sessionStartedAt < SILENCE_GRACE_START_MS) return;
      // L'agent parle ou réfléchit (ex. long argumentaire) → ce n'est pas du
      // silence. On garde la ligne vivante et on remet le compteur à zéro.
      if (agentState !== 'listening') {
        resetActivity();
        return;
      }
      if (Date.now() - lastActivity > sessionMapped.idleHangupMs) {
        hangUpAfterSentence('silence', `silence_${sessionMapped.idleHangupMs}ms`);
      }
    }, 2_000);

    // ── end_call tool — exposed to the LLM ──────────────────────────────
    // ── Call transfer (PSTN only) ──────────────────────────────────────
    // Tool first, announcement after: the Realtime SDK drops a tool call
    // that comes in the same response as filler speech, so the model calls
    // transfer_call, which returns the FIXED announcement; the REFER starts
    // once it has played (8 s cap) and runs under our own cap
    // (TRANSFER_REFER_TIMEOUT_MS). No number, a failed or capped REFER → the
    // fixed TRANSFER sentence + the next step by the one predicate
    // (src/transfer-flow.ts, src/owner-channel.ts canPromiseOwnerRecap).
    const canTransfer = transferEligible({
      originKind: origin.kind,
      channel: origin.kind === 'sip' ? origin.channel : undefined,
      transferNumber: cfg.transferNumber,
    });
    const waitForAnnouncement = (capMs: number) =>
      new Promise<void>((resolve) => {
        let spoke = false;
        const done = () => {
          clearTimeout(cap);
          session.off(voice.AgentSessionEventTypes.AgentStateChanged, onState);
          session.off(voice.AgentSessionEventTypes.Close, done);
          resolve();
        };
        const onState = (ev: { newState?: string }) => {
          if (ev.newState === 'speaking') spoke = true;
          else if (spoke) done();
        };
        const cap = setTimeout(done, capMs);
        session.on(voice.AgentSessionEventTypes.AgentStateChanged, onState);
        // The engine is gone: no announcement will come.
        session.once(voice.AgentSessionEventTypes.Close, done);
      });
    const transferFlow = makeTransferFlow({
      canTransfer,
      getLanguage: callerLanguage,
      canPromiseRecap: promiseOwnerRecap,
      findIdentity: () => findSipCallerIdentity(ctx.room.remoteParticipants.values()),
      waitForAnnouncement,
      refer: (identity) =>
        transferCall({
          roomName: ctx.room.name ?? '',
          participantIdentity: identity,
          transferNumber: cfg.transferNumber ?? '',
        }),
      say: (instructions) => session.generateReply({ instructions }),
      log: (message, level, metadata) => remoteLog('agent', 'call_transfer', message, level, metadata),
    });
    const transferCallTool = llm.tool({
      ...TRANSFER_CALL_SPEC,
      execute: async ({ reason }) => {
        logToolCall('transfer_call', { reason });
        return transferFlow.execute(reason);
      },
    });

    const endCallTool = llm.tool({
      ...END_CALL_SPEC,
      execute: async ({ reason }) => {
        logToolCall('end_call', { reason });
        endCall = 'requested';
        // A closed token (src/tool-log.ts reasonToken): the model's free text never reaches auto_hangup.
        const r = reasonToken(reason, END_CALL_REASONS, 'llm_end');
        // Don't close immediately — the LLM emits the tool call AT THE
        // SAME TIME as the goodbye audio. Wait for the agent state to
        // transition out of "speaking" (audio actually streamed), then
        // hold a small trailing window for the SIP RTP buffer to drain.
        // Hard cap is a safety net.
        let closed = false;
        // Id du setTimeout hard-cap — clear dans finish() quand le chemin
        // nominal (speech_done) gagne, pour ne pas laisser un timer mort.
        let hardCapTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = (cause: string) => {
          if (closed) return;
          closed = true;
          if (cause === 'speech_done') endCall = 'said';
          if (hardCapTimer !== undefined) clearTimeout(hardCapTimer);
          // Le résultat du tool est réinjecté au LLM, qui génère une réponse
          // de suivi → l'agent redit "au revoir" une fois de trop avant la
          // fermeture. Une fois l'au revoir réellement prononcé, on coupe
          // toute génération en cours/à venir avant de fermer la ligne.
          try {
            session.interrupt();
          } catch {
            /* best-effort */
          }
          setTimeout(
            () => void closeSession(`tool:${r}|${cause}`),
            END_CALL_TRAILING_MS,
          );
        };
        const stateHandler = (ev: {
          newState?: voice.AgentState;
          oldState?: voice.AgentState;
        }) => {
          if (
            ev.oldState === 'speaking' &&
            (ev.newState === 'listening' || ev.newState === 'idle')
          ) {
            session.off(
              voice.AgentSessionEventTypes.AgentStateChanged,
              stateHandler,
            );
            finish('speech_done');
          }
        };
        session.on(voice.AgentSessionEventTypes.AgentStateChanged, stateHandler);
        hardCapTimer = setTimeout(() => {
          session.off(
            voice.AgentSessionEventTypes.AgentStateChanged,
            stateHandler,
          );
          finish('hard_cap');
        }, END_CALL_HARD_CAP_MS);
        // Non-conversationnel exprès : si on retourne "Au revoir.", OpenAI
        // génère une nouvelle réponse vocale BASÉE sur ce résultat et
        // répète "Au revoir" 1-2 fois de plus avant la fermeture. Avec un
        // statut technique entre parenthèses + un guard sentence "ne parle
        // pas", le modèle s'abstient (testé : 3x → 1x au revoir).
        return '(call_closed) Ne génère aucune nouvelle réponse vocale, la ligne est en cours de fermeture.';
      },
    });

    // Greeting: prefer the tenant's stored greetingInstructions (editable
    // from /dashboard). Quand le tenant a rempli ce champ, le contenu est
    // la phrase d'accueil LITTÉRALE qu'on attend de la voix agent — pas
    // une directive. Sans wrapping explicite, le modèle traite ce
    // greetingInstructions comme un brief et improvise ("הבנתי, אני
    // אשמח לעזור..." au lieu de "שלום, כאן רוברט..."). On force donc le
    // "say textually" via prefix multi-langue qui couvre fr/he/en. Le
    // fallback (champ vide en DB) reste une directive ouverte parce qu'il
    // n'y a pas de phrase précise à prononcer.
    const customGreeting = cfg.greetingInstructions?.trim();
    // Nom de l'agent à substituer dans le template fallback admin.
    const namePart =
      cfg.agentName && cfg.agentName.trim().length > 0
        ? `« ${cfg.agentName.trim()} »`
        : 'défini dans tes instructions système';
    // Fallback per-plan édité depuis /admin (cf. settings.GREETING_FALLBACK_TEMPLATE_BY_PLAN).
    // CHANGEMENT (2026-05-15) : si l'admin n'a rien renseigné ET le tenant
    // n'a pas de greeting_instructions, on N'INJECTE RIEN — le persona du
    // tenant gère lui-même sa première réponse. Avant on injectait un
    // fallback hardcoded "Salue par ton prénom..." qui override silencieusement
    // les personae customs (ex. REGLE_STRICTE répète X mot pour mot).
    const adminFallback =
      cfg.greetingFallbackTemplate && cfg.greetingFallbackTemplate.trim().length > 0
        ? cfg.greetingFallbackTemplate.replace(/\{agent_name\}/g, namePart)
        : '';
    const greetInstructions =
      customGreeting && customGreeting.length > 0
        ? greetingInstructionsText(customGreeting)
        : adminFallback;
    // GPT-Live only: the account's greeting is seeded word for word as the
    // session-start developer message (src/gpt-live.ts), not asked through
    // generateReply. Every other engine: false, today's path.
    const greetingSeeded = gptLiveSeedsGreeting(realtimeProvider, customGreeting, clientAgentVoice);

    // Programmatic language enforcement. gpt-realtime-mini has strong
    // language inertia — once warm on FR, it tends to keep replying FR
    // even after the user clearly switched to HE. The prompt's "PRIORITÉ
    // ABSOLUE" rule is regularly ignored. Belt+suspenders: hook the LLM
    // turn AFTER user transcription is committed but BEFORE the model
    // generates its reply, and inject a system message that forces the
    // language for THIS upcoming response. The model can't sandbag a
    // fresh system instruction the same way it sandbags the system prompt.
    let openerText = '';
    class TenantAgent extends voice.Agent {
      private lastUserLang: 'he' | 'lat' | null = null;

      /** B: true once the fallback replaced this agent on the session. Never throws. */
      private superseded(): boolean {
        try {
          return this.session.currentAgent !== this;
        } catch {
          return false;
        }
      }

      override async onEnter(): Promise<void> {
        // ── Accueil INSTANTANÉ pré-généré ──────────────────────────────────
        // Si un opener audio est dispo (voix exacte, généré côté web), on le
        // joue via session.say au lieu de laisser le modèle générer l'accueil
        // (~2s de prefill/TTFA). On gèle l'entrée pendant la lecture (pas de
        // faux turn / echo), et addToChatCtx ajoute le texte de l'opener au
        // chatCtx → le modèle SAIT qu'il a accueilli et ne resalue pas ; il
        // reste silencieux jusqu'au 1er tour client.
        // Two voices: the pre-rendered opener is OpenAI TTS in the tenant's
        // OpenAI voice, so it plays ONLY when the engine serving the call NOW
        // is OpenAI (allow-list of one). Grok, Gemini or any other engine,
        // including an OpenAI call switched by the failover, speaks the
        // greeting itself. A customer's agent (client-agent voice) owns the
        // opening line, so the tenant's opener is not played there either.
        // A superseded agent greets nobody (the fallback agent's own onEnter
        // runs the opener step).
        // A fallback agent whose caller already heard the pre-rendered greeting
        // does not greet a second time (src/agent-audio.ts).
        if (activeFailover.fallbackStarted()) {
          const opening = startDeadline.opening() ?? openingAfterFailover(agentAudio.sinceOpenerMs());
          if (opening === 'listen') return startDeadline.listening();
          if (opening === 'resume') {
            await this.session.generateReply({ instructions: RESUME_INSTRUCTIONS });
            return;
          }
        }
        // While the call may still go back to the first engine, this one greets
        // by itself: the recorded greeting would be a second voice.
        const openerStep = startDeadline.mayReturn() ? 'model' : await runPrerenderedOpenerStep({
          provider: () => activeFailover.provider(),
          clientAgentVoice,
          openerPromise,
          superseded: () => this.superseded(),
          session: this.session,
          toAudio: pcmToFrameStream,
          onOpener: (step, text) => {
            openerText = text;
            if (step === 'started') agentAudio.openerStarted();
            else agentAudio.openerEnded();
          },
          onPlayError: (e) => {
            void remoteLog(
              'agent',
              'greeting_prerender_failed',
              `Lecture opener pré-généré échouée : ${(e as Error)?.message ?? e}`,
              'warn',
              {},
            );
            // → on retombe sur l'accueil modèle ci-dessous.
          },
        });
        if (openerStep === 'superseded') return;
        if (openerStep === 'prerendered') {
          greetingSource = 'prerendered';
          return;
        }

        // ── BYO-agent : c'est l'agent du client qui ouvre ─────────────────
        // Laisser le modèle improviser l'accueil avec la persona du tenant
        // dirait au client des choses que son agent n'a jamais écrites. On
        // demande le tour 0 au endpoint, et on ne retombe sur le modèle que
        // s'il ne répond pas.
        if (clientAgentVoice && agentWebhook) {
          const answer = await clientAgentOpening({
            endpoint: agentWebhook,
            callId: currentCallId() ?? callIdFromRoomName(ctx.room.name ?? 'call'),
            language: cfg.primaryLanguage ?? 'fr',
            reach: clientAgentReach,
          });
          if (answer) {
            await speakVerbatim(answer);
            greetingSource = 'webhook';
            return;
          }
          // No answer: the account's greeting by the voice that will say the
          // answers, not by the realtime model's own (two voices in one call).
          // No TTS or no greeting text → the model greeting below.
          if (this.superseded()) return;
          if (customGreeting && getTtsEngine()) {
            await speakVerbatim(customGreeting);
            return;
          }
        } else if (webhookMode && agentWebhook) {
          const opening = await callAgentWebhook(agentWebhook, {
            roomName: ctx.room.name ?? 'call',
            turnId: 0,
            language: cfg.primaryLanguage ?? 'fr',
            transcript: '',
            history: [],
          });
          console.log(
            `[webhook_agent] accueil → ${opening.reply ? 'ok' : opening.failure} in ${opening.elapsedMs}ms`,
          );
          if (opening.reply) {
            await speakVerbatim(opening.reply);
            greetingSource = 'webhook';
            return;
          }
        }

        // ── Fallback : accueil par le modèle (comportement historique) ─────
        // PER_CALL_CONTEXT is at the end of the session instructions, so it is
        // sent during session.start(). Si greetInstructions est vide,
        // generateReply sans override → le LLM ouvre selon son persona.
        // Gemini: no pre-rendered opener, so the model speaks the greeting.
        // NOT muted: on staging, muting the input during a Gemini greeting
        // made the plugin drop the greeting audio ("received server content
        // but no active generation"). An interrupted greeting is instead
        // recovered by the silent-generation watchdog below.
        if (this.superseded()) return;
        // GPT-Live with a seeded greeting: the model greets from session.start.
        if (greetingSeeded && activeFailover.provider() === 'openai_live') return;
        if (greetInstructions.length > 0) {
          await this.session.generateReply({
            instructions: greetInstructions,
          });
        } else {
          await this.session.generateReply();
        }
      }

      override async onUserTurnCompleted(
        chatCtx: import('@livekit/agents').llm.ChatContext,
        newMessage: import('@livekit/agents').llm.ChatMessage,
      ): Promise<void> {
        // Reuse the same probe that worked for UserInputTranscribed —
        // ChatContent items are { type:'audio', transcript:'…' } or
        // { type:'text', text:'…' } depending on the source.
        const text = extractText(newMessage.content).trim();
        if (!text) return;

        // Variante STRICTE de src/lang-sniff.ts (hébreu seulement si
        // majoritaire ET présent) — unifiée avec le log [lang_sniff] de
        // UserInputTranscribed. `null` (aucun char alphabétique : chiffres,
        // ponctuation) → 'lat', comme l'inline historique.
        const userLang: 'he' | 'lat' = sniffLang(text) ?? 'lat';

        // Compact + transition-only : inject seulement quand la langue
        // user CHANGE vs le tour précédent (pas à chaque tour HE répété).
        // Économise des tokens non-cachés ET évite de polluer chatCtx.
        // 8 tokens vs 80 — la directive courte suffit (le system prompt
        // initial a déjà la règle complète, ceci est juste un rappel).
        // Voice v2: no reminder under the language lock; the Hebrew one only on an
        // engine that speaks Hebrew NOW, for a full sentence (src/language-reminder.ts).
        const reminder = languageReminder({
          userLang,
          lastLang: this.lastUserLang,
          languageLock: profile.languageLock,
          provider: engine.provider,
          model: engine.model,
          text,
        });
        if (reminder.directive) chatCtx.addMessage({ role: 'system', content: reminder.directive });
        if (reminder.logLine) console.log(reminder.logLine);

        this.lastUserLang = reminder.nextLang;
      }
    }

    // Bind the calendar/sheets tools to THIS tenant's dialed number so they
    // hit the right Google Calendar/Sheet on the web service. Without this,
    // the routes fall back to the admin's credentials (= cross-tenant leak).
    // The matching warnings print after the tool maps are built, and only
    // when one of those tools is registered (src/demo-fallback-warning.ts).
    // tenantUserId : pour web LiveTest sessions, toNumber est vide.
    // On dérive du origin.userId (résolu par detectOrigin) pour que le
    // web puisse router vers le bon Google calendar via x-tenant-user-id.
    const tenantUserId = origin.kind === 'web' || origin.kind === 'call_me' ? origin.userId : '';
    // One log for the calendar and orders tools of THIS call.
    unconfirmedWrites = makeUnconfirmedWrites(callTimeZone(cfg.timeZone));
    const calendarTools = makeCalendarTools({
      dialedPhone: toNumber,
      // Live getter — les attrs SIP peuvent arriver APRÈS la construction
      // des tools (et après le timeout de detectOrigin) : un `dialedPhone`
      // capturé par valeur resterait vide → x-tenant-phone manquant →
      // fallback cross-tenant côté web. Lu au moment de chaque requête,
      // miroir exact du pattern getCallerPhone.
      getDialedPhone: () => toNumber,
      tenantUserId,
      // Live getter — fromNumber may arrive AFTER tools are built (SIP attrs
      // race). Convert +972 → 0 here too so the WhatsApp the owner reads
      // shows the local format directly.
      getCallerPhone: () => callerNumber(fromNumber),
      // Plan features → drive quels tools sont enregistrés (calendar/crm).
      // Si le tenant a calendar=false, le modèle ne verra même pas les
      // tools check_availability/book_appointment/... et ne pourra donc
      // pas les hallucinate.
      features: {
        calendar: cfg.features.calendar !== false,
        crm: cfg.features.crm !== false,
      },
      // The account's places resolve the tools' optional location_id. They
      // come from `calendarPlaces` (served by the web only for accounts with
      // places, behind BOOKING_HOURS), never from `business`: the business
      // tools below stay off. Absent → [] and every request carries
      // `location: null`, exactly as before.
      places: cfg.calendarPlaces ?? [],
      // When a tool's outcome is not known: the fixed sentence in the
      // caller's language (the source ask_client_agent uses), then the next
      // step by the owner-channel fact (src/tool-outcome.ts).
      getLanguage: callerLanguage,
      hasOwnerChannel: cfg.hasOwnerChannel,
      // NEXT-WITH-CHANNEL iff the web says the recap line can be delivered
      // (absent → hasOwnerChannel). Only the NOT_KNOWN next step reads it.
      canDeliverOwnerRecap: cfg.canDeliverOwnerRecap,
      unconfirmedWrites,
      // One `tool_outcome` event per NOT_KNOWN and on the first DONE per
      // family in this call (src/tool-outcome.ts makeToolOutcomeEvents).
      sendEvent: remoteLog,
      // Every date a calendar reply names is read back with its weekday, in
      // the language and words of the per-call context's days-ahead list.
      language: cfg.primaryLanguage,
      timeZone: cfg.timeZone,
    });

    // Tool de prise de commandes — enregistré UNIQUEMENT si le tenant a activé
    // le toggle "Commandes" (cfg.ordersEnabled). Sinon le modèle ne voit pas
    // le tool et ne peut pas l'halluciner (cf. même logique que calendar/crm).
    const ordersTools = cfg.ordersEnabled
      ? makeOrdersTools({
          dialedPhone: toNumber,
          getDialedPhone: () => toNumber,
          tenantUserId,
          getCallerPhone: () => callerNumber(fromNumber),
          // Same language source and owner-channel fact as the calendar tools.
          getLanguage: callerLanguage,
          hasOwnerChannel: cfg.hasOwnerChannel,
          canDeliverOwnerRecap: cfg.canDeliverOwnerRecap,
          unconfirmedWrites,
          sendEvent: remoteLog,
        })
      : {};

    for (const line of demoFallbackWarnings({
      tenantRoutedToolNames: [...Object.keys(calendarTools), ...Object.keys(ordersTools)],
      internalSecret: process.env['INTERNAL_SECRET'] ?? '',
      dialedNumber: toNumber,
    })) {
      console.warn(line);
    }

    // Numéro de l'appelant en format local israélien (+972… → 0…) — les
    // clientes dictent/écoutent en local, les tools stockent en local.
    const localFromNumber = callerNumber(fromNumber);

    // Contexte per-call (date/heure dans le fuseau de l'appel + caller-hint substitués dans
    // le template per-plan ou le fallback) — assemblé par
    // src/per-call-context.ts, extrait verbatim de l'inline historique.
    const { perCallContext: basePerCallContext, callerHintBlock } =
      buildPerCallContext(localFromNumber, cfg.perCallContextTemplate, cfg.primaryLanguage, new Date(), cfg.timeZone);
    // The call's zone, logged only when the account has one (absent = the
    // default, no line: today's logs unchanged).
    if (cfg.timeZone) console.log(`[call] time zone: ${callTimeZone(cfg.timeZone)}`);
    // Loyalty v1: one line on a known caller ('' otherwise → unchanged).
    const loyaltyLine = clientProfileLine(cfg.clientProfile ?? null, cfg.timeZone);
    // The one predicate says no (canPromiseOwnerRecap) → the agent never
    // offers to pass a message on; '' otherwise (src/owner-channel.ts).
    const ownerBlock = ownerChannelBlock({
      originKind: origin.kind,
      hasOwnerChannel: cfg.hasOwnerChannel,
      canDeliverOwnerRecap: cfg.canDeliverOwnerRecap,
    });
    const PER_CALL_CONTEXT = [basePerCallContext, loyaltyLine, ownerBlock].filter(Boolean).join('\n\n');
    {
      const line = ownerChannelLogLine({
        originKind: origin.kind,
        hasOwnerChannel: cfg.hasOwnerChannel,
        canDeliverOwnerRecap: cfg.canDeliverOwnerRecap,
        block: ownerBlock,
      });
      console.log(line);
      void remoteLog('agent', 'owner_channel', line, 'info', {
        has: ownerChannelServed(cfg.hasOwnerChannel),
        deliver: ownerChannelServed(cfg.canDeliverOwnerRecap),
        promise: promiseOwnerRecap,
        origin: origin.kind,
        block: ownerBlock ? 'added' : 'none',
      });
    }

    // cfg.instructions vient déjà mergé depuis /api/agent/config — il inclut
    // les directives système (spoken_time, spoken_phone, hangup), la persona
    // tenant, la langue, et les règles admin par plan. On l'utilise direct.
    // Le worker ne hardcode plus aucun bloc système : tout est pilotable
    // depuis /admin.
    const STATIC_INSTRUCTIONS = cfg.instructions;

    // Tools business structurés (list_centres, get_centre_info,
    // get_opening_hours, list_services, find_service) — depuis la struct
    // `agent_configs.business` du tenant. 5 tools fixes (un par opération)
    // au lieu d'un tool par business comme le legacy `knowledge`.
    // Construits UNE fois — réutilisés pour le log chatctx_snapshot ET
    // l'enregistrement sur l'agent.
    const businessTools = makeBusinessTools(cfg.business);
    const businessNames = Object.keys(businessTools);
    if (businessNames.length > 0) {
      void remoteLog(
        'agent',
        'business_tools_registered',
        `Tools business enregistrés : ${businessNames.join(', ')}`,
        'info',
        { count: businessNames.length, names: businessNames },
      );
    }


    // Snapshot du contexte LLM pour audit/debug dans /dashboard/logs.
    // Mesure ce qui est envoyé au modèle :
    //   - systemPrompt : `STATIC_INSTRUCTIONS` (= cfg.instructions assemblé
    //     côté /api/agent/config). Sert de base immutable pour la session.
    //   - perCallContext : `PER_CALL_CONTEXT` (= template avec placeholders
    //     substitués : date, heure, caller_hint_block). Injecté au début
    //     du chatCtx comme system message.
    //   - greetingInstructions : phrase d'accueil littérale.
    // L'event ne porte que les longueurs, le compte et les noms des tools
    // (chatctxSnapshotMetadata, src/console-scrub.ts). Une fois par session.
    // T5c "lead" only: the ask_client_agent tool, pointed at clientAgent.url.
    const clientAgentTools =
      clientAgentLead && toolEndpoint
        ? makeClientAgentTools({
            webhook: toolEndpoint,
            getCallId: () => currentCallId() ?? 'call',
            // Turn metrics: the tool output carrying the agent's answer.
            onAnswer: (startedAt) => turnMetrics.answerReady(startedAt),
            ...(clientAgentLead ? { reach: questionReach } : {}),
            // The one predicate (canPromiseOwnerRecap) for the "no answer"
            // text: unless the recap can carry it, never offer a message.
            hasOwnerChannel: cfg.hasOwnerChannel,
            canDeliverOwnerRecap: cfg.canDeliverOwnerRecap,
            // A call answered only for the customer's agent takes no message at all.
            takesNoMessage: customerAgentOnly(cfg),
            // The same language as "voice", never an "en" default.
            getLanguage: callerLanguage,
            getCallerSaid: async () => {
              const said = await callerTurns.callerSaidWithSource();
              // The source and the wait only, never the caller's words.
              console.log(callerSaidLogLine(said));
              return said.text;
            },
            getHistory: () =>
              transcript.map((t) => ({ role: t.role === 'assistant' ? ('agent' as const) : ('user' as const), text: t.text })),
            // One voice per call (src/holding-line.ts): this tool only runs on
            // a realtime-served call, whose voice is the model's, so the
            // separate TTS never speaks the holding line here.
            startStall: makeHoldingLine({
              callKind: webhookMode ? 'all_tts' : 'realtime',
              provider: realtimeProvider,
              getTts: getTtsEngine,
              getLanguage: callerLanguage,
              voice: cfg.voice,
              ...(cfg.speed ? { speed: cfg.speed } : {}),
              say: (line, audio) => {
                // Turn metrics: the next "speaking" is this line, not the answer.
                turnMetrics.fillerStarted();
                session.say(line, { audio, addToChatCtx: false });
              },
              isClosed: isSessionClosed,
            }),
          })
        : {};
    // A call answered only for the customer's agent: the SDK's own tool error
    // messages never reach the model (src/neutral-tool-errors.ts).
    if (customerAgentOnly(cfg)) installNeutralToolErrors(session);

    void remoteLog(
      'agent',
      'chatctx_snapshot',
      `ChatCtx assemblé · system ${STATIC_INSTRUCTIONS.length} chars · per-call ${PER_CALL_CONTEXT.length} chars`,
      'info',
      chatctxSnapshotMetadata({
        systemPrompt: STATIC_INSTRUCTIONS,
        perCallContext: PER_CALL_CONTEXT,
        greetingInstructions: cfg.greetingInstructions,
        callerHintBlock,
        // Tools registrés visibles par le LLM (built-in + knowledge)
        toolsRegistered: [
          ...(cfg.features.calendar !== false
            ? [
                'list_available_dates',
                'check_availability',
                'book_appointment',
                'save_contact',
                'find_appointment',
                'cancel_appointment',
                'reschedule_appointment',
              ]
            : []),
          ...(cfg.ordersEnabled ? ['record_order'] : []),
          ...businessNames,
          ...Object.keys(clientAgentTools),
          'end_call',
        ],
      }),
    );

    // Per-call context goes at the END of the instructions, not in the initial
    // chat context: on 1.9.5 each chat-context item costs a provider round
    // trip inside session.start() (~1 s before the greeting). The static part
    // stays an identical prefix for the prompt cache (src/per-call-context).
    // The voice-profile block is per engine (pace, holding wording, and on Grok
    // only the pronunciations `replace` could not take).
    const sessionInstructionsWith = (provider: RealtimeProvider, servedVoiceName: string): string =>
      // The closing sentence follows the caller's language (one added line).
      withClosingLanguageRule(
        buildSessionInstructions(
          [
            // GPT-Live, a customer's agent alone: when to hand over to it (src/gpt-live.ts).
            withLiveHandOver(provider, cfg, STATIC_INSTRUCTIONS),
            profileInstructions(profile, provider, {
              ...mapCtx,
              voiceGender: servedVoiceGender(provider, servedVoiceName, cfg.voice).gender,
            }),
          ]
            .filter(Boolean)
            .join('\n\n'),
          PER_CALL_CONTEXT,
        ),
      );
    // Empty, except on GPT-Live with a seeded greeting (src/gpt-live.ts).
    const firstChatCtx = () =>
      greetingSeeded ? initialAgentChatCtx(realtimeProvider, customGreeting, clientAgentVoice) : llm.ChatContext.empty();
    const agentOptions = {
      instructions: sessionInstructionsWith(realtimeProvider, servedVoice),
      chatCtx: firstChatCtx(),
      tools: {
        ...calendarTools,
        ...ordersTools,
        ...businessTools,
        end_call: endCallTool,
        ...transferToolFor(origin, transferCallTool),
        ...clientAgentTools,
      },
    };
    const agent = new TenantAgent(agentOptions);
    // B: the same agent (instructions with the per-call context, tools,
    // language) on the fallback provider's realtime model.
    // The fallback's voice-profile block is built for the fallback engine and
    // its default voice (pace, holding wording + gender; a Grok call's
    // pronunciations come back as prompt lines, since `replace` stays on Grok).
    // Back on the first engine: its own voice, and the greeting GPT-Live starts with.
    const fallbackAgent = (model: typeof rtModel, provider: RealtimeProvider, back: boolean): TenantAgent =>
      new TenantAgent({
        ...fallbackAgentOptions(agentOptions, model),
        instructions:
          sessionInstructionsWith(provider, back ? servedVoice : fallbackVoiceFor(provider, cfg.voice)) +
          (agentAudio.heard() ? `\n\n${alreadyGreetedBlock(openerText)}` : ''),
        chatCtx: back && !agentAudio.heard() ? firstChatCtx() : llm.ChatContext.empty(),
      });

    // Wait until the session actually emits Close (caller hung up OR we
    // closed it ourselves via end_call/silence). session.start() resolves
    // on setup, NOT on call end — register the one-shot Close listener now.
    const sessionClosed = new Promise<void>((resolve) => {
      session.once(voice.AgentSessionEventTypes.Close, () => resolve());
    });

    try {
      try {
        await session.start({
          agent,
          room: ctx.room,
          // Nothing uploaded to LiveKit Cloud: no audio, transcript, logs or
          // traces, whatever the project's default (the SDK's
          // resolveRecordingOptions(false) = all off; no cloud tracer, so no
          // OTel log export either).
          record: false,
          // textEnabled: false for every origin (src/text-input.ts): no typed
          // user turns. Output options are not passed (SDK defaults kept).
          inputOptions: roomInputOptions(
            // ai-coustics Quail Voice Focus 2.1 L — UNIQUE étage de
            // noise reduction côté tel (OpenAI near_field désactivé
            // plus haut pour éviter double pass redondant).
            //   - enhancementLevel dérivé du slider 1-10 (cf. /dashboard
            //     "Réduction de bruit") : 1 ≈ 0.1 (quasi-passthrough),
            //     8 ≈ 0.8 (équilibré, recommandé téléphonie), 10 = 1.0
            //     (agressif, peut couper la queue de phonèmes).
            //   - VAD inhérent au modèle, tuné pour réponse rapide
            //     (speechHoldDuration 30ms, sensitivity 6.0).
            // Auth : LiveKit Cloud (notre setup) → pas besoin de license_key
            // ai-coustics séparée, c'est le plan-livekit-cloud qui couvre.
            audioEnhancement({
              model: 'quailVfL',
              modelParameters: {
                enhancementLevel: cfg.noiseReductionLevel / 10,
              },
              vadSettings: {
                speechHoldDuration: 0.03,
                sensitivity: 6.0,
                minimumSpeechDuration: 0.0,
              },
            }),
          ),
        });
      } catch (e) {
        // session.start() a échoué (WS OpenAI refusée, room déjà fermée,
        // modèle inexistant, etc.) — sans fermeture explicite, la room
        // LiveKit resterait ouverte et l'appelant entendrait du silence
        // pendant que Twilio facture. closeSession est idempotent (guard
        // `closing`) → safe ici même si la session n'a jamais émis d'event.
        void remoteLog(
          'agent',
          'session_start_failed',
          `session.start() a échoué : ${errorFactsText(e)}`,
          'error',
          { ...errorFactsMetadata(e), provider: engine.provider },
        );
        // A recorded sentence first, unless the caller is already gone.
        await activeFailover.lineLost();
        await closeSession('start_failed');
        throw e;
      }

      void capturedRtSession;

      // Mark the moment the session is ready — anything after this until the
      // first 'speaking' transition is the greeting latency.
      sessionReadyAtMs = Date.now();
      tSessionStarted = sessionReadyAtMs;
      (pendingSwap as (() => void) | null)?.();
      await sessionClosed;
    } finally {
      clearInterval(silenceWatcher);
      startDeadline.stop();
      // Ship enriched latency metrics. Pulls from BOTH:
      //   - Native LiveKit MetricsCollected events (TTFA = ttftMs canonique
      //     côté Realtime, EOU + transcription, cache hit ratio)
      //   - Wallclock fallback (greetingMs + per-turn) en cross-check
      //
      // Stats : moyenne, p50 (médiane), p95 sur les samples.
      const stats = (arr: number[]) => {
        if (arr.length === 0)
          return { count: 0, mean: null, p50: null, p95: null, max: null };
        const sorted = [...arr].sort((a, b) => a - b);
        const mean = Math.round(arr.reduce((s, x) => s + x, 0) / arr.length);
        const p50 = sorted[Math.floor(sorted.length * 0.5)] ?? null;
        const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? null;
        const max = sorted[sorted.length - 1] ?? null;
        return {
          count: arr.length,
          mean,
          p50: p50 != null ? Math.round(p50) : null,
          p95: p95 != null ? Math.round(p95) : null,
          max: max != null ? Math.round(max) : null,
        };
      };

      const ttfa = stats(ttftMsList);
      const dur = stats(responseDurationMs);
      const eou = stats(endOfUtteranceDelayMs);
      const trans = stats(transcriptionDelayMs);
      const wall = stats(wallclockTurnLatenciesMs);
      // Métriques calculées depuis les events serveur OpenAI (cf. block
      // LoggingRealtimeModel) — remplacent les eou/trans du SDK qui ne
      // fire pas en mode Realtime.
      const serverEou = stats(serverEouDelayMs);
      const serverTrans = stats(serverTranscriptionDelayMs);
      const serverFirstAudio = stats(serverFirstAudioDelayMs);
      const cacheHitRatio = inputTokensTotal > 0
        ? Math.round((cachedInputTokens / inputTokensTotal) * 100)
        : null;
      // Coût USD de l'appel à partir du breakdown tokens (cf. src/pricing).
      const totalTokens = inputTokensTotal + outputTokensTotal;
      // Per engine: OpenAI/Gemini by tokens, Grok by connected minute.
      const { costUsd, pricing } = computeCallCostUsd({
        provider: engine.provider,
        model: engine.model,
        tokens: {
          inAudio: inAudioTokens,
          inText: inTextTokens,
          inCachedAudio: inCachedAudioTokens,
          inCachedText: inCachedTextTokens,
          outAudio: outAudioTokens,
          outText: outTextTokens,
        },
        sessionSeconds: (Date.now() - sessionStartedAt) / 1000,
      });
      const fmt = (ms: number | null) =>
        ms == null ? '?' : `${(ms / 1000).toFixed(2)}s`;
      const fmtMs = (ms: number | null) => (ms == null ? '?' : `${ms}ms`);

      // Préférer les métriques server-event quand dispo (Realtime mode),
      // sinon fallback sur SDK eou_metrics (mode STT séparé, hypothétique).
      const transMean = serverTrans.mean ?? trans.mean;
      const eouMean = serverEou.mean ?? eou.mean;

      // Phase breakdown (setup avant 1er audio) :
      //   connect = ctx.connect() LiveKit room
      //   sip = wait for SIP attributes (sip.trunkPhoneNumber)
      //   config = fetch /api/agent/config + parse
      //   session = session.start() (ouvre OpenAI WS + init session.update)
      const setupConnect = tConnectDone - phaseT0;
      const setupSip = tSipResolved - tConnectDone;
      const setupConfig = tConfigFetched - tSipResolved;
      const setupSession = tSessionStarted - tConfigFetched;
      const setupTotal = tSessionStarted - phaseT0;

      const summary =
        `⏱️ TTFA: ${fmtMs(ttfa.mean)} mean · ${fmtMs(ttfa.p95)} p95 (${ttfa.count} resp) · ` +
        `Greeting: ${fmt(greetingMs)} · ` +
        `Setup: ${fmtMs(setupTotal)} (connect ${fmtMs(setupConnect)} · sip ${fmtMs(setupSip)} · cfg ${fmtMs(setupConfig)} · sess ${fmtMs(setupSession)}) · ` +
        `Cache: ${cacheHitRatio == null ? 'n/a' : cacheHitRatio + '%'} hit · ` +
        `Tokens: ${totalTokens.toLocaleString('en-US')} (~$${costUsd.toFixed(4)}) · ` +
        `Trans: ${fmtMs(transMean)} · EOU: ${fmtMs(eouMean)} · ` +
        `FirstAudio: ${fmtMs(serverFirstAudio.mean)}`;

      await remoteLog('latency', 'call_metrics', summary, 'info', {
        // Headline KPIs (the user-perceived numbers)
        ttfaMs: ttfa,
        responseDurationMs: dur,
        greetingMs,
        greetingSource,
        // Breakdown KPIs — server-event measurements (Realtime mode)
        serverTranscriptionDelayMs: serverTrans,
        serverEouDelayMs: serverEou,
        serverFirstAudioDelayMs: serverFirstAudio,
        // Legacy SDK metrics — laissés pour comparaison ; en Realtime mode
        // ces arrays restent vides parce que le SDK ne mesure pas EOU/STT.
        endOfUtteranceDelayMs: eou,
        transcriptionDelayMs: trans,
        wallclockTurnLatenciesMs: wall,
        // Cache effectiveness — confirms the static-prefix optimization
        promptCache: {
          inputTokensTotal,
          cachedInputTokens,
          cacheHitRatio,
        },
        // Consommation + coût de l'appel (affiché dans /dashboard/logs).
        // Coût figé au tarif du moment de l'appel → historiquement exact.
        usage: {
          provider: engine.provider,
          model: engine.model,
          inputTokens: inputTokensTotal,
          outputTokens: outputTokensTotal,
          // Absent (not 0) when the engine reports no tokens (Grok).
          ...(totalTokens > 0 ? { totalTokens } : {}),
          cachedInputTokens,
          costUsd,
          pricing,
        },
        engine,
        // Call transfer to the business (PSTN), if the agent attempted one.
        ...(transferFlow.state().attempted ? { transfer: transferFlow.state() } : {}),
        // Routing context for filtering in /dashboard/logs
        fromNumber,
        toNumber,
        // Origin — REQUIS pour que lib/logger.ts web résolve user_id pour les
        // appels web (qui n'ont ni fromNumber ni toNumber). Sans ça, web
        // call_metrics arrivent avec events.user_id=NULL → invisibles dans
        // le graph Monitoring qui filtre par user_id.
        origin,
        // Setup phase breakdown : où le temps part avant le greeting.
        setupMs: {
          connect: setupConnect,
          sipWait: setupSip,
          configFetch: setupConfig,
          sessionStart: setupSession,
          total: setupTotal,
        },
        // Raw arrays for power-user debug + drill-down chart dans /dashboard.
        // Chaque array contient 1 valeur par tour de conversation, ordre
        // chronologique. Permet d'afficher des time-series par-turn.
        rawTtftMs: ttftMsList,
        rawServerEouMs: serverEouDelayMs,
        rawServerTransMs: serverTranscriptionDelayMs,
        rawServerFirstAudioMs: serverFirstAudioDelayMs,
        // Topologie infra — où chaque composant tourne. Snapshot des env
        // INFRA_* lues au moment de l'appel. Permet d'expliquer une
        // latence (e.g. worker EU ↔ OpenAI US = ~120ms RTT incompressible).
        topology: {
          twilio: process.env['INFRA_TWILIO_EDGE'] ?? 'unknown',
          worker: process.env['INFRA_WORKER_REGION'] ?? 'unknown',
          web: process.env['INFRA_WEB_REGION'] ?? 'unknown',
          livekit: process.env['INFRA_LIVEKIT_REGION'] ?? 'unknown',
          openai: process.env['INFRA_OPENAI_REGION'] ?? 'unknown',
          // Canal d'arrivée de l'appel (PSTN vs WhatsApp) — undefined pour
          // les origines non-sip (web / unknown). Permet au monitoring de
          // drill-down par channel.
          channel: origin.kind === 'sip' ? origin.channel : undefined,
        },
      });
      // Real usage for the admin Finance box, every engine, with its own cost.
      await reportUsage({
        callId: usageCallId(ctx.room.name),
        provider: engine.provider,
        model: engine.model,
        inputTokensTotal,
        cachedInputTokens,
        outputTokens: outputTokensTotal,
        costUsd,
        durationSeconds: (Date.now() - sessionStartedAt) / 1000,
        // "Call me": toNumber is never the leg's trunk number → attribute by userId.
        userId: origin.kind === 'web' || origin.kind === 'call_me' ? origin.userId : undefined,
        toNumber: toNumber || undefined,
      });
      {
        // Posted unchanged (the web stores the caller number); the console
        // mirror masks it to its last 4 digits (src/console-scrub.ts).
        const e = callEndedEvent({ transcriptEntries: transcript.length, fromNumber, toNumber, engine });
        await remoteLog('agent', 'call_ended', e.message, 'info', e.metadata);
      }
      await triggerRecap();
    }
  },
});

// Alive signal + hourly model-key checks to the web (founder alerts when it
// stops). Once, in the main worker process: job processes, which also import
// this module, are skipped (src/heartbeat isWorkerMainProcess).
startHeartbeat({
  agentName: resolveAgentName(),
  version: process.env['RAILWAY_GIT_COMMIT_SHA']?.slice(0, 7) ?? 'dev',
});

cli.runApp(
  new WorkerOptions({
    agent: fileURLToPath(import.meta.url),
    agentName: resolveAgentName(),
  }),
);
