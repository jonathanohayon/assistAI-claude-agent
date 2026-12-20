#!/usr/bin/env node
// First step of every CI job: FAIL if the job's environment carries anything
// that could reach a real provider, the web app or a real credential. CI runs
// on mock data only; the repo's Actions settings hold NO secret, and this
// proves no step was handed one.
//
//   node scripts/ci/refuse-provider-env.mjs
//
// Prints only variable NAMES, never a value. The lists cover every provider /
// credential variable this worker reads (src/env.ts, src/openai-key.ts,
// src/realtime-provider.ts, src/tts/*, src/web-api.ts, src/transfer.ts, …)
// plus the other providers and hosting credentials around it.
import { pathToFileURL } from "node:url";

/** The worker's own provider / credential variables. */
export const WORKER_PROVIDER_RE =
  /^(LIVEKIT|TWILIO|RESEND|WHATSAPP|GOOGLE|ELEVENLABS|ELEVEN_LABS|GEMINI|XAI|GROK)|OPENAI|REALTIME_API_KEY|^(INTERNAL_SECRET|SAMPLE_AGENT_SECRET)$/i;
/** The other providers and credentials around the worker or its hosting. */
export const EXTRA_PROVIDER_RE =
  /(^|_)(GEMINI|XAI|ELEVENLABS|HYP|ANTHROPIC|RAILWAY|STRIPE|SENTRY|AWS|DEEPGRAM|CARTESIA|AI_COUSTICS|AICOUSTICS|APOLLO)(_|$)|^(AUTH_SECRET|NEXTAUTH_SECRET|ADMIN_PASSWORD|ADMIN_EMAIL|SECRETS_KEY|ENCRYPTION_KEY|NPM_TOKEN|GH_TOKEN|GITHUB_PAT|DATABASE_URL)$/i;
/** URL-valued names the worker dials: when present they must name a test host. */
const URL_NAMES = /^(APP_URL|REALTIME_API_BASE)$/i;

/** A host that cannot be a real deployment: loopback or a reserved test domain. */
export function testHost(h) {
  const d = h.toLowerCase();
  if (d === "127.0.0.1" || d === "localhost" || d === "::1" || d === "[::1]") return true;
  if (/(^|\.)example\.(com|org|net)$/.test(d)) return true;
  return /(^|\.)(test|example|invalid|localhost)$/.test(d);
}

/** The problems found in `env` (names only). */
export function providerEnvProblems(env) {
  const problems = [];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || v === "") continue;
    if (WORKER_PROVIDER_RE.test(k) || EXTRA_PROVIDER_RE.test(k)) problems.push(`provider or credential variable set: ${k}`);
    if (URL_NAMES.test(k)) {
      let host = "";
      try {
        host = new URL(v).hostname;
      } catch {
        host = "";
      }
      if (!host || !testHost(host)) problems.push(`${k} points at a non-test host`);
    }
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problems = providerEnvProblems(process.env);
  if (problems.length) {
    for (const p of problems) console.log(`  ✗ ${p}`);
    console.log("refuse-provider-env: FAIL, CI runs with mock data only: no provider key, no credential, no non-test APP_URL");
    process.exit(1);
  }
  console.log(`refuse-provider-env: PASS, ${Object.keys(process.env).length} variables checked, no provider key, no credential, no non-test APP_URL`);
}
