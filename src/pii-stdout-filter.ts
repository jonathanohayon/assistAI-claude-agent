/**
 * No conversation text in the worker's stdout from the LiveKit SDK's own
 * logger.
 *
 * The SDK (@livekit/agents) logs through pino straight to `process.stdout`
 * (dist/log.js: a multistream whose stdout entry IS process.stdout), one JSON
 * object per line. It puts every personal field under keys named `lk.pii.*`
 * (e.g. dist/voice/generation.js « Executing LLM tool call » with
 * `lk.pii.arguments` = the tool's arguments: the caller's name, e-mail, notes,
 * an order's item… at `info`, the worker's level). It has no redaction option
 * (LoggerOptions = { pretty, level }). So this filter wraps
 * `process.stdout.write`: a line that parses as a JSON object loses every
 * `lk.pii.*` key; anything else (our own scrubbed lines, stack traces, partial
 * writes) passes untouched. Installed at the top of agent.ts, which every job
 * process loads too.
 *
 * Errors: the SDK also logs a thrown tool error under a plain `error` key
 * (dist/voice/generation.js « exception occurred while executing tool »,
 * `error: toError(rawError)`, serialised by pino as type / message / stack),
 * and the message of a tool error can hold the caller's words. So on every
 * JSON line, any `error` / `err` / `cause` value, nested anywhere, is reduced
 * to its NAME only (`{ "name": "Error" }`): message, stack, cause and every
 * other field go. Not keyed on message text (the SDK rewords its lines).
 *
 * Which lines are the SDK's: EVERY line that parses as a JSON object. There
 * is no robust per-line marker: `code.file.path` is a best-effort stack
 * capture (dist/log.js codeAttributes(): `{}` on failure, absent in pretty
 * mode, and it names the caller's file, not always node_modules/@livekit/),
 * and @livekit/rtc-node's own pino logger (dist/log.cjs, name "lk-rtc") has
 * no such field at all. Our own code never writes a JSON-object line: every
 * console line of ours starts with a `[source:event]` / `[tag]` prefix
 * (src/console-scrub.ts consoleMirrorArgs, the `[webhook_agent]` / `[openai-key]`
 * … lines), so it passes byte-identical.
 *
 * LiveKit Cloud (the SDK's OTel log stream, audio / transcript upload) is cut
 * separately at the source: `record: false` on session.start.
 */

const PII_PREFIX = 'lk.pii.';

/** Keys whose value is an error, wherever they sit in a line: reduced to the error's name. */
export const ERROR_KEYS: ReadonlySet<string> = new Set(['error', 'err', 'cause']);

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

/** A JSON value with every error-key value (nested anywhere) reduced to `{ name }`. Returns whether anything changed. */
function reduceErrors(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  let changed = false;
  if (Array.isArray(v)) {
    for (const item of v) changed = reduceErrors(item) || changed;
    return changed;
  }
  const rec = v as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    if (ERROR_KEYS.has(k)) {
      rec[k] = { name: errorName(rec[k]) };
      changed = true;
    } else {
      changed = reduceErrors(rec[k]) || changed;
    }
  }
  return changed;
}

/** Cheap pre-check: could this text hold a pii key or an error key? */
const MAY_NEED_FILTER = /lk\.pii\.|"(?:error|err|cause)"\s*:/;

/** One stdout line without its `lk.pii.*` keys and with its errors reduced to their name; the same string when nothing to change or not a JSON object. */
export function stripPiiFromLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !MAY_NEED_FILTER.test(trimmed)) return line;
  let obj: unknown;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return line;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return line;
  const rec = obj as Record<string, unknown>;
  const dropped = Object.keys(rec).filter((k) => k.startsWith(PII_PREFIX));
  for (const k of dropped) delete rec[k];
  const reduced = reduceErrors(rec);
  if (dropped.length === 0 && !reduced) return line;
  // Which keys were dropped (names only), so a line still says something was there.
  if (dropped.length > 0) rec['pii_dropped'] = dropped.map((k) => k.slice(PII_PREFIX.length));
  return JSON.stringify(rec) + (line.endsWith('\n') ? '\n' : '');
}

/** A write chunk (one or more lines) without `lk.pii.*` keys and with errors reduced. */
export function stripPiiFromChunk(chunk: string): string {
  if (!MAY_NEED_FILTER.test(chunk)) return chunk;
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
 * writes, progress text). A held partial that never completes is flushed
 * after PARTIAL_LINE_FLUSH_MS, filtered as a line, and DROPPED if it still
 * mentions lk.pii. or an error key (unparseable: a partial pii field or a
 * partial error never passes).
 */
export function createLineFilter(emit: (text: string) => void, schedule: (fn: () => void, ms: number) => unknown = setTimeout, cancel: (t: unknown) => void = (t) => clearTimeout(t as NodeJS.Timeout)) {
  let pending = '';
  let timer: unknown = null;
  const flushPending = () => {
    timer = null;
    if (!pending) return;
    const line = pending;
    pending = '';
    const out = stripPiiFromLine(line);
    if (out === line && MAY_NEED_FILTER.test(line)) return; // unparseable with pii or an error: never passes
    emit(out);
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
