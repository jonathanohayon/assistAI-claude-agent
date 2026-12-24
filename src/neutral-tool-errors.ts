/**
 * A tool call the SDK itself failed: what the model is told instead of the
 * SDK's technical message.
 *
 * @livekit/agents 1.12 (dist/voice/generation.js performToolExecutions,
 * createToolOutput) hands the model, word for word: "Invalid arguments for
 * <tool>: <parser's message>", "Unknown function: <name> - available tools: …",
 * "An internal error occurred" (a throw), "the tool returned an invalid
 * output". A voice could read them out.
 *
 * No patch: the session emits `function_tools_executed` synchronously, with the
 * very output objects it then sends to the model (agent_activity.js, pipeline
 * and realtime paths). tests/neutral-tool-errors.test.ts runs the real SDK, so
 * an upgrade that changes this turns red.
 */
import { voice } from '@livekit/agents';

const SDK_MESSAGE = /^(?:Invalid arguments for |Unknown function: |An internal error occurred|the tool returned an invalid output)/;

const SAY_NOTHING = 'Say nothing about this to the caller.';

export function neutralToolErrorText(tool: string): string {
  if (tool === 'ask_client_agent') {
    return `Nothing was checked. ${SAY_NOTHING} Call ask_client_agent once more, with the caller's complete question as the text of "question". If that was already the second try, tell the caller, in one short sentence in their language, only that you can't check this right now.`;
  }
  if (tool === 'end_call') return `The call is still open. ${SAY_NOTHING} Call end_call once more, with no reason.`;
  return `Nothing was done. ${SAY_NOTHING} Go on with the conversation, using only the tools you have.`;
}

type ToolOutput = { name: string; output: string; isError: boolean };

/** Rewrites, in place, the outputs that carry an SDK message; every other output is left alone. */
export function neutralizeToolErrors(outputs: readonly ToolOutput[]): void {
  for (const o of outputs) {
    if (o.isError && SDK_MESSAGE.test(o.output)) o.output = neutralToolErrorText(o.name);
  }
}

export function installNeutralToolErrors(session: Pick<voice.AgentSession, 'on'>): void {
  session.on(voice.AgentSessionEventTypes.FunctionToolsExecuted, (ev) => neutralizeToolErrors(ev.functionCallOutputs));
}
