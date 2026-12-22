// Guard: no OpenAI model id on its supplier's retirement list is typed as a
// string literal in the worker's runtime code (agent.ts, config.ts, src/,
// tools/). A default must come from tamara-voice's resolver, never from a
// literal that outlives its model. Comments are not code: they may name ids.
//
// The table carries each id's shutdown date (OpenAI deprecations page). Every
// listed id is forbidden as a literal TODAY, except the pinned ALLOWED
// exceptions. The TRIPWIRE makes each exception dated: an exception still
// present on or after its id's shutdown day fails (expiredExceptions, with
// the process clock; the frozen-clock runs shift it).
// Run with:  npx tsx tests/retiring-models-guard.test.ts
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

/** OpenAI model ids being retired, with their shutdown dates (YYYY-MM-DD). */
export const RETIRING_OPENAI_MODELS: ReadonlyArray<{ id: string; shutdown: string }> = [
  { id: 'gpt-realtime', shutdown: '2027-01-20' },
  { id: 'gpt-realtime-2', shutdown: '2027-06-01' },
  { id: 'whisper-1', shutdown: '2027-02-26' },
  { id: 'gpt-4o-transcribe', shutdown: '2027-02-26' },
  { id: 'gpt-4o-mini-transcribe', shutdown: '2027-02-26' },
  { id: 'gpt-4o-mini-transcribe-2025-12-15', shutdown: '2027-02-26' },
  { id: 'gpt-4o-transcribe-diarize', shutdown: '2027-02-26' },
  // Text-to-speech (/v1/audio/speech): shutdown Jan 6, 2027 (notice Oct 1,
  // 2026); OpenAI names gpt-realtime-2.1-mini as the replacement.
  { id: 'tts-1', shutdown: '2027-01-06' },
  { id: 'tts-1-hd', shutdown: '2027-01-06' },
  { id: 'gpt-4o-mini-tts', shutdown: '2027-01-06' },
  { id: 'gpt-4o-mini-tts-2025-03-20', shutdown: '2027-01-06' },
  { id: 'gpt-4o-mini-tts-2025-12-15', shutdown: '2027-01-06' },
];

/**
 * Explicit exceptions, each pinned to a file, an id and an exact count (a
 * second occurrence fails). The default marker itself is never typed in the
 * worker: it is read as tamara-voice's LEGACY_DEFAULT_OPENAI_MODEL.
 */
const ALLOWED: ReadonlyArray<{ file: string; id: string; count: number; reason: string }> = [
  {
    file: 'src/pricing.ts',
    id: 'gpt-realtime-2',
    count: 1,
    reason: 'rate row: prices a call on that id (an explicit stored choice) until its shutdown; not a default',
  },
  {
    file: 'src/tts/openai.ts',
    id: 'gpt-4o-mini-tts',
    count: 1,
    reason:
      'DATED (2026-12-14): the fallback OpenAI TTS default (used only with no ElevenLabs key, or TTS_ENGINE=openai). ' +
      'Shuts down 2027-01-06; OpenAI names a REALTIME model as the replacement, so the swap is a design question. Remove when decided.',
  },
];

export interface LiteralHit {
  id: string;
  line: number;
}

/** Every string literal (and JSX text) in `source` exactly equal to a listed id. Comments are ignored. */
export function findRetiringLiterals(source: string, ids: readonly string[], fileName = 'x.ts'): LiteralHit[] {
  const set = new Set(ids);
  const kind = fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const hits: LiteralHit[] = [];
  const visit = (node: ts.Node): void => {
    let text: string | undefined;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) text = node.text;
    else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) text = node.text;
    else if (ts.isJsxText(node)) text = node.text.trim();
    if (text !== undefined && set.has(text)) {
      hits.push({ id: text, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

/**
 * The ALLOWED exceptions whose id's shutdown day has come (at `now`): each one
 * must be gone by then. Pure; the dates are UTC midnight of the shutdown day.
 */
export function expiredExceptions(
  allowed: ReadonlyArray<{ file: string; id: string }>,
  table: ReadonlyArray<{ id: string; shutdown: string }>,
  now: number,
): string[] {
  const out: string[] = [];
  for (const a of allowed) {
    const m = table.find((t) => t.id === a.id);
    if (m && now >= Date.parse(`${m.shutdown}T00:00:00Z`)) out.push(`${a.file} "${a.id}" (shutdown ${m.shutdown})`);
  }
  return out;
}

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const IDS = RETIRING_OPENAI_MODELS.map((m) => m.id);

function runtimeFiles(): string[] {
  const out: string[] = [join(ROOT, 'agent.ts'), join(ROOT, 'config.ts')];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !name.endsWith('.d.ts')) out.push(p);
    }
  };
  walk(join(ROOT, 'src'));
  walk(join(ROOT, 'tools'));
  return out;
}

test('the table is well formed: unique ids, valid dates', () => {
  assert.equal(new Set(IDS).size, IDS.length);
  for (const m of RETIRING_OPENAI_MODELS) {
    assert.match(m.shutdown, /^\d{4}-\d{2}-\d{2}$/, m.id);
    assert.ok(!Number.isNaN(Date.parse(m.shutdown)), m.id);
  }
});

test('sensor: the scan finds a planted literal and ignores comments and longer ids', () => {
  const planted = [
    "// a comment naming 'gpt-realtime' is fine",
    '/* whisper-1 in a block comment too */',
    "const ok = 'gpt-realtime-2.1';",
    "const bad = process.env.X ?? 'gpt-realtime';",
    'const t = `whisper-1`;',
    'const obj = { model: "gpt-4o-transcribe" };',
  ].join('\n');
  const hits = findRetiringLiterals(planted, IDS);
  assert.deepEqual(hits, [
    { id: 'gpt-realtime', line: 4 },
    { id: 'whisper-1', line: 5 },
    { id: 'gpt-4o-transcribe', line: 6 },
  ]);
  assert.deepEqual(findRetiringLiterals("const x = 'gpt-realtime-2.1'; // gpt-realtime", IDS), []);
  assert.deepEqual(findRetiringLiterals('const el = <span> gpt-realtime-2 </span>;', IDS, 'x.tsx'), [
    { id: 'gpt-realtime-2', line: 1 },
  ]);
});

test('no retiring OpenAI model id is a literal in the runtime code (except the pinned exceptions)', () => {
  const files = runtimeFiles();
  assert.ok(files.length > 10, 'the scan sees the runtime files');
  const offenders: string[] = [];
  const allowedSeen = new Map<string, number>();
  for (const file of files) {
    const rel = relative(ROOT, file).split('\\').join('/');
    for (const hit of findRetiringLiterals(readFileSync(file, 'utf8'), IDS, file)) {
      const rule = ALLOWED.find((a) => a.file === rel && a.id === hit.id);
      if (rule) {
        const key = `${rel}|${hit.id}`;
        allowedSeen.set(key, (allowedSeen.get(key) ?? 0) + 1);
        continue;
      }
      offenders.push(`${rel}:${hit.line} '${hit.id}'`);
    }
  }
  assert.deepEqual(offenders, [], `retiring model ids typed in runtime code:\n${offenders.join('\n')}`);
  for (const a of ALLOWED) {
    const n = allowedSeen.get(`${a.file}|${a.id}`) ?? 0;
    assert.ok(n <= a.count, `${a.file}: '${a.id}' appears ${n} times, ${a.count} allowed (${a.reason})`);
  }
});

test('tripwire: an exception past its id\'s shutdown day fails (fixed instants, then today)', () => {
  const table = [{ id: 'mock-model', shutdown: '2027-01-06' }];
  const allowed = [{ file: 'src/mock.ts', id: 'mock-model' }];
  // Sensor: the day before → nothing; the shutdown day itself and after → the exception.
  assert.deepEqual(expiredExceptions(allowed, table, Date.parse('2027-01-05T23:59:59Z')), []);
  assert.deepEqual(expiredExceptions(allowed, table, Date.parse('2027-01-06T00:00:00Z')), ['src/mock.ts "mock-model" (shutdown 2027-01-06)']);
  assert.deepEqual(expiredExceptions(allowed, table, Date.parse('2027-03-01T00:00:00Z')).length, 1);
  // An exception for an id not in the table never trips.
  assert.deepEqual(expiredExceptions([{ file: 'x.ts', id: 'other' }], table, Date.parse('2030-01-01T00:00:00Z')), []);
  // Every real exception names an id of the table (else it could never trip).
  for (const a of ALLOWED) assert.ok(RETIRING_OPENAI_MODELS.some((m) => m.id === a.id), `${a.file}: ${a.id} is in the table`);
  // TODAY: no exception is past its id's shutdown.
  assert.deepEqual(expiredExceptions(ALLOWED, RETIRING_OPENAI_MODELS, Date.now()), [], 'an exception outlived its model: remove it');
});
