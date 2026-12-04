/**
 * Minimal WAV (RIFF, PCM) reader / writer for the worker's audio format:
 * PCM16 mono little-endian at PCM_SAMPLE_RATE (24 kHz).
 *
 * Used by the provider-refusal message (src/refusal-message.ts) to load the
 * committed recordings, and by scripts/generate-refusal-audio.ts to write them.
 */
import { PCM_SAMPLE_RATE } from './tts/types.js';

export interface WavPcm {
  pcm: Buffer;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  durationSec: number;
}

/** Writes a canonical 44-byte-header WAV around PCM16 mono samples. */
export function encodeWav(pcm: Buffer, sampleRate = PCM_SAMPLE_RATE): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * Parses a PCM WAV. Throws on anything that is not RIFF/WAVE PCM with a
 * `fmt ` and a `data` chunk. Walks the chunks, so extra chunks (LIST…) are fine.
 */
export function parseWav(buf: Buffer): WavPcm {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a RIFF/WAVE file');
  }
  let off = 12;
  let fmt: { format: number; channels: number; sampleRate: number; bits: number } | null = null;
  let data: Buffer | null = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (body + size > buf.length) throw new Error(`chunk ${id} overruns the file`);
    if (id === 'fmt ') {
      if (size < 16) throw new Error('fmt chunk too short');
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      data = buf.subarray(body, body + size);
    }
    off = body + size + (size % 2); // chunks are word-aligned
  }
  if (!fmt) throw new Error('no fmt chunk');
  if (!data) throw new Error('no data chunk');
  if (fmt.format !== 1) throw new Error(`not PCM (format ${fmt.format})`);
  const bytesPerSecond = fmt.sampleRate * fmt.channels * (fmt.bits / 8);
  return {
    pcm: data,
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    bitsPerSample: fmt.bits,
    durationSec: bytesPerSecond > 0 ? data.length / bytesPerSecond : 0,
  };
}

/** Parses and requires the worker's format: 24 kHz, mono, 16-bit, non-empty. */
export function parseWorkerWav(buf: Buffer): WavPcm {
  const wav = parseWav(buf);
  if (wav.sampleRate !== PCM_SAMPLE_RATE) throw new Error(`sample rate ${wav.sampleRate}, expected ${PCM_SAMPLE_RATE}`);
  if (wav.channels !== 1) throw new Error(`${wav.channels} channels, expected mono`);
  if (wav.bitsPerSample !== 16) throw new Error(`${wav.bitsPerSample}-bit, expected 16-bit`);
  if (wav.pcm.length < 2) throw new Error('empty audio');
  return wav;
}
