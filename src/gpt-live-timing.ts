/**
 * Where the time goes between a caller's question and GPT-Live's answer: one
 * numbers-only log line per question handed to the customer's agent, written
 * at the end of the call. Never a word, a tool name or an id of the service.
 *
 * The steps (all in ms from the moment the plugin says the caller stopped;
 * NEGATIVE = before it, as the live model can hand over during the 0.8 s of
 * silence the plugin waits for):
 *   delegated    the live model hands the request to the backend
 *   backend1     the backend's first response starts
 *   tool         that response asks for our tool
 *   sent         our request leaves for the customer's agent
 *   answered     its answer is in
 *   filler_end   the last phrase said while waiting has finished playing (the
 *                agent leaves "speaking": a realtime message carries no end)
 *   returned     the answer is handed to the backend (the framework holds it
 *                until the phrase said while waiting is over)
 *   backend2     the backend's second response starts
 *   written      that response is complete
 *   voice        the first sound of the answer
 * "-" = not seen. overlap=1: two hand-overs ran at once, the backend steps of
 * the line may belong to the other one.
 *
 * Fed with the plugin's raw events (server and client side), the session's
 * events and the agent's timing. Every entry point swallows its own errors.
 */
import type { AgentTiming } from './turn-metrics.js';

const AGENT_TOOL = 'ask_client_agent';
/** A call never keeps more hand-overs than this. */
const MAX_RECORDS = 200;

interface Handover {
  delegated: number;
  backend1?: number;
  tool?: number;
  sent?: number;
  answered?: number;
  returned?: number;
  backend2?: number;
  written?: number;
  overlap?: true;
}

type RawEvent = { type?: string; event?: { type?: string; item?: { type?: string; name?: string } }; item?: { type?: string } };

export function createGptLiveTiming(now: () => number = Date.now) {
  const handovers: Handover[] = [];
  const stops: number[] = [];
  /** First sound of each assistant speech. */
  const onsets: number[] = [];
  /** Moments the agent left "speaking". */
  const quiets: number[] = [];
  const latest = (): Handover | undefined => handovers[handovers.length - 1];
  const safely = (fn: () => void): void => {
    try {
      fn();
    } catch {
      /* a timing never changes a call */
    }
  };

  return {
    /** The plugin's `openai_server_event_received`. */
    serverEvent(raw: unknown): void {
      safely(() => {
        const ev = raw as RawEvent | null;
        if (ev?.type === 'session.delegation.created') {
          if (handovers.length >= MAX_RECORDS) return;
          const before = latest();
          const open = before?.tool !== undefined && before.written === undefined;
          if (open) before!.overlap = true;
          handovers.push({ delegated: now(), ...(open ? { overlap: true as const } : {}) });
          return;
        }
        const h = latest();
        if (ev?.type !== 'response.event' || !h) return;
        const type = ev.event?.type;
        if (type === 'response.created') {
          if (h.backend1 === undefined) h.backend1 = now();
          else if (h.returned !== undefined) h.backend2 ??= now();
        } else if (type === 'response.output_item.done') {
          if (ev.event?.item?.type === 'function_call' && ev.event.item.name === AGENT_TOOL) h.tool ??= now();
        } else if (type === 'response.completed' && h.backend2 !== undefined) h.written ??= now();
      });
    },
    /** The plugin's `openai_client_event_queued`: a tool result on its way to the backend. */
    clientEvent(raw: unknown): void {
      safely(() => {
        const ev = raw as RawEvent | null;
        const h = latest();
        if (ev?.type === 'response.item.create' && ev.item?.type === 'function_call_output' && h?.answered !== undefined) h.returned ??= now();
      });
    },
    speechStopped(): void {
      safely(() => void stops.push(now()));
    },
    /** One finished request to the customer's agent. */
    agentAnswered(t: AgentTiming): void {
      safely(() => {
        const h = latest();
        if (!h || h.tool === undefined || h.answered !== undefined) return;
        const end = now();
        h.answered = end;
        h.sent = end - (t.agentMs ?? t.elapsedMs ?? 0);
      });
    },
    /** One assistant speech started playing at `start` (ms, its own first frame). */
    assistantSpeech(start: number): void {
      safely(() => {
        if (Number.isFinite(start) && start > 0) onsets.push(start);
      });
    },
    agentQuiet(): void {
      safely(() => void quiets.push(now()));
    },
    /** One line per question handed to the customer's agent. */
    lines(callId: string): string[] {
      try {
        const asked = handovers.filter((h) => h.tool !== undefined);
        return asked.map((h, i) => {
          const at = h.sent ?? h.tool!;
          const stop = stops.filter((s) => s <= at).at(-1);
          const answered = h.answered ?? Number.POSITIVE_INFINITY;
          const until = asked[i + 1]?.tool ?? Number.POSITIVE_INFINITY;
          const voices = onsets.filter((s) => s >= answered && s < until);
          const voice = voices.length ? Math.min(...voices) : undefined;
          const waiting = quiets.filter((q) => q >= h.delegated && q <= (h.returned ?? voice ?? until));
          const ms = (v: number | undefined): string => (v === undefined || stop === undefined ? '-' : String(Math.round(v - stop)));
          return (
            `[gpt_live_timing] call=${callId} n=${i + 1}` +
            ` delegated_ms=${ms(h.delegated)} backend1_ms=${ms(h.backend1)} tool_ms=${ms(h.tool)} sent_ms=${ms(h.sent)} answered_ms=${ms(h.answered)}` +
            ` filler_end_ms=${ms(waiting.length ? Math.max(...waiting) : undefined)} returned_ms=${ms(h.returned)}` +
            ` backend2_ms=${ms(h.backend2)} written_ms=${ms(h.written)} voice_ms=${ms(voice)} overlap=${h.overlap ? 1 : 0}`
          );
        });
      } catch {
        return [];
      }
    },
  };
}

export type GptLiveTiming = ReturnType<typeof createGptLiveTiming>;

type Emitter = { on(event: string, listener: (ev: unknown) => void): unknown };

/** The plugin's raw events (one call per GPT-Live session object). Fail-open. */
export function installGptLiveTiming(session: unknown, timing: GptLiveTiming): void {
  try {
    const s = session as Emitter;
    s.on('openai_server_event_received', (ev) => timing.serverEvent(ev));
    s.on('openai_client_event_queued', (ev) => timing.clientEvent(ev));
  } catch {
    /* fail-open */
  }
}

/** The AgentSession's side: the caller's stops and each assistant speech. Fail-open. */
export function wireGptLiveTiming(session: { on(event: never, listener: (ev: unknown) => void): unknown }, timing: GptLiveTiming): void {
  const on = session.on.bind(session) as unknown as Emitter['on'];
  on('user_state_changed', (ev) => {
    if ((ev as { oldState?: string } | null)?.oldState === 'speaking') timing.speechStopped();
  });
  on('agent_state_changed', (ev) => {
    if ((ev as { oldState?: string } | null)?.oldState === 'speaking') timing.agentQuiet();
  });
  on('conversation_item_added', (ev) => {
    const item = (ev as { item?: { type?: string; role?: string; metrics?: { startedSpeakingAt?: number } } } | null)?.item;
    if (item?.type !== 'message' || item.role !== 'assistant' || typeof item.metrics?.startedSpeakingAt !== 'number') return;
    timing.assistantSpeech(item.metrics.startedSpeakingAt * 1000);
  });
}
