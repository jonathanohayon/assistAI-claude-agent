/**
 * What the worker's CONSOLE (stdout / stderr) may print about a caller: no
 * caller number, no SIP room name (it embeds the number), no caller / client
 * name. Stored events (/api/events) are NOT scrubbed here: the web stores the
 * tenant's own caller number and governs who reads it. This module only shapes
 * the console copy (remoteLog's mirror, the recovery dumps).
 *
 * Rules, applied to a console copy of an event's message + metadata:
 *   - CALLER_NUMBER_KEYS → the last 4 digits only ("…7731"), enough to match a
 *     line with a stored call when debugging.
 *   - CALLER_NAME_KEYS → "[redacted]".
 *   - CALLER_TEXT_KEYS (free text that embeds the number or the name:
 *     the per-call context, the caller hint, the loyalty profile, speech) →
 *     "[redacted N chars]".
 *   - roomName, and `room.name` → the 16-hex call id (callIdFromRoomName), the
 *     same id the web stores, so the line still matches its call.
 *   - BUSINESS_NUMBER_KEYS (the tenant's own line, the transfer number) are kept
 *     verbatim: they are the business's numbers, not the caller's.
 *   - Every other string (and every message) goes through maskPhoneLike: a
 *     safety net for a number that reached a string we did not name (a room
 *     name in a message, "from=+…" in a message, a participant identity).
 */

import { callIdFromRoomName } from './session-context.js';

/** Keys whose value is the CALLER's number. Masked to the last 4 digits. */
export const CALLER_NUMBER_KEYS: ReadonlySet<string> = new Set([
  'fromNumber',
  'localFromNumber',
  'from',
  'caller',
  'callerNumber',
  'callerPhone',
  'phone',
  'phoneNumber',
  'clientPhone',
  'customerPhone',
  'contactPhone',
  'sipFrom',
]);

/** Keys whose value is a person's name (caller / client / contact). */
export const CALLER_NAME_KEYS: ReadonlySet<string> = new Set([
  'name',
  'firstName',
  'lastName',
  'fullName',
  'displayName',
  'callerName',
  'caller_name',
  'clientName',
  'customerName',
  'contactName',
]);

/** Free text that embeds the caller's number, name or words. */
export const CALLER_TEXT_KEYS: ReadonlySet<string> = new Set([
  'perCallContext',
  'callerHintBlock',
  'clientProfile',
  'loyaltyLine',
  'transcript',
  'history',
]);

/** Keys holding a LiveKit room name (SIP room names embed the caller's number). */
export const ROOM_NAME_KEYS: ReadonlySet<string> = new Set(['roomName']);

/** The business's own numbers: kept verbatim on the console. */
export const BUSINESS_NUMBER_KEYS: ReadonlySet<string> = new Set([
  'toNumber',
  'calledNumber',
  'dialedNumber',
  'transferNumber',
]);

/** "…7731" (last 4 digits), "" for "", "[redacted]" for a value with < 4 digits. */
export function maskPhoneTail(v: unknown): unknown {
  if (v === null || v === undefined) return v;
  const s = String(v);
  if (s === '') return '';
  const digits = s.replace(/\D/g, '');
  return digits.length >= 4 ? `…${digits.slice(-4)}` : '[redacted]';
}

/**
 * A phone-like run: "+" then 7+ digits (single space / dot / dash / paren
 * separators allowed), or 9 to 15 digits (single space / dash separators
 * allowed) not glued to a letter, a digit, a dot or a dash (so a UUID, a
 * decimal or a hex id is left alone). A message's business number
 * ("to=+…") is masked too: the metadata keeps it readable (toNumber).
 */
const PHONE_LIKE_RE =
  /\+\d(?:[\s().-]?\d){6,}|(?<![0-9A-Za-z.-])\d(?:[ -]?\d){8,14}(?![0-9A-Za-z-])/g;

/** Every phone-like run in `text` → "…<last 4 digits>". */
export function maskPhoneLike(text: string): string {
  return text.replace(PHONE_LIKE_RE, (m) => maskPhoneTail(m) as string);
}

/**
 * A LiveKit room name safe to log or POST: every run of 7+ digits not glued
 * to a letter or digit (a SIP room name embeds the caller's number:
 * "call-_+1555…_xyz") → "…<last 4 digits>". A hex id is left alone.
 * The prefixes the web classifies by (livetest-, callme__, campaign__) and the
 * random suffix stay, so the name still tells one call from another.
 */
export function safeRoomName(name: string | undefined): string | undefined {
  return name === undefined ? undefined : name.replace(/(?<![0-9A-Za-z])\+?\d{7,}(?![0-9A-Za-z])/g, (m) => maskPhoneTail(m) as string);
}

/**
 * The POSTED copy of an event's metadata: `roomName` and `room.name` through
 * safeRoomName (the web never receives a raw SIP room name). Everything else
 * as given (the web hashes caller numbers at ingestion). Never mutates.
 */
export function postedMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  let out = metadata;
  for (const k of ROOM_NAME_KEYS) {
    const v = out[k];
    if (typeof v === 'string') out = { ...out, [k]: safeRoomName(v) };
  }
  const room = out['room'];
  if (isPlainObject(room) && typeof room['name'] === 'string') out = { ...out, room: { ...room, name: safeRoomName(room['name']) } };
  return out;
}

/** `room=<name>` in a POSTED message → `room=<safeRoomName>`. */
export function scrubRoomNamesInText(text: string): string {
  return text.replace(/\broom=(\S+)/g, (_m, name: string) => `room=${safeRoomName(name)}`);
}

/** A provider error text: the raw room name → its call id, then the phone-like net. */
export function scrubRoomFromText(text: string, roomName: string): string {
  const t = roomName ? text.split(roomName).join(callIdFromRoomName(roomName)) : text;
  return maskPhoneLike(t);
}

/** `room=<name>` in a message → `room=<call id>`; then the phone-like net. */
export function scrubConsoleText(text: string): string {
  // A call id already (connect_phases says room=<call id>) stays as is.
  return maskPhoneLike(
    text.replace(/\broom=(\S+)/g, (_m, name: string) => `room=${/^[0-9a-f]{16}$/.test(name) ? name : callIdFromRoomName(name)}`),
  );
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

const textLength = (v: unknown): number =>
  typeof v === 'string' ? v.length : v === null || v === undefined ? 0 : JSON.stringify(v)?.length ?? 0;

function scrubValue(key: string | null, parentKey: string | null, v: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (key !== null) {
    if (BUSINESS_NUMBER_KEYS.has(key)) return v;
    if (CALLER_NUMBER_KEYS.has(key)) return typeof v === 'object' && v !== null ? '[redacted]' : maskPhoneTail(v);
    if (ROOM_NAME_KEYS.has(key) || (key === 'name' && parentKey === 'room')) {
      // Already masked by safeRoomName (the call lifecycle events): shown as is.
      return typeof v === 'string' && v ? (v === safeRoomName(v) && v.includes('…') ? v : callIdFromRoomName(v)) : v;
    }
    if (CALLER_NAME_KEYS.has(key)) return v === null || v === undefined || v === '' ? v : '[redacted]';
    if (CALLER_TEXT_KEYS.has(key)) return v === null || v === undefined ? v : `[redacted ${textLength(v)} chars]`;
  }
  if (typeof v === 'string') return maskPhoneLike(v);
  if (typeof v !== 'object' || v === null) return v;
  if (seen.has(v) || depth > 8) return '[…]';
  seen.add(v);
  if (Array.isArray(v)) return v.map((x) => scrubValue(null, key, x, seen, depth + 1));
  if (!isPlainObject(v)) return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = scrubValue(k, key, x, seen, depth + 1);
  return out;
}

/** A scrubbed COPY of an event's metadata for the console. Never mutates. */
export function scrubConsoleMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  return scrubValue(null, null, metadata, new WeakSet(), 0) as Record<string, unknown>;
}

const TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/** What a chatctx_snapshot event carries: lengths, counts and tool names only. */
export function chatctxSnapshotMetadata(ctx: {
  systemPrompt: string;
  perCallContext: string;
  greetingInstructions: string | null | undefined;
  callerHintBlock: string | null | undefined;
  toolsRegistered: string[];
}): Record<string, unknown> {
  return {
    systemPromptChars: textLength(ctx.systemPrompt),
    perCallContextChars: textLength(ctx.perCallContext),
    greetingInstructionsChars: textLength(ctx.greetingInstructions),
    callerHintBlockChars: textLength(ctx.callerHintBlock),
    toolCount: ctx.toolsRegistered.length,
    toolsRegistered: ctx.toolsRegistered.map((t) => (TOOL_NAME.test(t) ? t : '?')),
  };
}

/**
 * The ONE console line of a chatctx_snapshot event: sizes and tool names only
 * (no prompt text, no per-call context, no numbers), from the metadata made by
 * chatctxSnapshotMetadata.
 */
export function chatctxSnapshotConsoleLine(source: string, event: string, metadata: Record<string, unknown>): string {
  const tools = Array.isArray(metadata['toolsRegistered'])
    ? (metadata['toolsRegistered'] as unknown[]).filter((t): t is string => typeof t === 'string')
    : [];
  const safeTools = tools.map((t) => (TOOL_NAME.test(t) ? t : '?'));
  const chars = (key: string) => (typeof metadata[key] === 'number' ? metadata[key] : '?');
  return (
    `[${source}:${event}] system ${chars('systemPromptChars')} chars · ` +
    `per-call ${chars('perCallContextChars')} chars · ` +
    `greeting ${chars('greetingInstructionsChars')} chars · ` +
    `tools ${safeTools.length}: ${safeTools.join(', ')}`
  );
}

/**
 * The console arguments for one remoteLog event: a scrubbed copy of the
 * message + metadata, or the single summary line for chatctx_snapshot.
 */
export function consoleMirrorArgs(
  source: string,
  event: string,
  message: string,
  metadata: Record<string, unknown>,
): unknown[] {
  if (event === 'chatctx_snapshot') return [chatctxSnapshotConsoleLine(source, event, metadata)];
  return [`[${source}:${event}]`, scrubConsoleText(message), scrubConsoleMetadata(metadata)];
}
