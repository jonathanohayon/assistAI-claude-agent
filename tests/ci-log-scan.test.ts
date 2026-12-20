// The CI log scanner (scripts/ci/log-scan.mjs) and the CI provider-env
// refusal (scripts/ci/refuse-provider-env.mjs), ported from the web repo's
// CI. The repo is public, so are
// its Actions logs: a key, a real e-mail or a real phone number in a log must
// FAIL the job, while the mock shapes (example.com / example.test e-mails,
// +1555… and the fixtures' test ranges) stay allowed.
//   - PRESENCE CONTROL: a planted key, a real-looking e-mail and a real-looking
//     phone (all built at run time: no such literal in the repo) ARE detected,
//     in a line, in a file (--scan) and in the live filter (--redact);
//   - the mocks are allowed; the printed form never carries the planted value;
//   - an empty log dir is a FAIL (silence is not a pass).
// This file prints only "ok" lines: it runs under the scanner in CI itself.
//
// Run with:  npx tsx tests/ci-log-scan.test.ts

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { emailAllowed, findLeaks, phoneAllowed, plantedSamples, redactLine, redacted, scan, selfCheck } from "../scripts/ci/log-scan.mjs";
import { providerEnvProblems } from "../scripts/ci/refuse-provider-env.mjs";

let groups = 0;
const ok = (m: string) => {
  groups++;
  console.log(`  ok - ${m}`);
};

// Runtime-built values (never literals in the repo).
const j = (...p: string[]) => p.join("");
const KEYS: Record<string, string> = {
  "openai-style-key": j("s", "k-", "proj-", "Q7wPz2Lm9Xc4Vb8Nn1Rt5Yh3Jk6Gf0Dd"),
  "aws-key": j("AK", "IA", "Z7Q2W4E6R8T3Y5U9"),
  "github-token": j("gh", "p_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"),
  "google-key": j("AI", "za", "Sy", "B1c2D3e4F5g6H7i8J9k0L1m2N3o4P5q6r"),
  "twilio-key": j("S", "K", "0123456789abcdef0123456789abcdef"),
  "resend-key": j("r", "e_", "Ab12Cd34", "_", "Ef56Gh78Ij90Kl12Mn34"),
  "xai-key": j("x", "ai-", "Zq9Wx8Ec7Rv6Tb5Yn4Um3Ik2Ol1Pa0"),
  "private-key": j("-----BEGIN ", "RSA PRIVATE", " KEY-----"),
  "named-secret": j("OPENAI_API_", "KEY=", "Hq8Lz3Vw7Np2Rx6Tc1Yb5Km9Js4"),
};
const REAL_EMAIL = j("dana.cohen", "@", "acme-salon", ".co.il");
const REAL_PHONE = j("+972", "54", "8213976");
const MOCKS = ["tenant@example.test", "browser-07@example.com", "a@leads.example.com", "support@bundle-probe.example", "+15550001234", "+972500000000", "+33100000009"];

// 1. Presence control: every planted kind is detected.
for (const [kind, value] of Object.entries(KEYS)) {
  const hits = findLeaks(`step 3: ${value} (done)`);
  assert.ok(hits.some((h: { kind: string }) => h.kind === kind), `planted ${kind} must be detected`);
}
assert.deepEqual(findLeaks(`to ${REAL_EMAIL}.`).map((h: { kind: string }) => h.kind), ["email"]);
assert.deepEqual(findLeaks(`call ${REAL_PHONE} now`).map((h: { kind: string }) => h.kind), ["phone"]);
ok(`presence control: ${Object.keys(KEYS).length} planted key shapes, a real-looking e-mail and phone are detected`);

// 2. The mocks are allowed (and so is ordinary build / test output).
for (const m of MOCKS) assert.deepEqual(findLeaks(`seed ${m} ok`), [], `mock must be allowed (${m.length} chars)`);
assert.equal(emailAllowed("example.com"), true);
assert.equal(emailAllowed("acme-salon.co.il"), false);
assert.equal(phoneAllowed("+15559876543"), true);
assert.equal(phoneAllowed(REAL_PHONE), false);
for (const line of [
  "added 812 packages, and audited 813 packages in 21s",
  "next@16.4.6 react@19.2.4 eslint-config-next@16.4.6",
  "AUTH_SECRET=<generated, not printed>",
  "token: mock-token-for-tests-xxxxxxxxxxxxxxxx",
  "  ✓ Compiled successfully in 41s",
  "commit 3d3c42e5aac5ba805825da76410c181273ba90b1",
  "  key: 'client_agent_without_secret:00000000-0000-4000-8000-00000000000a',",
]) {
  assert.deepEqual(findLeaks(line), [], `ordinary output must be allowed: ${line.slice(0, 30)}`);
}
ok(`${MOCKS.length} mock values and ordinary build / test output are allowed`);

// 3. The printed forms never carry the planted value.
const all = [...Object.values(KEYS), REAL_EMAIL, REAL_PHONE];
for (const v of all) {
  for (const h of findLeaks(`x ${v} y`)) {
    const shown = redacted(h);
    assert.ok(!shown.includes(v), `the redacted form must not carry the value (${h.kind})`);
    assert.ok(shown.length < v.length + 40);
  }
  const line = redactLine(`x ${v} y`);
  assert.ok(!line.includes(v), "the live filter must remove the value");
  assert.match(line, /\[REDACTED [a-z-]+\]/);
}
ok("the redacted forms (scan report and live filter) never carry a planted value");

// 4. --scan on files: a planted hit FAILS, a clean log PASSES, no log FAILS; nothing printed carries a value.
const dir = mkdtempSync(path.join(tmpdir(), "ci-log-scan-"));
try {
  const printed: string[] = [];
  const capture = (s: string) => printed.push(s);
  const clean = path.join(dir, "clean");
  const dirty = path.join(dir, "dirty");
  const empty = path.join(dir, "empty");
  mkdirSync(clean);
  mkdirSync(dirty);
  mkdirSync(empty);
  writeFileSync(path.join(clean, "unit.log"), `› npm test\n${MOCKS.join("\n")}\n648 test files passed\n`);
  assert.equal(scan([clean], capture), 0);
  assert.ok(printed.some((l) => l.startsWith("log-scan: PASS")));
  // dirty: each class alone fails
  for (const v of [KEYS["openai-style-key"], REAL_EMAIL, REAL_PHONE]) {
    writeFileSync(path.join(dirty, "unit.log"), `line one\nprinted ${v}\n`);
    printed.length = 0;
    assert.equal(scan([dirty], capture), 1);
    assert.ok(printed.some((l) => l.includes("unit.log:2:")));
    assert.ok(printed.every((l) => !l.includes(v)), "the scan report must not echo the value");
  }
  // empty
  printed.length = 0;
  assert.equal(scan([empty], capture), 1);
  assert.ok(printed.some((l) => l.includes("nothing to scan")));
  printed.length = 0;
  assert.equal(scan([path.join(dir, "does-not-exist")], capture), 1);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
ok("--scan: a planted key / e-mail / phone FAILS with a redacted line, a clean log PASSES, no log FAILS");

// 5. The scanner's own self-check passes, and its planted samples are not literals of this repo.
assert.deepEqual(selfCheck(), []);
const samples = plantedSamples();
assert.equal(Object.keys(samples.leaks).length, 5);
ok("the scanner's run-time presence control passes");

// 6. Provider-env refusal (first CI step): every provider / credential name the
// worker reads FAILS, so does an APP_URL / REALTIME_API_BASE on a real host;
// a clean env and test hosts pass; only names are reported, never a value.
const base = { PATH: "/usr/bin", HOME: "/home/runner", CI: "true", GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", TZ: "UTC", AGENT_NAME: "ci-test-agent", REALTIME_PROVIDER: "openai", TTS_ENGINE: "openai" };
assert.deepEqual(providerEnvProblems(base), []);
assert.deepEqual(providerEnvProblems({ ...base, APP_URL: "http://127.0.0.1:3999" }), []);
assert.deepEqual(providerEnvProblems({ ...base, APP_URL: "https://web.example.test" }), []);
const REFUSED = [
  "OPENAI_API_KEY", "REALTIME_API_KEY", "LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET", "GEMINI_API_KEY",
  "GOOGLE_API_KEY", "GOOGLE_REFRESH_TOKEN", "XAI_API_KEY", "TWILIO_AUTH_TOKEN", "ELEVENLABS_API_KEY", "RESEND_API_KEY",
  "INTERNAL_SECRET", "SAMPLE_AGENT_SECRET", "RAILWAY_TOKEN", "HYP_PASSWORD", "AUTH_SECRET", "DATABASE_URL",
];
const SECRET_VALUE = j("v4lue-", "never-", "printed");
for (const k of REFUSED) {
  const p = providerEnvProblems({ ...base, [k]: SECRET_VALUE });
  assert.equal(p.length, 1, `${k} must be refused`);
  assert.ok(p[0].includes(k) && !p[0].includes(SECRET_VALUE), "only the name is reported");
}
for (const k of ["APP_URL", "REALTIME_API_BASE"]) {
  const p = providerEnvProblems({ ...base, [k]: j("https://", "app.real-host", ".com/api") });
  assert.equal(p.length, 1, `${k} on a real host must be refused`);
  assert.ok(!p[0].includes("real-host"), "the URL is never echoed");
  assert.equal(providerEnvProblems({ ...base, [k]: "not a url" }).length, 1, `an unparsable ${k} is refused`);
}
ok(`provider-env refusal: ${REFUSED.length} provider / credential names and a real-host APP_URL / REALTIME_API_BASE are refused, a clean env passes`);

console.log(`\nci log scan: ${groups} groups passed`);
