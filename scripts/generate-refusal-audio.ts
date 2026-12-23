/**
 * Generates the provider-refusal recordings from assets/refusal/texts.json,
 * at 24 kHz mono PCM16, through an injected synthesiser (RunDeps.synthesize).
 * The committed recordings were made with the worker's former OpenAI TTS
 * driver, removed (models retired 2027-01-06): see NO_DEFAULT_SYNTHESIZER.
 * The files:
 *   - the 3 neutral ones (neutral.{fr,en,he}.wav, `texts`),
 *   - the 18 owner ones (A2b, owner.{generic|credits}.{openai|xai|gemini}.{fr,en,he}.wav,
 *     `owner.<kind>.<provider>.<language>`),
 *   - the 3 mid-call ones (midcall.{fr,en,he}.wav), their text from
 *     src/ending-sentences.ts, not from texts.json.
 *
 * Run by a human, once, never at call time:
 *
 *   npx tsx scripts/generate-refusal-audio.ts --key-file ~/path/openai.key --out ./refusal-audio-out [--only neutral|owner|midcall]
 *
 * Key handling: the key is read ONLY from --key-file, which must be a regular
 * file with mode 600 exactly. A key passed inline (--key, OPENAI_API_KEY in
 * the environment) is refused. The key is never printed: stdout carries only
 * each file name and its duration; errors are scrubbed of the key.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { AudioFrame } from '@livekit/rtc-node';

import { ENDING_SENTENCES } from '../src/ending-sentences.js';
import { scrubSecrets } from '../src/provider-refusal.js';
import {
  OWNER_KINDS,
  REFUSAL_LANGUAGES,
  REFUSAL_PROVIDERS,
  midcallAudioFile,
  ownerRefusalAudioFile,
  refusalAudioFile,
  type RefusalLanguage,
} from '../src/refusal-message.js';
import { PCM_SAMPLE_RATE } from '../src/tts/types.js';
import { encodeWav } from '../src/wav.js';

export const TEXTS_FILE = fileURLToPath(new URL('../assets/refusal/texts.json', import.meta.url));
export const DEFAULT_OUT = './refusal-audio-out';

/** Synthesises `text`; the key is handed over explicitly, never through the caller's env. */
export type Synthesize = (text: string, language: RefusalLanguage, key: string) => Promise<ReadableStream<AudioFrame>>;

export interface RunDeps {
  argv: string[];
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  err: (line: string) => void;
  synthesize?: Synthesize;
  textsFile?: string;
}

const USAGE = 'usage: npx tsx scripts/generate-refusal-audio.ts --key-file <path, mode 600> [--out <folder>] [--only neutral|owner|midcall]';

type Only = 'neutral' | 'owner' | 'midcall';

/** One file to generate: its name, the texts.json key it reads, its language. */
export interface RefusalJob {
  file: string;
  key: string;
  language: RefusalLanguage;
  text: unknown;
}

/** The files to generate, in order: the 3 neutral, the 18 owner, then the 3 mid-call ones. */
export function refusalJobs(parsed: unknown, only?: Only): RefusalJob[] {
  const t = (parsed ?? {}) as { texts?: Record<string, unknown>; owner?: Record<string, Record<string, Record<string, unknown>>> };
  const jobs: RefusalJob[] = [];
  if (only === undefined || only === 'neutral') {
    for (const language of REFUSAL_LANGUAGES) {
      jobs.push({ file: refusalAudioFile(language), key: `texts.${language}`, language, text: t.texts?.[language] });
    }
  }
  if (only === undefined || only === 'owner') {
    for (const kind of OWNER_KINDS) {
      for (const provider of REFUSAL_PROVIDERS) {
        for (const language of REFUSAL_LANGUAGES) {
          jobs.push({
            file: ownerRefusalAudioFile(kind, provider, language),
            key: `owner.${kind}.${provider}.${language}`,
            language,
            text: t.owner?.[kind]?.[provider]?.[language],
          });
        }
      }
    }
  }
  if (only === undefined || only === 'midcall') {
    for (const language of REFUSAL_LANGUAGES) {
      jobs.push({ file: midcallAudioFile(language), key: `midcall.${language}`, language, text: ENDING_SENTENCES.midcall[language] });
    }
  }
  return jobs;
}

/**
 * No default synthesiser any more: the recordings were made with the worker's
 * OpenAI text-to-speech driver, removed because every model it could call is
 * shut down by OpenAI on 2027-01-06. The committed recordings stay valid; a
 * new run needs a synthesiser injected through RunDeps.synthesize (a
 * supported text-to-speech model, chosen when a recording must change).
 */
export const NO_DEFAULT_SYNTHESIZER =
  'no text-to-speech driver for this script: the OpenAI TTS driver was removed (its models are retired on 2027-01-06); inject a synthesizer (RunDeps.synthesize)';

type Args = { keyFile?: string | undefined; out?: string | undefined; only?: string | undefined; inlineKey: boolean; unknown?: string };

function parseArgs(argv: string[]): Args {
  const r: Args = { inlineKey: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const [flag, eq] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const value = (): string | undefined => eq ?? argv[++i];
    if (flag === '--key-file') r.keyFile = value();
    else if (flag === '--out') r.out = value();
    else if (flag === '--only') r.only = value();
    else if (/^--(api-?)?key$/i.test(flag) || /^--openai-?key$/i.test(flag)) {
      r.inlineKey = true;
      if (eq === undefined) i++; // never look at the value
    } else r.unknown ??= flag;
  }
  return r;
}

/** Returns the exit code. Never throws. */
export async function run(deps: RunDeps): Promise<number> {
  let key = '';
  const safe = (text: string): string => {
    let s = text;
    if (key) s = s.split(key).join('[redacted]');
    return scrubSecrets(s);
  };
  try {
    // Refused before any key is read: nothing to synthesise with.
    if (!deps.synthesize) {
      deps.err(`refused: ${NO_DEFAULT_SYNTHESIZER}`);
      return 2;
    }
    const synthesize = deps.synthesize;
    const args = parseArgs(deps.argv);
    if (args.inlineKey) {
      deps.err('refused: a key on the command line ends up in shell history. Put it in a file (chmod 600) and pass --key-file <path>.');
      return 2;
    }
    if (deps.env['OPENAI_API_KEY'] !== undefined) {
      deps.err('refused: OPENAI_API_KEY is set in the environment. Unset it and pass the key with --key-file <path> (chmod 600).');
      return 2;
    }
    if (args.unknown) {
      deps.err(`unknown argument ${args.unknown}\n${USAGE}`);
      return 2;
    }
    if (args.only !== undefined && !['neutral', 'owner', 'midcall'].includes(args.only)) {
      deps.err(`--only must be neutral, owner or midcall\n${USAGE}`);
      return 2;
    }
    if (!args.keyFile) {
      deps.err(`refused: --key-file is required.\n${USAGE}`);
      return 2;
    }
    let mode: number;
    try {
      const st = statSync(args.keyFile);
      if (!st.isFile()) {
        deps.err('refused: --key-file is not a regular file.');
        return 2;
      }
      mode = st.mode & 0o777;
    } catch {
      deps.err('refused: --key-file does not exist.');
      return 2;
    }
    if (mode !== 0o600) {
      deps.err(`refused: --key-file must be mode 600 exactly (it is ${mode.toString(8)}). Run: chmod 600 <path>`);
      return 2;
    }
    key = readFileSync(args.keyFile, 'utf8').trim();
    if (!key) {
      deps.err('refused: --key-file is empty.');
      return 2;
    }

    const parsed: unknown = JSON.parse(readFileSync(deps.textsFile ?? TEXTS_FILE, 'utf8'));
    const jobs = refusalJobs(parsed, args.only as Only | undefined);
    // Every text checked BEFORE the first (paid) TTS call.
    for (const job of jobs) {
      if (typeof job.text !== 'string' || !job.text.trim()) {
        deps.err(`no ${job.key} text`);
        return 1;
      }
    }
    const outDir = resolve(args.out ?? DEFAULT_OUT);
    mkdirSync(outDir, { recursive: true });

    for (const { file: name, language, text: raw } of jobs) {
      const text = raw as string;
      const chunks: Buffer[] = [];
      const reader = (await synthesize(text, language, key)).getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value.sampleRate !== PCM_SAMPLE_RATE || value.channels !== 1) {
          deps.err(`${name}: TTS returned ${value.sampleRate} Hz / ${value.channels} ch, expected ${PCM_SAMPLE_RATE} Hz mono`);
          return 1;
        }
        chunks.push(Buffer.from(value.data.buffer, value.data.byteOffset, value.data.byteLength));
      }
      const pcm = Buffer.concat(chunks);
      if (pcm.length === 0) {
        deps.err(`${name}: TTS returned no audio`);
        return 1;
      }
      writeFileSync(join(outDir, name), encodeWav(pcm));
      deps.out(`${name} ${(pcm.length / 2 / PCM_SAMPLE_RATE).toFixed(2)}s`);
    }
    return 0;
  } catch (e) {
    deps.err(`failed: ${safe((e as Error)?.message ?? String(e))}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await run({
    argv: process.argv.slice(2),
    env: process.env,
    out: (l) => console.log(l),
    err: (l) => console.error(l),
  });
  process.exit(code);
}
