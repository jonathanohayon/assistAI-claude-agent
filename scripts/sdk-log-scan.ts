/**
 * Scans the INSTALLED LiveKit SDK (dist of @livekit/agents, its openai / google
 * / xai plugins, @livekit/rtc-node) for pino logger calls, and lists the
 * message templates they log.
 *
 * Used for two things:
 *   - `npx tsx scripts/sdk-log-scan.ts --write` regenerates
 *     src/sdk-log-templates.ts (the exact `msg` strings the stdout filter keeps:
 *     src/pii-stdout-filter.ts);
 *   - tests/sdk-log-deny.test.ts re-scans and fails (driftMessage) when the
 *     installed SDK's templates or logged keys differ from the generated lists
 *     (an SDK upgrade).
 *
 * A message is a TEMPLATE only when it is a plain string literal (no `${}`, no
 * `+`, no variable) and pino will not interpolate it (no %s / %d / %o / %j / %i
 * / %f / %O placeholder followed by an extra argument). Everything else may
 * carry a runtime value (rtc-node's room.cjs puts a participant identity in its
 * message) and is replaced on stdout by a fixed text.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

const PACKAGES = ['agents', 'agents-plugin-openai', 'agents-plugin-google', 'agents-plugin-xai', 'rtc-node'] as const;
const LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
const PLACEHOLDER = /%[sdifjoO]/;

export interface SdkLogCall {
  file: string;
  line: number;
  /** literal | template | concat | dynamic (+format when extra args follow the message). */
  msgKind: string;
  /** The message's value when it is a literal; its source text otherwise. */
  msg: string;
  /** Keys of an object-literal first argument (nested as a.b); `<dynamic>` for a non-literal object. */
  keys: string[];
}

function walk(dir: string, acc: string[]): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (/\.c?js$/.test(e.name) && !/\.test\.c?js$/.test(e.name)) acc.push(p);
  }
  return acc;
}

/** Every pino logger call in the installed SDK packages under `nodeModules`. */
export function scanSdkLogCalls(nodeModules: string): SdkLogCall[] {
  const out: SdkLogCall[] = [];
  for (const pkg of PACKAGES) {
    const base = path.join(nodeModules, '@livekit', pkg, 'dist');
    // The SDK packages ship .js (ESM) + .cjs twins: read the .js. rtc-node's
    // code is in .cjs (its index.js is a bundle entry without logger calls).
    const ext = pkg === 'rtc-node' ? '.cjs' : '.js';
    for (const file of walk(base, []).filter((f) => f.endsWith(ext))) {
      const text = readFileSync(file, 'utf8');
      if (!/\.(trace|debug|info|warn|error|fatal)\(/.test(text)) continue;
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const visit = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && LEVELS.has(n.expression.name.text)) {
          const recv = n.expression.expression.getText(sf);
          if (/log/i.test(recv) && recv !== 'console') out.push(describe(n, sf, path.relative(nodeModules, file)));
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
  }
  return out;
}

const isStringish = (e: ts.Expression) =>
  ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) || ts.isTemplateExpression(e) || ts.isBinaryExpression(e);

function describe(n: ts.CallExpression, sf: ts.SourceFile, file: string): SdkLogCall {
  const args = n.arguments;
  const keys: string[] = [];
  let msgArg: ts.Expression | undefined;
  let extra = 0;
  const first = args[0];
  if (first && !isStringish(first)) {
    if (ts.isObjectLiteralExpression(first)) collectKeys(first, '', keys, sf);
    else keys.push('<dynamic>');
    msgArg = args[1];
    extra = Math.max(0, args.length - 2);
  } else {
    msgArg = first;
    extra = Math.max(0, args.length - 1);
  }
  let msgKind = 'none';
  let msg = '';
  if (msgArg) {
    if (ts.isStringLiteral(msgArg) || ts.isNoSubstitutionTemplateLiteral(msgArg)) {
      msgKind = 'literal';
      msg = msgArg.text;
    } else {
      msgKind = ts.isTemplateExpression(msgArg) ? 'template' : ts.isBinaryExpression(msgArg) ? 'concat' : 'dynamic';
      msg = msgArg.getText(sf);
    }
  }
  if (extra > 0) msgKind += '+format';
  return { file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, msgKind, msg, keys };
}

function collectKeys(obj: ts.ObjectLiteralExpression, prefix: string, keys: string[], sf: ts.SourceFile): void {
  for (const p of obj.properties) {
    if (ts.isSpreadAssignment(p)) {
      keys.push(`${prefix}...${p.expression.getText(sf)}`);
      continue;
    }
    if (!p.name) continue;
    const name = ts.isComputedPropertyName(p.name)
      ? `[${p.name.expression.getText(sf)}]`
      : ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isPrivateIdentifier(p.name)
        ? p.name.text
        : p.name.getText(sf);
    keys.push(prefix + name);
    if (ts.isPropertyAssignment(p) && ts.isObjectLiteralExpression(p.initializer)) collectKeys(p.initializer, `${prefix}${name}.`, keys, sf);
  }
}

/** The messages pino prints verbatim: a literal, and no placeholder pino would fill from an extra argument. */
export function knownTemplates(calls: SdkLogCall[]): string[] {
  const set = new Set<string>();
  for (const c of calls) {
    if (c.msgKind === 'literal' || (c.msgKind === 'literal+format' && !PLACEHOLDER.test(c.msg))) set.add(c.msg);
  }
  return [...set].sort();
}

/** Every key the SDK's logger calls pass (sorted, unique): the surface SDK_ALLOWED_KEYS is reviewed against. */
export function loggedKeys(calls: SdkLogCall[]): string[] {
  return [...new Set(calls.flatMap((c) => c.keys))].sort();
}

/** The instruction a drift failure prints, verbatim. */
export const DRIFT_INSTRUCTION =
  'SDK log surface changed: run `npx tsx scripts/sdk-log-scan.ts --write`, then review the diff of new keys / templates in src/sdk-log-templates.ts and SDK_ALLOWED_KEYS before committing';

/** null when the generated lists match the scan; else the instruction + what was added / removed. */
export function driftMessage(
  scanned: { templates: string[]; keys: string[] },
  generated: { templates: Iterable<string>; keys: Iterable<string> },
): string | null {
  const diff = (now: string[], was: Iterable<string>) => {
    const w = new Set(was);
    const n = new Set(now);
    return { added: now.filter((x) => !w.has(x)), removed: [...w].filter((x) => !n.has(x)) };
  };
  const t = diff(scanned.templates, generated.templates);
  const k = diff(scanned.keys, generated.keys);
  if (!t.added.length && !t.removed.length && !k.added.length && !k.removed.length) return null;
  const show = (xs: string[]) => (xs.length ? xs.slice(0, 20).map((x) => JSON.stringify(x)).join(', ') + (xs.length > 20 ? ` (+${xs.length - 20})` : '') : '-');
  return (
    `${DRIFT_INSTRUCTION}\n` +
    `  new keys: ${show(k.added)}\n  removed keys: ${show(k.removed)}\n` +
    `  new templates: ${show(t.added)}\n  removed templates: ${show(t.removed)}`
  );
}

export function renderTemplatesModule(templates: string[], keys: string[]): string {
  return (
    '// GENERATED by scripts/sdk-log-scan.ts --write from the installed LiveKit SDK\n' +
    '// (@livekit/agents, agents-plugin-openai / google / xai, rtc-node). Do not edit.\n' +
    '// The exact pino `msg` strings the stdout filter keeps (src/pii-stdout-filter.ts).\n' +
    'export const SDK_LOG_TEMPLATES: ReadonlySet<string> = new Set([\n' +
    templates.map((t) => `  ${JSON.stringify(t)},\n`).join('') +
    ']);\n\n' +
    '// Every key the SDK logger calls pass (review SDK_ALLOWED_KEYS against it). Not an allow-list.\n' +
    'export const SDK_LOGGED_KEYS: readonly string[] = [\n' +
    keys.map((k) => `  ${JSON.stringify(k)},\n`).join('') +
    '];\n'
  );
}

const here = path.dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const calls = scanSdkLogCalls(path.join(here, '..', 'node_modules'));
  const templates = knownTemplates(calls);
  const keys = loggedKeys(calls);
  if (process.argv.includes('--write')) {
    writeFileSync(path.join(here, '..', 'src', 'sdk-log-templates.ts'), renderTemplatesModule(templates, keys));
  }
  console.log(`sdk-log-scan: ${calls.length} logger calls, ${templates.length} known templates, ${keys.length} keys`);
}
