/**
 * What a customer's agent wrote → what may be SAID on the phone.
 *
 * - isTechnicalText: the text is a machine's output, not an answer (treated as
 *   a failed answer, "shape"). Conservative: only shapes no person would say.
 *   In doubt the text goes through: refusing a real answer is worse.
 * - toSpokenText: the writing marks go (markdown, simple HTML tags), a web
 *   address is reduced to its domain. Words, prices, figures, e-mail
 *   addresses and phone numbers are never changed.
 */

/** A code fence around the whole text (```json … ```), removed. */
function withoutOuterFence(text: string): string {
  const m = /^```[\w-]*[ \t]*\r?\n?([\s\S]*?)```$/.exec(text);
  return m ? m[1]!.trim() : text;
}

function isRawJson(text: string): boolean {
  // Also a JSON object that was cut: {"error": "…
  if (/^\{\s*"[^"\n]{1,100}"\s*:/.test(text)) return true;
  if (!/^[{[]/.test(text)) return false;
  try {
    const v = JSON.parse(text) as unknown;
    if (!Array.isArray(v)) return true;
    // [12] or [14, 15] could be someone's odd notation: let it through.
    return v.length === 0 || v.some((x) => typeof x !== 'number');
  } catch {
    return false;
  }
}

/** A page, not a sentence about a tag: it starts as a page AND closes one. */
function isHtmlPage(text: string): boolean {
  if (/^(?:<\?xml[^>]*>\s*)?<!doctype\s+html\b/i.test(text)) return true;
  return /^<(?:html|head|body|title)\b[^>]*>/i.test(text) && /<\/(?:html|head|body|title)>/i.test(text);
}

const STACK_FRAMES: readonly RegExp[] = [
  // JS: "at fn (/app/index.js:10:5)", "at file:///app/x.js:1:2", "at node:internal/x:1:2"
  /\bat\s[^\n]{0,200}?(?:file:\/\/|node:|[A-Za-z]:\\|\/)[^\s():]{1,300}:\d+:\d+/,
  // Java: "at com.shop.Main.run(Main.java:42)"
  /\bat\s[\w.$<>]{1,200}\([\w$]{1,100}\.(?:java|kt|scala):\d+\)/,
  // Python
  /^Traceback \(most recent call last\):/m,
  /^\s*File "[^"\n]{1,300}", line \d+/m,
];

/** The runtime's own message: an error name first AND one of its fixed phrases. */
const RUNTIME_ERROR =
  /^(?:Uncaught )?(?:[A-Z]\w{0,40})?Error: [^\n]{0,200}(?:is not a function|is not defined|is not iterable|Cannot read propert|Unexpected token|Unexpected end of JSON|fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT)/;

export function isTechnicalText(raw: string): boolean {
  const text = withoutOuterFence(raw.trim());
  if (/^(?:undefined|null|NaN)$/.test(text)) return true;
  if (/\[object [A-Z]\w*\]/.test(text)) return true;
  return isRawJson(text) || isHtmlPage(text) || RUNTIME_ERROR.test(text) || STACK_FRAMES.some((re) => re.test(text));
}

/** "https://www.shop.example/a?b=c" → "shop.example": a caller can note a domain, not a path. */
function domainOf(url: string): string {
  const trailing = /[.,;:!?)\]*_]+$/.exec(url)?.[0] ?? '';
  const host = url
    .slice(0, url.length - trailing.length)
    .replace(/^https?:\/\//i, '')
    .replace(/[/?#][\s\S]*$/, '')
    .replace(/^[^@]*@/, '')
    .replace(/:\d+$/, '')
    .replace(/^www\./i, '');
  return host + trailing;
}

const LINK = /!?\[([^\]\n]{0,300})\]\((?:https?:\/\/|mailto:|tel:|www\.|\/|#)(?:[^\s()]|\([^\s()]*\))*(?:\s+"[^"\n]*")?\)/gi;
/** A link → its words; a phone number or an e-mail that the words don't show is said too. */
function spokenLink(link: string, words: string): string {
  const m = /\]\((?:tel|mailto):([^\s?)]+)/i.exec(link);
  if (!m) return words;
  const contact = m[1]!;
  const key = (s: string) => (contact.includes('@') ? s.toLowerCase() : s.replace(/\D/g, '').slice(-8));
  return key(words).includes(key(contact)) ? words : [words.trim(), contact].filter(Boolean).join(' : ');
}
const HTML_BREAK = /<br\s*\/?>|<\/(?:p|li|div|h[1-6])>/gi;
const HTML_TAG = /<\/?(?:b|strong|i|em|u|p|ul|ol|li|span|div|h[1-6]|a)(?:\s+[a-z-]+=(?:"[^"\n]*"|'[^'\n]*'))*\s*>/gi;

function spokenLine(line: string, dashList: boolean): string | null {
  // A horizontal rule, or a table's separator row: nothing to say.
  if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) return null;
  if (line.includes('|') && /^[\s|:-]*-{3}[\s|:-]*$/.test(line)) return null;
  const row = /^\s*\|(.+)\|\s*$/.exec(line);
  if (row) return row[1]!.split('|').map((c) => c.trim()).filter(Boolean).join(', ');
  return line
    // "# 5" alone may be a number sign: a single # before a figure stays.
    .replace(/^\s*(?:#{2,6}\s+|#\s+(?!\d))/, '')
    // "> 18 ans" is a comparison, not a quote.
    .replace(/^\s*>\s+(?!\d)/, '')
    // "- 5 °C" alone may be a minus: a dash before a figure goes only in a list.
    .replace(dashList ? /^\s*[-*•]\s+/ : /^\s*(?:[*•]\s+|-\s+(?!\d))/, '');
}

export function toSpokenText(raw: string): string {
  const text = raw
    .replace(/^\s*```[\w-]*\s*$/gm, '')
    .replace(LINK, spokenLink)
    .replace(/<((?:https?:\/\/|www\.)[^\s<>]+)>/gi, '$1')
    .replace(/(?<![\w@.-])(?:https?:\/\/|www\.(?=[^\s.]+\.))[^\s<>"'«»|]+/gi, domainOf)
    .replace(HTML_BREAK, '\n')
    .replace(HTML_TAG, '');
  const lines = text.split(/\r?\n/);
  const dashList = lines.filter((l) => /^\s*-\s+/.test(l)).length > 1;
  return lines
    .map((l) => spokenLine(l, dashList))
    .filter((l): l is string => l !== null)
    .join('\n')
    // Bold: never next to a figure or another star (2**3, **21*…#).
    .replace(/(?<![\p{N}*])(\*{2,3})(?=[^\s*])([^*\n]*[^\s*])\1(?![\p{N}*])/gu, '$2')
    // Italic: only as a word of its own, never around figures alone (5*3*2, *123*).
    .replace(/(?<![\p{L}\p{N}*#])\*(?=[^\s*])(?![\d\s.,]*\*)([^*\n]*[^\s*])\*(?![\p{L}\p{N}*#])/gu, '$1')
    // Underscores: only around several words (snake_case, __init__ and _id stay).
    .replace(/(?<![\p{L}\p{N}_@.])(_{1,3})(?=[^\s_])([^_\n]*\s[^_\n]*[^\s_])\1(?![\p{L}\p{N}_@])/gu, '$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/** The words to say, or null when there is no usable answer in the text. */
export function spokenAnswer(raw: string): string | null {
  if (isTechnicalText(raw)) return null;
  return toSpokenText(raw) || null;
}
