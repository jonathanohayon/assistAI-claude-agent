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
 * LiveKit Cloud (the SDK's OTel log stream, audio / transcript upload) is cut
 * separately at the source: `record: false` on session.start.
 */

const PII_PREFIX = 'lk.pii.';

/** One stdout line without its `lk.pii.*` keys; the same string when nothing to drop or not a JSON object. */
export function stripPiiFromLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.includes(PII_PREFIX)) return line;
  let obj: unknown;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return line;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return line;
  const rec = obj as Record<string, unknown>;
  const dropped = Object.keys(rec).filter((k) => k.startsWith(PII_PREFIX));
  if (dropped.length === 0) return line;
  for (const k of dropped) delete rec[k];
  // Which keys were dropped (names only), so a line still says something was there.
  rec['pii_dropped'] = dropped.map((k) => k.slice(PII_PREFIX.length));
  return JSON.stringify(rec) + (line.endsWith('\n') ? '\n' : '');
}

/** A write chunk (one or more lines) without `lk.pii.*` keys. */
export function stripPiiFromChunk(chunk: string): string {
  if (!chunk.includes(PII_PREFIX)) return chunk;
  return chunk
    .split(/(?<=\n)/)
    .map((part) => stripPiiFromLine(part))
    .join('');
}

const INSTALLED = Symbol.for('tamara.piiStdoutFilter');

/** Wraps `stream.write` once (idempotent). Fail-open: a filter error writes the chunk as is would be a leak, so it writes nothing for that chunk instead. */
export function installPiiStdoutFilter(stream: NodeJS.WriteStream = process.stdout): void {
  const s = stream as NodeJS.WriteStream & { [INSTALLED]?: true };
  if (s[INSTALLED]) return;
  s[INSTALLED] = true;
  const original = s.write.bind(s) as (...args: unknown[]) => boolean;
  s.write = ((chunk: unknown, ...rest: unknown[]) => {
    let out: unknown = chunk;
    try {
      if (typeof chunk === 'string') out = stripPiiFromChunk(chunk);
      else if (chunk instanceof Uint8Array) {
        const text = Buffer.from(chunk).toString('utf8');
        if (text.includes(PII_PREFIX)) out = stripPiiFromChunk(text);
      }
    } catch {
      out = '';
    }
    return original(out, ...rest);
  }) as typeof s.write;
}
