// The pre-rendered opener is OpenAI TTS in the tenant's OpenAI voice. Played
// on a call served by any other engine (Grok, Gemini, a future one), the
// caller would hear that OpenAI voice greet, then a different voice answer:
// two voices on one call. So the opener is an ALLOW-LIST OF ONE: only a call
// served by OpenAI at the moment the agent enters plays it; every other or
// unknown engine lets the model speak the greeting itself.
// A customer's own agent (client-agent voice) owns the opening line, so the
// tenant's opener is never played there either.

/** True only when the served engine is OpenAI and no client agent owns the opening. */
export function shouldPlayPrerenderedOpener(
  provider: string,
  clientAgentVoice: boolean,
): boolean {
  if (clientAgentVoice) return false;
  return provider === 'openai';
}

export type PrerenderedOpener = { pcm: Buffer; sampleRate: number; text: string };

/** The few session calls the opener step needs (a LiveKit AgentSession fits). */
export type OpenerSession<Audio> = {
  input: { setAudioEnabled(enabled: boolean): void };
  say(
    text: string,
    opts: { audio: Audio; addToChatCtx: boolean },
  ): { waitForPlayout(): Promise<unknown> };
};

export type OpenerStepDeps<Audio> = {
  /** The engine serving the call NOW (a failover may have replaced it). */
  provider: () => string;
  clientAgentVoice: boolean;
  openerPromise: Promise<PrerenderedOpener | null>;
  /** True once a fallback agent replaced this one on the session. */
  superseded: () => boolean;
  session: OpenerSession<Audio>;
  toAudio: (pcm: Buffer, sampleRate: number) => Audio;
  onPlayError: (e: unknown) => void;
  playoutGuardMs?: number;
  /** Around the pre-rendered playout: our audio, not the engine's (src/agent-audio.ts). */
  onOpener?: (step: 'started' | 'ended', text: string) => void;
};

/**
 * The opener step of onEnter. Returns:
 *  - 'superseded'  : this agent was replaced while waiting; greet nobody.
 *  - 'prerendered' : the opener was played (the call's greetingSource).
 *  - 'model'       : no opener played; the caller continues to the other
 *                    greeting paths (client agent, webhook, model).
 */
export async function runPrerenderedOpenerStep<Audio>(
  deps: OpenerStepDeps<Audio>,
): Promise<'superseded' | 'prerendered' | 'model'> {
  const opener = shouldPlayPrerenderedOpener(deps.provider(), deps.clientAgentVoice)
    ? await deps.openerPromise
    : null;
  if (deps.superseded()) return 'superseded';
  if (!opener) return 'model';
  try {
    deps.session.input.setAudioEnabled(false);
    deps.onOpener?.('started', opener.text);
    const handle = deps.session.say(opener.text, {
      audio: deps.toAudio(opener.pcm, opener.sampleRate),
      addToChatCtx: true,
    });
    // Guard: never block the call if waitForPlayout hangs.
    await Promise.race([
      handle.waitForPlayout(),
      new Promise((r) => setTimeout(r, deps.playoutGuardMs ?? 15000)),
    ]);
    return 'prerendered';
  } catch (e) {
    deps.onPlayError(e);
    return 'model';
  } finally {
    deps.onOpener?.('ended', opener.text);
    deps.session.input.setAudioEnabled(true);
  }
}
