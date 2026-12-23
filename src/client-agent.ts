/**
 * T5c "lead": the customer's agent is a TOOL of the Realtime brain.
 *
 * Tamara keeps her own instructions and answers on her own whatever she can;
 * for anything about the business she calls `ask_client_agent`, which POSTs
 * to the customer's agent and returns its `answer` for Tamara to rephrase.
 *
 * Only for configs whose served `clientAgent` is in "lead" mode
 * (src/brain-mode.ts selectBrainPlan).
 */

import { createHmac } from 'node:crypto';

import { postToAgent, type AgentPostDeps } from './net/agent-post.js';
import { checkUrlShape, type UnsafeReason } from './net/safe-url.js';
import { remoteLog } from './remote-log.js';
import { spokenAnswer } from './spoken-answer.js';
import { STALL_AFTER_MS } from './stall-gate.js';
import type { AgentTiming } from './turn-metrics.js';

/** Whole budget for one tool call (network + client LLM). */
export const CLIENT_AGENT_BUDGET_MS = 2500;
/**
 * After this, the holding line plays while we keep waiting (at most once
 * every other turn, see src/stall-gate.ts). 1.5 s: below it, the answer
 * itself comes fast enough that a holding line only delays it.
 */
export const CLIENT_AGENT_STALL_MS = STALL_AFTER_MS;
/** History sent with each question: the last N turns. */
export const CLIENT_AGENT_HISTORY_TURNS = 6;

export interface ClientAgentTurn {
  role: 'user' | 'agent';
  text: string;
}

export interface ClientAgentRequest {
  call_id: string;
  turn_id: number;
  language: string;
  question: string;
  caller_said: string;
  history: ClientAgentTurn[];
}

export function buildClientAgentRequest(p: {
  callId: string;
  turnId: number;
  language: string;
  question: string;
  callerSaid: string;
  history: ClientAgentTurn[];
}): ClientAgentRequest {
  return {
    call_id: p.callId,
    turn_id: p.turnId,
    language: p.language,
    question: p.question.trim(),
    caller_said: p.callerSaid.trim(),
    history: p.history.slice(-CLIENT_AGENT_HISTORY_TURNS),
  };
}

export interface ClientAgentResult {
  answer: string | null;
  elapsedMs: number;
  /**
   * Why there is no answer (logs only). 'unsafe_url': the
   * URL or the address it resolved to was refused, no request was sent.
   */
  failure?: 'timeout' | 'http' | 'shape' | 'network' | 'unsafe_url';
  status?: number;
  /**
   * The customer's agent's own time, request sent → answer received (around
   * postToAgent): set when an HTTP response came back, and on a timeout (the
   * time actually waited, with agentTimedOut). See src/turn-metrics.ts
   * AGENT_MS_METHOD.
   */
  agentMs?: number;
  agentTimedOut?: true;
}

/**
 * The turn-metrics view of one request (src/turn-metrics.ts AgentTiming):
 * a figure when one exists (answer or timeout), else failed (network error,
 * refused URL, thrown error = null result).
 */
export function agentTimingOf(result: ClientAgentResult | null | undefined): AgentTiming {
  if (!result) return { failed: true };
  const answered = Boolean(result.answer);
  if (result.agentMs !== undefined) {
    return { agentMs: result.agentMs, answered, ...(result.agentTimedOut ? { timedOut: true } : {}) };
  }
  return { failed: true, answered, elapsedMs: result.elapsedMs };
}

/**
 * Calls the client's agent through the shared poster (src/net/agent-post.ts):
 * connect-time address check, one deadline (`budgetMs`, retry included), one
 * retry on a fresh connection when a reused keep-alive socket was stale.
 * Never throws. `answer` is the contract field; `reply` (the previous
 * contract) is accepted as a fallback so existing demo agents keep working
 * during the switch.
 */
export async function askClientAgent(
  webhook: { url: string; secret?: string },
  request: ClientAgentRequest,
  opts: { budgetMs?: number; deps?: AgentPostDeps } = {},
): Promise<ClientAgentResult> {
  const body = JSON.stringify(request);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'Tamara-Voice/1.0',
  };
  if (webhook.secret) {
    headers['X-Tamara-Signature'] = createHmac('sha256', webhook.secret).update(body).digest('hex');
  }
  const startedAt = Date.now();

  // Cheap early refusal on the URL alone (scheme, credentials, internal
  // hostname, IP literal). DNS is checked at connect time by the poster.
  const shape = checkUrlShape(webhook.url);
  if (!shape.ok) return refused(shape.reason, startedAt);

  const sentAt = Date.now();
  const outcome = await postToAgent(
    new URL(webhook.url),
    headers,
    body,
    { budgetMs: opts.budgetMs ?? CLIENT_AGENT_BUDGET_MS },
    opts.deps,
  );
  const elapsedMs = Date.now() - startedAt;
  // An answer came back (any status), or the deadline passed: the time
  // waited is the agent's own time (a timeout counts, as what was waited).
  const timedOut = outcome.kind === 'failed' && outcome.failure === 'timeout';
  const agentMs = outcome.kind === 'response' || timedOut ? Date.now() - sentAt : undefined;
  const timed = agentMs !== undefined ? { agentMs, ...(timedOut ? { agentTimedOut: true as const } : {}) } : {};

  if (outcome.kind === 'refused') {
    // A host that does not resolve is a network failure, not an unsafe URL.
    if (outcome.reason === 'dns_failure') return { answer: null, elapsedMs, failure: 'network' };
    return refused(outcome.reason, startedAt);
  }
  if (outcome.kind === 'failed') return { answer: null, elapsedMs, failure: outcome.failure, ...timed };

  // No redirects are followed: a 3xx is a failure, like any non-2xx.
  if (outcome.status < 200 || outcome.status >= 300) {
    return { answer: null, elapsedMs, failure: 'http', status: outcome.status, ...timed };
  }
  if (outcome.tooLarge) return { answer: null, elapsedMs, failure: 'shape', status: outcome.status, ...timed };

  let answer: string | null = null;
  try {
    const parsed = JSON.parse(outcome.text) as { answer?: unknown; reply?: unknown };
    const raw = typeof parsed.answer === 'string' ? parsed.answer : parsed.reply;
    // Plain words only; technical text is no answer (src/spoken-answer.ts).
    if (typeof raw === 'string') answer = spokenAnswer(raw);
  } catch {
    // non-JSON body → shape failure below
  }
  if (!answer) return { answer: null, elapsedMs, failure: 'shape', status: outcome.status, ...timed };
  return { answer, elapsedMs, status: outcome.status, ...timed };
}

/** A refused URL: no request sent, one log with the reason only (no URL, no address). */
function refused(reason: UnsafeReason, startedAt: number): ClientAgentResult {
  void remoteLog(
    'agent',
    'client_agent_unsafe_url',
    `Client agent URL refused (${reason}); no request sent`,
    'error',
    { reason },
  );
  return { answer: null, elapsedMs: Date.now() - startedAt, failure: 'unsafe_url' };
}

/**
 * A call answered only for the customer's agent: what to say when its answer
 * lacks the information. Offering to "check again" made the voice talk about
 * "the agent" to the caller. Also in GPT-Live's backend block (src/gpt-live.ts).
 */
export const MISSING_INFORMATION_RULE =
  "If the answer does not contain the information the caller asked for, even if it is about something else, say so first in one short sentence in their language (French: « Je n'ai pas cette information. »; English: \"I don't have that information.\"; Hebrew: « המידע הזה לא נמצא אצלי. »), then ask the assistant's own question as it is, if there is one. Never mention an assistant, an agent or a system to the caller, never offer to check or ask again, and never fill the gap yourself.";

/** What the model gets back from the tool (it decides the spoken words). */
export function toolResultText(result: ClientAgentResult, opts: { hasOwnerChannel?: boolean; takesNoMessage?: boolean } = {}): string {
  if (result.answer) {
    return [
      `The business's assistant answered: «${result.answer}»`,
      'Tell the caller in their language. You may rephrase and translate, but repeat EXACTLY, unchanged: prices, dates, times, numbers, names, quantities and any yes/no.',
      opts.takesNoMessage === true
        ? MISSING_INFORMATION_RULE
        : 'If the answer does not make sense for the question, say you will check again or ask the caller to clarify; never fill the gap yourself.',
    ].join('\n');
  }
  // A call answered only for the customer's agent (src/gpt-live.ts
  // customerAgentOnly) takes no message, whatever recap its owner receives:
  // the same "say only that" on every engine (GPT-Live: LIVE_BACKEND_AGENT_BLOCK).
  if (opts.takesNoMessage === true) {
    return "The business's system did not answer. Tell the caller, in one short sentence in their language, only that you can't check this right now. Do NOT offer to take, note or pass on a message, do NOT promise a call back or any delay. Do not guess the answer.";
  }
  // The owner channel (src/owner-channel.ts, #64): only an owner who receives
  // the end-of-call recap gets a message, so only then is one offered.
  if (opts.hasOwnerChannel === true) {
    return "The business's system did not answer. Tell the caller, in one short sentence in their language, that you can't check this right now, and offer to take a message (name, number, what it's about). Do not guess the answer.";
  }
  return "The business's system did not answer. Tell the caller, in one short sentence in their language, that you can't check this right now, and that you note their request for the team. Do NOT offer to take or pass on a message, do NOT promise a call back or any delay. Do not guess the answer.";
}
