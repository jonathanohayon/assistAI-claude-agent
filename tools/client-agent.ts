import { llm } from '@livekit/agents';
import { z } from 'zod';

import {
  CLIENT_AGENT_STALL_MS,
  agentTimingOf,
  askClientAgent,
  buildClientAgentRequest,
  toolResultText,
  type ClientAgentTurn,
} from '../src/client-agent.js';
import { createStallGate } from '../src/stall-gate.js';
import type { ClientAgentReachTracker } from '../src/client-agent-reach.js';
import { canPromiseOwnerRecap } from '../src/owner-channel.js';

export interface ClientAgentToolDeps {
  webhook: { url: string; secret?: string };
  /** Stable call id (hashed room name, src/session-context.ts). */
  getCallId: () => string;
  /** Caller's current language ('fr' | 'he' | 'en'). */
  getLanguage: () => string;
  /**
   * Last caller turn, raw transcription. May wait (bounded) for the
   * transcript of the turn that led to the tool call (src/caller-turn.ts).
   */
  getCallerSaid: () => string | Promise<string>;
  getHistory: () => ClientAgentTurn[];
  /**
   * Starts the holding line; returns a cancel function (called when the
   * answer arrives). Null when no holding audio is available. Called only
   * after CLIENT_AGENT_STALL_MS (1.5 s) without an answer, and never on two
   * consecutive tool calls.
   */
  startStall?: () => (() => void) | null;
  /**
   * Turn metrics: the customer's agent's answer is being returned as the tool
   * output (only when there is one). `requestStartedAt` = this call's start.
   */
  onAnswer?: (requestStartedAt: number) => void;
  ask?: typeof askClientAgent;
  /** Connectors B3: one record per tool call (answered or not). */
  reach?: ClientAgentReachTracker;
  /** The served hasOwnerChannel (only a literal true counts: src/owner-channel.ts). */
  hasOwnerChannel?: unknown;
  /** The served canDeliverOwnerRecap; with hasOwnerChannel, read through the one
   *  predicate canPromiseOwnerRecap (absent → hasOwnerChannel). */
  canDeliverOwnerRecap?: unknown;
  /** The call is answered only for the customer's agent (customerAgentOnly): no message is offered or noted. */
  takesNoMessage?: boolean;
}

/**
 * The history sent with a "lead" request ends with the caller's words: when
 * caller_said is not yet in the transcript (its final transcript is late, so
 * it came from the interim text), it is added as the last user turn. Never
 * added twice, never added when the caller said nothing.
 */
export function withCallerTurn(history: ClientAgentTurn[], callerSaid: string): ClientAgentTurn[] {
  if (!callerSaid) return history;
  const lastUser = [...history].reverse().find((t) => t.role === 'user');
  if (lastUser && lastUser.text.trim() === callerSaid.trim()) return history;
  return [...history, { role: 'user', text: callerSaid }];
}

export function makeClientAgentTools(deps: ClientAgentToolDeps) {
  let turnId = 0;
  const noAnswerOpts = () => ({
    hasOwnerChannel: canPromiseOwnerRecap(deps.canDeliverOwnerRecap, deps.hasOwnerChannel),
    ...(deps.takesNoMessage === true ? { takesNoMessage: true } : {}),
  });
  const stallGate = createStallGate();
  const ask_client_agent = llm.tool({
    description:
      "Ask the business's own assistant. Use it for anything about this business: hours, prices, products, stock, orders, accounts, bookings, policies, specific requests. Never guess business facts: ask. Call it with nothing spoken in the same turn.",
    parameters: z.object({
      question: z
        .string()
        .describe("The caller's question, clear and complete in one sentence, with any numbers, names or dates they gave."),
    }),
    execute: async ({ question }) => {
      const requestStartedAt = Date.now();
      turnId += 1;
      const id = turnId;
      let cancelStall: (() => void) | null = null;
      let stalled = false;
      // From the request start (the wait for the caller's transcript included).
      const stallTimer = setTimeout(() => {
        if (!stallGate.mayStall()) return;
        stalled = true;
        try {
          cancelStall = deps.startStall?.() ?? null;
        } catch {
          /* no holding line: the answer still comes */
        }
      }, CLIENT_AGENT_STALL_MS);
      // Never throw out of a tool call: a throw would leave the model with no
      // result and the caller with silence. Any error = "the system did not
      // answer", and the model says so on its own (toolResultText).
      try {
        // The caller's words first: the language and the history are read
        // once their transcript is in.
        const callerSaid = await deps.getCallerSaid();
        const language = deps.getLanguage();
        const result = await (deps.ask ?? askClientAgent)(
          deps.webhook,
          buildClientAgentRequest({
            callId: deps.getCallId(),
            turnId: id,
            language,
            question,
            callerSaid,
            history: withCallerTurn(deps.getHistory(), callerSaid),
          }),
        );
        clearTimeout(stallTimer);
        stallGate.endTurn(stalled);
        // An answer that beats the holding line must not be followed by it.
        (cancelStall as (() => void) | null)?.();
        console.log(`[client_agent] turn ${id} → ${result.answer ? 'ok' : result.failure} in ${result.elapsedMs}ms`);
        try {
          deps.reach?.record(Boolean(result.answer), agentTimingOf(result));
        } catch {
          /* tracking never changes what the model is told */
        }
        if (result.answer) {
          try {
            deps.onAnswer?.(requestStartedAt);
          } catch {
            /* turn metrics never change what the model is told */
          }
        }
        return toolResultText(result, noAnswerOpts());
      } catch (e) {
        clearTimeout(stallTimer);
        stallGate.endTurn(stalled);
        try {
          (cancelStall as (() => void) | null)?.();
        } catch {
          /* holding line already gone */
        }
        try {
          deps.reach?.record(false, { failed: true });
        } catch {
          /* tracking never changes what the model is told */
        }
        console.log(`[client_agent] turn ${id} → error (${(e as Error)?.name ?? 'Error'})`);
        return toolResultText({ answer: null, elapsedMs: 0, failure: 'network' }, noAnswerOpts());
      }
    },
  });
  return { ask_client_agent };
}
