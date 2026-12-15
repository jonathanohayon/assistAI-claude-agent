/**
 * No conversation text in the worker's stdout from the LiveKit SDK's own
 * logger.
 *
 * The SDK (@livekit/agents, its plugins, @livekit/rtc-node) logs through pino
 * straight to `process.stdout` (agents dist/log.js: a multistream whose stdout
 * entry IS process.stdout), one JSON object per line. It has no redaction
 * option (LoggerOptions = { pretty, level }). So this filter wraps
 * `process.stdout.write` and applies DENY BY DEFAULT to every SDK line:
 *
 *   - kept: the keys in SDK_ALLOWED_KEYS (pino's level / time / pid /
 *     hostname / name, ids, counters, durations, model / provider / tool
 *     names, error names / codes), with a scalar value only (a string at most
 *     SDK_VALUE_MAX_CHARS long, a number, a boolean, null). Built from the
 *     installed SDK's logger calls (scripts/sdk-log-scan.ts).
 *   - `error` / `err` / `cause` → `{ "name": <error name> }` only: the SDK logs
 *     a thrown tool error under a plain `error` key (dist/voice/generation.js
 *     « exception occurred while executing tool », message + stack), and a tool
 *     error's message can hold the caller's words.
 *   - `msg` kept only when it is one of the SDK's literal templates
 *     (SDK_LOG_TEMPLATES, generated from the installed SDK); any other message
 *     (an interpolated one: rtc-node's room.cjs puts a participant identity in
 *     its message) → SDK_UNKNOWN_MSG.
 *   - every other key, whatever its name, nested or not, is dropped; the line
 *     says how many (`sdk_dropped`) and, as before, which `lk.pii.*` keys
 *     (`pii_dropped`, the names after the prefix).
 *   Not keyed on message text (the SDK rewords its lines between versions).
 *
 * Which lines are the SDK's: EVERY line that parses as a JSON object. There
 * is no robust per-line marker: `code.file.path` is a best-effort stack
 * capture (agents dist/log.js codeAttributes(): `{}` on failure, absent in
 * pretty mode, and it names the caller's file, not always
 * node_modules/@livekit/), and @livekit/rtc-node's own pino logger (dist/
 * log.cjs, name "lk-rtc") has no such field at all. Our own code never writes
 * a JSON-object line: every console line of ours starts with a
 * `[source:event]` / `[tag]` prefix (src/console-scrub.ts consoleMirrorArgs,
 * the `[webhook_agent]` / `[openai-key]` … lines), so it passes byte-identical,
 * as does any other non-JSON write (a stack trace, a partial text).
 *
 * LiveKit Cloud (the SDK's OTel log stream, audio / transcript upload) is cut
 * separately at the source: `record: false` on session.start.
 */

import { SDK_LOG_TEMPLATES } from './sdk-log-templates.js';

const PII_PREFIX = 'lk.pii.';

/** The longest string kept under an allowed key. Ids, models, labels, error names fit (≤ ~45 chars in the SDK's own values); free text rarely does. */
export const SDK_VALUE_MAX_CHARS = 64;

/** What replaces a `msg` that is not one of the SDK's literal templates. */
export const SDK_UNKNOWN_MSG = '[sdk message]';

/** Keys whose value is an error: reduced to the error's name. */
export const ERROR_KEYS: ReadonlySet<string> = new Set(['error', 'err', 'cause']);

/**
 * The only keys an SDK line keeps (scalar values only). Evidence: the keys the
 * installed SDK passes to its logger calls and child loggers
 * (scripts/sdk-log-scan.ts), minus anything that can carry a person's data:
 * room names and participant identities (a SIP room / identity embeds the
 * caller's number), urls, paths, free-text reasons, hints of values, arrays
 * and objects.
 */
export const SDK_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  // pino base fields + the SDK's mixin (agents dist/log.js)
  'level', 'time', 'pid', 'hostname', 'name', 'region',
  'code.function.name', 'code.line.number', 'code.file.path',
  // child-logger bindings (worker.js, job.js, ipc/*): ids, versions, names
  'version', 'jobId', 'jobID', 'job_id', 'room_id', 'roomId', 'resuming', 'agentName', 'agent_name',
  'kind', 'requestId', 'runner', 'method', 'stt', 'tts', 'llm',
  // ids
  'speech_id', 'speechId', 'speech id', 'callId', 'itemId', 'previousItemId', 'eventId', 'responseId',
  'sessionId', 'providerSessionId', 'agentId', 'newAgentId', 'previousAgentId', 'trackSid', 'trackId',
  'turnId', 'taskName', 'agentTask',
  // counters
  'attempt', 'maxAttempts', 'maxRetries', 'maxRetry', 'retryCount', 'count', 'dropped', 'total',
  'eventCount', 'eventsCount', 'messageCount', 'chunkCount', 'totalChunks', 'textLength', 'numWords',
  'wordCount', 'minInterruptionWords', 'stepIndex', 'max_tool_steps', 'index', 'actualCount',
  'expectedCount', 'length', 'samples', 'packageCount', 'promptTokens', 'maxOutputTokens', 'kept',
  'inputTokens', 'promptCachedTokens', 'cacheCreationTokens', 'outputTokens', 'reasoningTokens',
  'input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_tokens', 'total_tokens',
  'inferenceCount', 'numInterruptions', 'numBackchannels', 'numRequests',
  // durations / timings / rates / audio format
  'timeout', 'timeoutMs', 'delay', 'retryDelayMs', 'retryDelaySeconds', 'retryIntervalMs', 'duration',
  'durationMs', 'warmupDurationMs', 'transportLatencyMs', 'extraInferenceTimeMs', 'preemptiveLeadTime',
  'predictionDuration', 'predictionDurationInS', 'detectionDelay', 'totalDuration', 'totalDurationInS',
  'timeLeft', 'enableDuration', 'endpointingDelay', 'createdAt', 'resolvedAt', 'timestamp',
  'vadSpeechStartTime', 'vadSpeechStartedAt', 'ttftMs', 'ttfbMs', 'tokensPerSecond', 'tokens_per_second',
  'audioDurationMs', 'endOfUtteranceDelayMs', 'transcriptionDelayMs', 'onUserTurnCompletedDelayMs',
  'idleTimeMs', 'inferenceDurationTotalMs', 'totalDurationMs', 'predictionDurationMs', 'detectionDelayMs',
  'sampleRate', 'numChannels', 'expectedSampleRate', 'expectedNumChannels', 'inputSampleRateHz',
  'outputSampleRateHz', 'probability', 'endOfTurnProbability', 'transcriptConfidence', 'usageRatio',
  // flags
  'aborted', 'closed', 'isClosed', 'inputClosed', 'sessionShouldClose', 'audioDone', 'textDone', 'flushed',
  'fromCache', 'gateWasActive', 'eouTaskDone', 'userTurnCommitted', 'allFailed', 'allZombie', 'reentrant',
  'available', 'recoverable', 'isError', 'advisoryOnly', 'enabled', 'scheduling_paused',
  'serverTurnDetectionEnabled', 'userOverride', 'reasonTruncated', 'timestampOrderIssue',
  // model / provider / tool / component names, states, event types
  'model', 'fallbackModel', 'replacementModel', 'modelLabel', 'sttModel', 'sttProvider', 'provider',
  'pluginName', 'language', 'expectedLanguage', 'function', 'toolName', 'toolType', 'turnDetection',
  'turnDetectionMode', 'audioInput', 'audioOutput', 'transcriptionOutput', 'className', 'contentType',
  'llmSource', 'sttSource', 'trigger', 'category', 'state', 'status', 'type', 'eventType', 'evType',
  'event', 'messageType', 'msgCase', 'eventResponseStatus', 'eventResponseStatusType', 'topic', 'channel',
  'step', 'failedStep', 'moduleName', 'packageName',
  // error names / codes (an `error` / `err` / `cause` value is reduced to its name)
  'error', 'err', 'cause', 'error.type', 'errorType', 'exceptionType', 'errorCode', 'code', 'statusCode',
]);

/** An error NAME we keep: an identifier ending in Error / Exception (ZodError, AbortError, DOMException). Anything else → "Error". */
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,62}(?:Error|Exception)$/;

/** The name of an error value (an Error, pino's serialised { type, message, stack }, a string « Name: … »), or "Error". */
export function errorName(v: unknown): string {
  if (typeof v === 'string') {
    const m = /^\s*([A-Za-z][A-Za-z0-9_]{0,62}(?:Error|Exception))\s*(?::|$)/.exec(v);
    return m?.[1] ?? 'Error';
  }
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    for (const k of ['name', 'type']) {
      const n = o[k];
      if (typeof n === 'string' && ERROR_NAME.test(n)) return n;
    }
  }
  return 'Error';
}

/** `code.file.path` from the package down (`@livekit/agents/src/voice/generation.ts`): the install prefix says nothing and would push it past the bound. */
function shortCodePath(v: string): string {
  const i = v.lastIndexOf('node_modules/');
  return i >= 0 ? v.slice(i + 'node_modules/'.length) : v;
}

/** A kept scalar, or undefined when the value must go. */
function keptScalar(key: string, v: unknown): unknown {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v !== 'string') return undefined;
  const s = key === 'code.file.path' ? shortCodePath(v) : v;
  return s.length <= SDK_VALUE_MAX_CHARS ? s : undefined;
}

/** One SDK line object, deny by default (see the file header). */
export function reduceSdkLine(rec: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const pii: string[] = [];
  let dropped = 0;
  for (const [k, v] of Object.entries(rec)) {
    if (k.startsWith(PII_PREFIX)) {
      pii.push(k.slice(PII_PREFIX.length));
      continue;
    }
    if (k === 'msg') {
      out[k] = typeof v === 'string' && SDK_LOG_TEMPLATES.has(v) ? v : SDK_UNKNOWN_MSG;
      continue;
    }
    if (ERROR_KEYS.has(k)) {
      out[k] = { name: errorName(v) };
      continue;
    }
    const kept = SDK_ALLOWED_KEYS.has(k) ? keptScalar(k, v) : undefined;
    if (kept === undefined) dropped++;
    else out[k] = kept;
  }
  if (pii.length > 0) out['pii_dropped'] = pii;
  if (dropped > 0) out['sdk_dropped'] = dropped;
  return out;
}

/** One stdout line: an SDK line (a JSON object) reduced by reduceSdkLine; anything else the same string. */
export function stripPiiFromLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return line;
  let obj: unknown;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return line;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return line;
  return JSON.stringify(reduceSdkLine(obj as Record<string, unknown>)) + (line.endsWith('\n') ? '\n' : '');
}

/** A write chunk (one or more lines), each line through stripPiiFromLine. */
export function stripPiiFromChunk(chunk: string): string {
  if (!chunk.includes('{')) return chunk;
  return chunk
    .split(/(?<=\n)/)
    .map((part) => stripPiiFromLine(part))
    .join('');
}

const INSTALLED = Symbol.for('tamara.piiStdoutFilter');

/** How long a partial JSON line is held waiting for its newline before it is flushed (ms). */
export const PARTIAL_LINE_FLUSH_MS = 200;

/**
 * The write chunks as complete lines. A JSON line can arrive SPLIT across
 * writes (a large argument, a Buffer boundary): a trailing partial that
 * starts like a JSON object (`{`) is HELD until its newline, so the whole
 * line is filtered. Any other partial passes at once (our own console
 * writes, progress text). A held partial that never completes is DROPPED
 * after PARTIAL_LINE_FLUSH_MS: unparseable, it cannot be reduced (deny by
 * default).
 */
export function createLineFilter(emit: (text: string) => void, schedule: (fn: () => void, ms: number) => unknown = setTimeout, cancel: (t: unknown) => void = (t) => clearTimeout(t as NodeJS.Timeout)) {
  let pending = '';
  let timer: unknown = null;
  const flushPending = () => {
    timer = null;
    // Only a partial that starts like a JSON object is ever held: an unfinished
    // SDK line cannot be parsed, so it cannot be reduced, and never passes.
    pending = '';
  };
  return {
    write(text: string): void {
      if (timer !== null) {
        cancel(timer);
        timer = null;
      }
      const all = pending + text;
      pending = '';
      const lastNl = all.lastIndexOf('\n');
      const complete = lastNl >= 0 ? all.slice(0, lastNl + 1) : '';
      const tail = lastNl >= 0 ? all.slice(lastNl + 1) : all;
      let out = complete ? stripPiiFromChunk(complete) : '';
      if (tail) {
        if (tail.trimStart().startsWith('{')) {
          pending = tail;
          timer = schedule(flushPending, PARTIAL_LINE_FLUSH_MS);
        } else {
          out += tail;
        }
      }
      if (out) emit(out);
    },
    flush: flushPending,
  };
}

/** Wraps `stream.write` once (idempotent). A filter error writes nothing for that chunk (never the raw chunk). */
export function installPiiStdoutFilter(stream: NodeJS.WriteStream = process.stdout): void {
  const s = stream as NodeJS.WriteStream & { [INSTALLED]?: true };
  if (s[INSTALLED]) return;
  s[INSTALLED] = true;
  const original = s.write.bind(s) as (...args: unknown[]) => boolean;
  const lines = createLineFilter((text) => {
    original(text);
  });
  s.write = ((chunk: unknown, ...rest: unknown[]) => {
    try {
      const text = typeof chunk === 'string' ? chunk : chunk instanceof Uint8Array ? Buffer.from(chunk).toString('utf8') : String(chunk);
      lines.write(text);
    } catch {
      // nothing written for this chunk
    }
    // The write callback, when given, still runs (the data is handled).
    const cb = rest.find((r) => typeof r === 'function') as ((e?: Error | null) => void) | undefined;
    if (cb) queueMicrotask(() => cb());
    return true;
  }) as typeof s.write;
  process.once('exit', () => lines.flush());
}
