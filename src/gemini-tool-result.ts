/**
 * Gemini Live: a tool's result always reaches the model.
 * Unit-tested in tests/gemini-tool-result.test.ts (real plugin, real AgentSession).
 *
 * Two losses, both when the model speaks a short sentence and calls a tool:
 *
 * 1. The plugin interrupts itself (@livekit/agents-plugin-google 1.12.0,
 *    dist/realtime/realtime_api.js). handleToolCall closes the current
 *    generation (:1475); the next message of the SAME model turn (the rest of
 *    the sentence, turnComplete, another tool call) opens a new one, and
 *    startNewGeneration raises `input_speech_started` itself (:1325). The SDK
 *    takes it for the caller (agent_activity.js onInputSpeechStarted), aborts
 *    the tool and drops its result. installGeminiToolResultGuard holds that one
 *    event back, only when ALL of these are true:
 *      - startNewGeneration raises it (a server interruption calls
 *        handleInputSpeechStarted from elsewhere, :1058 and :1404);
 *      - a tool call is unanswered, with no real interruption since;
 *      - the message that opens the generation carries no caller words.
 *    Outside a tool call the event is kept: there it is what makes a new
 *    answer replace audio still playing.
 *
 * 2. The caller really interrupts while the tool runs. The SDK stops waiting,
 *    but the tool goes on to its end.
 *    withLateToolResults sends its result then, marked "no reply
 *    required": SILENT for the plugin, so nothing is spoken over the caller.
 *    Same public call as the SDK's own path for a tool that ended before the
 *    interruption (updateChatCtx).
 *
 * The guard needs private pieces of the plugin (NEEDED). One missing: one log
 * line, the session is left untouched and both parts are off. Never throws.
 */
import { llm } from '@livekit/agents';

/** The plugin version this was read against (pinned by the test). */
export const GEMINI_GUARD_PLUGIN_VERSION = '1.12.0';

type ServerMessage = { serverContent?: { inputTranscription?: { text?: string } | null } | null };
type PluginSession = {
  startNewGeneration: () => void;
  isNewGeneration: (response: ServerMessage) => unknown;
  handleInputSpeechStarted: () => void;
  pendingToolCallIds: Set<string>;
};
const NEEDED: Record<keyof PluginSession, (v: unknown) => boolean> = {
  startNewGeneration: (v) => typeof v === 'function',
  isNewGeneration: (v) => typeof v === 'function',
  handleInputSpeechStarted: (v) => typeof v === 'function',
  pendingToolCallIds: (v) => v instanceof Set,
};

const guarded = new WeakSet<object>();

export interface GeminiGuardOptions {
  log?: (line: string) => void;
}

/** True when installed; false = the session is exactly as the plugin made it. */
export function installGeminiToolResultGuard(session: unknown, opts: GeminiGuardOptions = {}): boolean {
  const log = opts.log ?? ((l: string) => console.warn(l));
  const off = (why: string) => {
    log(`[gemini_tool_guard] off: ${why}`);
    return false;
  };
  if (typeof session !== 'object' || session === null) return off('no session');
  const sess = session as PluginSession;
  const missing = (Object.keys(NEEDED) as (keyof PluginSession)[]).filter((k) => !NEEDED[k](sess[k]));
  if (missing.length > 0) return off(`the plugin no longer has ${missing.join(', ')}`);
  if (!Object.isExtensible(session)) return off('the session is sealed');

  const startNewGeneration = sess.startNewGeneration;
  const isNewGeneration = sess.isNewGeneration;
  const handleInputSpeechStarted = sess.handleInputSpeechStarted;
  /** startNewGeneration is on the stack (it is synchronous). */
  let opening = false;
  let callerWords = false;
  /** Unanswered when the caller last interrupted: no longer protected. */
  let interruptedCalls = new Set<string>();

  const toolRunning = (): boolean => {
    try {
      return [...sess.pendingToolCallIds].some((id) => !interruptedCalls.has(id));
    } catch {
      return false; // unreadable: the event goes through, as before
    }
  };

  // Called with the message, synchronously, just before startNewGeneration.
  sess.isNewGeneration = (response) => {
    callerWords = Boolean(response?.serverContent?.inputTranscription?.text);
    return isNewGeneration.call(sess, response);
  };
  sess.startNewGeneration = () => {
    opening = true;
    try {
      startNewGeneration.call(sess);
    } finally {
      opening = false;
    }
  };
  sess.handleInputSpeechStarted = () => {
    if (opening && !callerWords && toolRunning()) return;
    try {
      interruptedCalls = new Set(sess.pendingToolCallIds);
    } catch {
      /* unreadable: nothing is held back (toolRunning) */
    }
    handleInputSpeechStarted.call(sess);
  };
  guarded.add(session);
  return true;
}

type ToolOptions = { toolCallId: string; abortSignal?: AbortSignal };
type AnyTool = { execute: (args: never, opts: never) => Promise<unknown> };
type RealtimeSessionLike = Pick<llm.RealtimeSession, 'chatCtx' | 'updateChatCtx'>;

/**
 * The same tools; on a guarded Gemini session, a tool that ends after the SDK
 * dropped it (abort signal) still gives its result to the model, silently.
 * On every other engine execute returns the tool's own promise, untouched.
 */
export function withLateToolResults<T extends Record<string, unknown>>(tools: T, currentSession: () => unknown): T {
  const wrap = (name: string, tool: AnyTool): AnyTool => ({
    ...tool,
    execute: (args, opts) => {
      const session = currentSession(); // the one that made this call
      const running = tool.execute(args, opts);
      if (typeof session === 'object' && session !== null && guarded.has(session)) {
        const { toolCallId, abortSignal } = opts as ToolOptions;
        const late = (output: unknown, isError: boolean) => {
          if (abortSignal?.aborted) void sendLate(session as RealtimeSessionLike, name, toolCallId, output, isError);
        };
        // The SDK's own text for a failed tool: never the error's message.
        void Promise.resolve(running).then((r) => late(r, false), () => late('An internal error occurred', true));
      }
      return running;
    },
  });
  return Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, wrap(name, tool as AnyTool)])) as T;
}

async function sendLate(session: RealtimeSessionLike, name: string, callId: string, output: unknown, isError: boolean): Promise<void> {
  try {
    const chatCtx = session.chatCtx.copy();
    if (chatCtx.items.some((i) => i.type === 'function_call_output' && i.callId === callId)) return;
    chatCtx.items.push(
      llm.FunctionCallOutput.create({
        name,
        callId,
        // As the SDK writes a result (JSON), a failed one as plain text.
        output: isError ? String(output) : (JSON.stringify(output) ?? ''),
        isError,
        replyRequired: false,
      }),
    );
    await session.updateChatCtx(chatCtx);
    console.log(`[gemini_tool_guard] ${name}: late result handed to the model`);
  } catch (e) {
    console.warn(`[gemini_tool_guard] ${name}: late result not sent (${(e as Error)?.name ?? 'Error'})`);
  }
}
