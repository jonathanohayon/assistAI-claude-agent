#!/usr/bin/env node
// CI log scanner (the repo is PUBLIC, so are its Actions logs): finds anything
// that looks like a provider key, a real e-mail address or a real phone number.
//
//   node scripts/ci/log-scan.mjs --redact          stdin -> stdout, each hit replaced
//                                                   by "[REDACTED <kind>]" (live view)
//   node scripts/ci/log-scan.mjs --scan <dir|file>…  scans the raw logs; prints each hit
//                                                   in a REDACTED form only; exit 1 on
//                                                   any hit, or when nothing was scanned
//
// scripts/ci/run-logged.sh pipes every CI command through --redact and keeps the
// raw output in $CI_LOG_DIR; the last step of every job runs --scan on it.
// Presence control: before --scan trusts its own silence, it checks that it
// DOES see one planted sample of each kind (built at run time, never a literal
// in the repo) and that the mock shapes stay allowed; if not, exit 1.
//
// Allowed (mock data, the repo's rule): e-mails at example.com / .org / .net /
// .test and their subdomains, or any *.test / *.example / *.invalid /
// *.localhost domain; phone numbers in +1555…, or whose digits carry 0000,
// 555 or 1234567 (the fixtures' obvious test ranges). Keys have no allow-list.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

/** Key shapes. Each: [kind, global regex].
 * @type {Array<[string, RegExp]>} */
const KEY_RULES = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  ["openai-style-key", /\bsk-(?:proj-|svcacct-|admin-|ant-)?[A-Za-z0-9_-]{20,}/g],
  ["aws-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/g],
  ["slack-token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
  ["google-key", /\bAIza[0-9A-Za-z_-]{35}/g],
  ["twilio-key", /\bSK[0-9a-fA-F]{32}\b/g],
  ["resend-key", /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}/g],
  ["xai-key", /\bxai-[A-Za-z0-9]{20,}/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  // A key-ish name followed by a long opaque value: api_key=…, SECRET: "…", token=…
  [
    "named-secret",
    /\b[A-Za-z0-9_]*(?:api[_-]?key|secret|token|passw(?:or)?d)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?([A-Za-z0-9+/_-]{24,}={0,2})/gi,
  ],
];

const EMAIL_RE = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})\b/g;
const PHONE_RE = /(?<![\w+])\+[1-9]\d{7,14}(?!\d)/g;

/** A named-secret value that is visibly not a secret: all one character, a
 * placeholder word, or a bare UUID (row ids and dedupe keys such as
 * "client_agent_without_secret:<uuid>" in the app's own alert logs). */
function placeholderValue(v) {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return true;
  return /^(.)\1+$/.test(v) || /mock|fake|dummy|placeholder|example|redacted|x{8}/i.test(v);
}

export function emailAllowed(domain) {
  const d = domain.toLowerCase();
  if (/(^|\.)example\.(com|org|net|test)$/.test(d)) return true;
  return /\.(test|example|invalid|localhost)$/.test(d);
}

export function phoneAllowed(phone) {
  const digits = phone.slice(1);
  return digits.startsWith("1555") || /0000|555|1234567/.test(digits);
}

/** Every leak in `text`.
 * @param {string} text
 * @returns {Array<{ kind: string, value: string, index: number }>} */
export function findLeaks(text) {
  /** @type {Array<{ kind: string, value: string, index: number }>} */
  const out = [];
  for (const [kind, re] of KEY_RULES) {
    for (const m of text.matchAll(re)) {
      if (kind === "named-secret" && placeholderValue(m[1])) continue;
      out.push({ kind, value: m[0], index: m.index });
    }
  }
  for (const m of text.matchAll(EMAIL_RE)) {
    if (!emailAllowed(m[1])) out.push({ kind: "email", value: m[0], index: m.index });
  }
  for (const m of text.matchAll(PHONE_RE)) {
    if (!phoneAllowed(m[0])) out.push({ kind: "phone", value: m[0], index: m.index });
  }
  return out.sort((a, b) => a.index - b.index);
}

/** A form of a hit safe to print: never the value itself. */
export function redacted({ kind, value }) {
  if (kind === "email") {
    const tld = value.slice(value.lastIndexOf(".") + 1);
    return `email ${value[0]}…@….${tld} (${value.length} chars)`;
  }
  if (kind === "phone") return `phone +${value[1]}… (${value.length - 1} digits)`;
  return `${kind} ${value.slice(0, 3)}… (${value.length} chars)`;
}

/** The line with every hit replaced by "[REDACTED <kind>]". */
export function redactLine(line) {
  const leaks = findLeaks(line);
  if (!leaks.length) return line;
  let out = line;
  // Longest first, so a hit inside another (a key inside a named-secret) goes too.
  for (const l of [...leaks].sort((a, b) => b.value.length - a.value.length)) {
    out = out.split(l.value).join(`[REDACTED ${l.kind}]`);
  }
  return out;
}

/** Runtime-built samples for the presence control (never literals in the repo). */
export function plantedSamples() {
  const r = (n, alphabet) => Array.from({ length: n }, (_, i) => alphabet[(i * 7 + 3) % alphabet.length]).join("");
  const alnum = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return {
    leaks: {
      "openai-style-key": ["s", "k", "-"].join("") + r(40, alnum),
      "aws-key": ["AK", "IA"].join("") + r(16, "ABCDEFGHJKLMNPQRSTUVWXYZ234567"),
      "github-token": ["gh", "p_"].join("") + r(36, alnum),
      email: ["jordan.levi", "@", "corp-mail", ".io"].join(""),
      phone: ["+33", "64", "8273916"].join(""),
    },
    allowed: ["tenant@example.test", "browser-01@example.com", "support@bundle-probe.example", "+15550001234", "+972500000000"],
  };
}

/** [] when the sensor sees every planted kind and allows every mock; else the problems. */
export function selfCheck() {
  const { leaks, allowed } = plantedSamples();
  const problems = [];
  for (const [kind, value] of Object.entries(leaks)) {
    if (!findLeaks(`line ${value} end`).some((l) => l.kind === kind)) problems.push(`MISSED planted ${kind}`);
  }
  for (const value of allowed) {
    if (findLeaks(`line ${value} end`).length) problems.push(`flagged a mock value (${value.length} chars)`);
  }
  return problems;
}

function listFiles(p) {
  const st = statSync(p);
  if (st.isFile()) return [p];
  return readdirSync(p, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath ?? e.path, e.name))
    .sort();
}

/** --scan: returns the exit code. */
export function scan(paths, log = console.log) {
  const problems = selfCheck();
  if (problems.length) {
    log(`log-scan: FAIL, the scanner's presence control failed: ${problems.join("; ")}`);
    return 1;
  }
  log("log-scan: presence control ok (every planted kind seen, every mock allowed)");
  const files = paths.flatMap((p) => {
    try {
      return listFiles(p);
    } catch {
      return [];
    }
  });
  let bytes = 0;
  let hits = 0;
  for (const f of files) {
    const lines = readFileSync(f, "utf8").split("\n");
    lines.forEach((line, i) => {
      bytes += line.length + 1;
      for (const l of findLeaks(line)) {
        hits++;
        log(`  ✗ ${path.basename(f)}:${i + 1}: ${redacted(l)}`);
      }
    });
  }
  if (files.length === 0 || bytes === 0) {
    log("log-scan: FAIL, nothing to scan (no log file or only empty ones): silence is not a pass");
    return 1;
  }
  if (hits) {
    log(`log-scan: FAIL, ${hits} hit(s) in ${files.length} log file(s): a key, a real e-mail or a real phone number reached a public log`);
    return 1;
  }
  log(`log-scan: PASS, 0 hits in ${files.length} log file(s), ${bytes} bytes`);
  return 0;
}

async function redactStream() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) process.stdout.write(redactLine(line) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === "--redact") redactStream().catch((e) => {
    console.error(`log-scan --redact: ${e?.message ?? e}`);
    process.exit(1);
  });
  else if (mode === "--scan" && rest.length) process.exit(scan(rest));
  else {
    console.error("usage: log-scan.mjs --redact | --scan <dir|file>…");
    process.exit(2);
  }
}
