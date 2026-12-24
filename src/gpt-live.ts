/**
 * OpenAI GPT-Live (#671): the worker's own rules for the admin-only engine.
 * Pure, unit-tested in tests/gpt-live.test.ts.
 *
 * - The web serves `realtimeProvider: "openai_live"` only for an account's
 *   own reception in fr / en. The worker adds its own Hebrew net
 *   (gptLiveHebrewFallback), as it does for a missing key.
 * - The model: tamara-voice's gptLiveOptions (model + key) with the voice the
 *   session resolved (resolveSessionVoice: an `openai_live` override, else the
 *   account's OpenAI voice mapped), delegation 'responses' (OUR tools go to the
 *   backend Responses model), and the account's instructions as the backend's
 *   business rules.
 * - The recap: GPT-Live has no truncation on barge-in (the duplex adapter's
 *   truncate() is a no-op), so what Tamara "said" may not have been heard. On a
 *   GPT-Live call the end payload carries `recapCallerOnly: true`; the web's
 *   recap then states only what the CALLER said + the outcome. Every other
 *   engine's payload is unchanged (no key).
 * - The backend: model + reasoning effort chosen here (GPT_LIVE_BACKEND_*), not
 *   the plugin's defaults.
 * - The greeting: seeded word for word as the session-start developer message
 *   (initialAgentChatCtx), not asked through generateReply (which may paraphrase).
 */
import { llm } from '@livekit/agents';
import type { GPTLiveModelOptions } from '@livekit/agents/llm/openai_realtime/gpt_live_model';

import { gptLiveOptions, type RealtimeProvider } from './realtime-provider.js';

/**
 * The backend (delegation 'responses') model and its reasoning effort, chosen
 * here instead of the plugin's default (`gpt-5.6-luna`, no effort:
 * @livekit/agents/dist/llm/openai_realtime/gpt_live_model.js:18 and :213).
 * OpenAI, "Delegation and tools in GPT-Live": "Start with `gpt-6-luna`, or try
 * `gpt-6-sol` for more complex backend tasks", and "Use lower reasoning effort
 * when it completes the task reliably". gpt-6-luna's efforts are none / low /
 * medium (default) / high / xhigh / max. A phone receptionist puts latency
 * first: `low` is below the default and still reasons over the booking tools;
 * `none` stays a measured choice for later.
 */
export const GPT_LIVE_BACKEND_MODEL = 'gpt-6-luna';
export const GPT_LIVE_BACKEND_REASONING_EFFORT = 'low' as const;

type Env = Record<string, string | undefined>;

/**
 * GPT-Live's connect options, set explicitly (the plugin's defaults are a 10 s
 * timeout and 3 retries: @livekit/agents/dist/types.js:17-21). Option names and
 * their use in the plugin (@livekit/agents/dist/llm/openai_realtime/gpt_live_model.js):
 * - `timeoutMs` bounds BOTH the WebSocket handshake (`handshakeTimeout`, :367) and
 *   the wait for `session.started` after `session.start` (startupTimer, :392-394);
 * - `maxRetry`: a retryable failure is retried while `retries < maxRetry` (:318),
 *   so 1 → two attempts in all; then the error is unrecoverable and the session
 *   failover moves the call to OpenAI (src/provider-fallback.ts);
 * - `retryIntervalMs`: the wait before the 2nd+ retry; the FIRST retry waits
 *   FIRST_RETRY_INTERVAL_MS = 100 ms (types.js:22-28, used at :321). Unused with
 *   maxRetry 1; the plugin keeps no default for a missing field (:68), so all three are set.
 * Computed worst case before the failover (gptLiveWorstCaseStartMs):
 * 2 attempts × (3 s handshake + 3 s session start) + 100 ms backoff = 12 100 ms.
 * (3 s, not less: a healthy but slow start must not fail over; a false failover still answers.)
 * These apply to a mid-call reconnect too (2 attempts instead of 4).
 */
export const GPT_LIVE_CONN_OPTIONS = Object.freeze({ timeoutMs: 3_000, maxRetry: 1, retryIntervalMs: 2_000 });

/** The plugin's first-retry wait (@livekit/agents/dist/types.js:22). */
export const GPT_LIVE_FIRST_RETRY_INTERVAL_MS = 100;

/** Worst-case time from session start to GPT-Live's unrecoverable error (no session ever started). */
export function gptLiveWorstCaseStartMs(c: { timeoutMs: number; maxRetry: number; retryIntervalMs: number } = GPT_LIVE_CONN_OPTIONS): number {
  const attempts = c.maxRetry + 1;
  let backoff = 0;
  for (let r = 0; r < c.maxRetry; r++) backoff += r === 0 ? GPT_LIVE_FIRST_RETRY_INTERVAL_MS : c.retryIntervalMs;
  return attempts * 2 * c.timeoutMs + backoff;
}

/** A GPT-Live call asked in Hebrew → true: the call runs on OpenAI instead. */
export function gptLiveHebrewFallback(provider: RealtimeProvider, primaryLanguage: string | null | undefined): boolean {
  return provider === 'openai_live' && (primaryLanguage ?? '').trim().toLowerCase().slice(0, 2) === 'he';
}

/** The GPTLiveModel options of a call. `voice` = the session's resolved GPT-Live voice. */
export function gptLiveModelOptions(
  cfg: { voice?: string | null; instructions?: string | null },
  voice: string,
  env: Env,
): GPTLiveModelOptions {
  const base = gptLiveOptions(cfg.voice != null ? { voice: cfg.voice } : {}, env);
  return {
    model: base.model,
    voice,
    ...(base.apiKey ? { apiKey: base.apiKey } : {}),
    connOptions: { ...GPT_LIVE_CONN_OPTIONS },
    delegation: 'responses',
    responsesOptions: {
      model: GPT_LIVE_BACKEND_MODEL,
      reasoning: { effort: GPT_LIVE_BACKEND_REASONING_EFFORT },
      ...(cfg.instructions ? { instructions: cfg.instructions } : {}),
    },
  };
}

/**
 * The start-of-session developer message that carries the account's greeting
 * (and the AI disclosure it contains) word for word. Wording from OpenAI's
 * "Managing GPT-Live sessions" guide: "Immediately say the following disclosure
 * exactly and in full before responding to the caller:" ("Deliver a
 * disclosure") and "Then pause and listen." ("Greet before the caller speaks").
 * Not the prompting guide's `<say>…</say>` form: the tags came out in a
 * transcript (voice run of 22/12), and the guide doesn't say they can't be
 * spoken. The greeting comes last, so nothing after it can be read aloud.
 */
export function gptLiveGreetingMessage(greeting: string): string {
  return `Greet the caller now. Immediately say the following greeting exactly and in full, without an introduction or explanation, then pause and listen:\n${greeting}`;
}

/**
 * True when the greeting is seeded at session start (GPT-Live only, a non-empty
 * account greeting, no customer's agent owning the opening line). The agent
 * then does NOT also ask for a greeting through generateReply (the paraphrase
 * channel: gpt_live_model.js:893-899).
 */
export function gptLiveSeedsGreeting(
  provider: RealtimeProvider,
  greeting: string | null | undefined,
  clientAgentVoice: boolean,
): boolean {
  return provider === 'openai_live' && !clientAgentVoice && (greeting ?? '').trim().length > 0;
}

/**
 * The agent's initial chat context. GPT-Live with a seeded greeting: one system
 * message, which the plugin renders as a `developer` item of session.start's
 * `input` (renderItem gpt_live_model.js:930-934, sessionStartEvent :234-271;
 * the framework passes the Agent's chatCtx through _updateSession before the
 * session starts: agent_activity.js:649-653, duplex.js:56-60). Every other
 * engine and case: the empty context, as before.
 */
export function initialAgentChatCtx(
  provider: RealtimeProvider,
  greeting: string | null | undefined,
  clientAgentVoice: boolean,
): llm.ChatContext {
  const ctx = llm.ChatContext.empty();
  if (!gptLiveSeedsGreeting(provider, greeting, clientAgentVoice)) return ctx;
  ctx.addMessage({ id: GPT_LIVE_GREETING_ITEM_ID, role: 'system', content: gptLiveGreetingMessage((greeting ?? '').trim()) });
  return ctx;
}

/** The id of the seeded greeting item (initialAgentChatCtx), so it can be found and dropped. */
export const GPT_LIVE_GREETING_ITEM_ID = 'gpt_live_greeting_once';

/** Per-call state: true once a GPT-Live session of this call has started with the greeting. */
export type GreetingOnceState = { greeted: boolean };

type GreetingSession = {
  on(event: string, listener: (ev: unknown) => void): unknown;
  history?: { indexById(id: string): number | undefined; items: unknown[] };
  _appendItems?: (items: llm.ChatItem[]) => Promise<void>;
};

/**
 * The greeting goes out ONCE per call, not once per connection.
 *
 * The plugin rebuilds session.start from its whole history on every connection
 * (sessionStartEvent renders `this.history.items`, gpt_live_model.js:234-271;
 * the reconnect loop in main() keeps that history, :287-330), so a mid-call
 * reconnect would replay "Greet the caller now". Two guards, both on THIS
 * call's state:
 * - on the service's `session.started` (emitted as `openai_server_event_received`
 *   before the plugin handles it, :416), the greeting item leaves the plugin's
 *   history: the next session.start (a reconnect) no longer carries it.
 *   Dropped on `session.started`, not on the send: a connection that fails
 *   before starting retries WITH the greeting.
 * - a later GPT-Live session of the same call (any new session object) never
 *   takes the item in again (`_appendItems`, :855-857, filtered once greeted).
 * Fail-open: a plugin without these internals keeps today's behaviour.
 */
export function installGreetingOnce(session: unknown, state: GreetingOnceState): void {
  try {
    const sess = session as GreetingSession;
    const drop = () => {
      const h = sess.history;
      const i = h?.indexById(GPT_LIVE_GREETING_ITEM_ID);
      if (h && i !== undefined) h.items.splice(i, 1);
    };
    const append = sess._appendItems?.bind(sess);
    if (append) {
      sess._appendItems = (items: llm.ChatItem[]) =>
        append(state.greeted ? items.filter((it) => it.id !== GPT_LIVE_GREETING_ITEM_ID) : items);
    }
    sess.on('openai_server_event_received', (ev) => {
      if ((ev as { type?: string } | null)?.type !== 'session.started') return;
      if (sess.history?.indexById(GPT_LIVE_GREETING_ITEM_ID) !== undefined) state.greeted = true;
      drop();
    });
  } catch {
    // fail-open: today's behaviour
  }
}

/** The end payload's extra for the web's recap: only on a call that GPT-Live served. */
export function gptLiveRecapExtra(servedProvider: RealtimeProvider): { recapCallerOnly?: true } {
  return servedProvider === 'openai_live' ? { recapCallerOnly: true } : {};
}

/** The call-end extras plus the GPT-Live recap flag (undefined stays undefined on every other engine). */
export function withGptLiveRecap<T extends object>(extras: T | undefined, servedProvider: RealtimeProvider): (T & { recapCallerOnly?: true }) | undefined {
  const flag = gptLiveRecapExtra(servedProvider);
  if (!flag.recapCallerOnly) return extras;
  return { ...(extras ?? ({} as T)), ...flag };
}
