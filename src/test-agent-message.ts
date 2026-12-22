/**
 * What happened with the customer's agent during an owner's mic test, told to
 * the page, so the test card can say « your agent was not asked », « answered
 * 3 questions » or « did not answer »:
 *
 *   { "type": "test_agent", "answered": <n>, "failed": <n> }
 *
 * Two running totals and nothing else: no words, no address, no error, no id.
 * - Sent once when the agent first speaks (normally 0 / 0): the page can then
 *   tell « never asked » from « the worker said nothing ».
 * - Sent again after each finished request. A request still running counts as
 *   neither.
 * - `answered` = the customer's agent returned a usable answer (the same fact
 *   as src/client-agent-reach.ts), not that it was heard.
 * - The opening line asked of a "voice" agent is not a question: agent.ts
 *   records it on the plain reach tracker, never on the watched one.
 *
 * Only for an owner's mic test of an agent (testAgentAudience), even when no
 * agent was served to the worker: nothing was asked then either, and the page
 * must say so. Never for a real call, the reception's test or the voice try.
 * Not for the legacy agentWebhook: its requests are not recorded, so 0 / 0
 * would be false.
 *
 * Optional and fail-open: never awaited; a send that throws, rejects or never
 * settles changes nothing.
 */
import type { ClientAgentReachTracker } from './client-agent-reach.js';
import type { VoiceTestSession } from './voice-test.js';

export const TEST_AGENT_MESSAGE = 'test_agent';

/** Whether this session is an owner's mic test whose agent requests are recorded. */
export function testAgentAudience(voiceTest: VoiceTestSession | null, legacyWebhook: boolean): boolean {
  return Boolean(voiceTest?.connectorId) && voiceTest?.maxSeconds === undefined && voiceTest?.scope === undefined && !legacyWebhook;
}

export interface TestAgentMessage {
  /** Call each time the agent starts speaking: sends the first message once. Never throws. */
  spoke(): void;
  /** The tracker to give to the caller's QUESTIONS: records as `reach` does, then sends the totals. */
  watch(reach: ClientAgentReachTracker): ClientAgentReachTracker;
}

export function createTestAgentMessage(deps: {
  voiceTest: VoiceTestSession | null;
  legacyWebhook: boolean;
  publish: (payload: Uint8Array) => unknown;
  log?: (line: string) => void;
}): TestAgentMessage {
  const log = deps.log ?? ((line: string) => console.warn(line));
  const on = testAgentAudience(deps.voiceTest, deps.legacyWebhook);
  let answered = 0;
  let failed = 0;
  let sent = false;
  const send = () => {
    sent = true;
    try {
      const payload = new TextEncoder().encode(JSON.stringify({ type: TEST_AGENT_MESSAGE, answered, failed }));
      void Promise.resolve(deps.publish(payload)).catch(() => log('[test_agent] not sent'));
    } catch {
      log('[test_agent] not sent');
    }
  };
  return {
    spoke() {
      if (on && !sent) send();
    },
    watch(reach) {
      if (!on) return reach;
      return {
        record(ok, timing) {
          reach.record(ok, timing);
          if (ok) answered += 1;
          else failed += 1;
          send();
        },
        get reached() {
          return reach.reached;
        },
      };
    },
  };
}
