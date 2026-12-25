/**
 * Mono 16-bit PCM WAV codec and level measurement for the timed sound project
 * (specs/sound-timeline.md). Pure: callers do the file I/O.
 */

export const SOUND_SAMPLE_RATES = [44_100, 48_000] as const;
const FLOOR_DBFS = -120;

export class SoundWavError extends Error {}

export interface SoundLevels {
  peakDbfs: number;
  rmsDbfs: number;
}

export function toDbfs(linear: number): number {
  if (!(linear > 0)) return FLOOR_DBFS;
  return Math.max(FLOOR_DBFS, 20 * Math.log10(linear));
}

export function roundDb(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Peak and RMS of float samples (full scale = 1.0). */
export function measureLevels(samples: Float32Array, from = 0, to = samples.length): SoundLevels {
  let peak = 0;
  let sum = 0;
  const end = Math.min(to, samples.length);
  for (let index = Math.max(0, from); index < end; index += 1) {
    const value = samples[index] ?? 0;
    const magnitude = Math.abs(value);
    if (magnitude > peak) peak = magnitude;
    sum += value * value;
  }
  const count = Math.max(1, end - Math.max(0, from));
  return { peakDbfs: roundDb(toDbfs(peak)), rmsDbfs: roundDb(toDbfs(Math.sqrt(sum / count))) };
}

/** Quantize to 16-bit with rounding; returns the clamped count. */
export function quantize16(samples: Float32Array): { pcm: Int16Array; clipped: number } {
  const pcm = new Int16Array(samples.length);
  let clipped = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const value = samples[index] ?? 0;
    if (value > 1 || value < -1) clipped += 1;
    const scaled = Math.round(Math.max(-1, Math.min(1, value)) * 32767);
    pcm[index] = scaled;
  }
  return { pcm, clipped };
}

export function encodeWavMono16(pcm: Int16Array, sampleRate: number): Uint8Array {
  const dataBytes = pcm.length * 2;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  const tag = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) out[offset + index] = text.charCodeAt(index);
  };
  tag(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let index = 0; index < pcm.length; index += 1) view.setInt16(44 + index * 2, pcm[index] ?? 0, true);
  return out;
}

export interface DecodedWav {
  sampleRate: number;
  samples: Float32Array;
}

/** Strict decode: RIFF/WAVE, PCM, mono, 16-bit. Anything else is refused, never converted. */
export function decodeWavMono16(bytes: Uint8Array): DecodedWav {
  if (bytes.length < 44) throw new SoundWavError("Not a WAV file: too short.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (text(0) !== "RIFF" || text(8) !== "WAVE") throw new SoundWavError("Not a WAV file: missing RIFF/WAVE header.");
  let offset = 12;
  let format: { channels: number; rate: number; bits: number; code: number } | undefined;
  while (offset + 8 <= bytes.length) {
    const id = text(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      if (size < 16 || body + 16 > bytes.length) throw new SoundWavError("The fmt chunk is truncated.");
      format = { code: view.getUint16(body, true), channels: view.getUint16(body + 2, true), rate: view.getUint32(body + 4, true), bits: view.getUint16(body + 14, true) };
    } else if (id === "data") {
      if (!format) throw new SoundWavError("The data chunk comes before fmt.");
      if (format.code !== 1 || format.bits !== 16) throw new SoundWavError(`Only 16-bit PCM WAV is supported (got format ${format.code}, ${format.bits} bits).`);
      if (format.channels !== 1) throw new SoundWavError(`Only mono WAV is supported (got ${format.channels} channels); no downmix is done.`);
      if (body + size > bytes.length) throw new SoundWavError("The data chunk is truncated.");
      if (size % 2 !== 0 || size === 0) throw new SoundWavError("The data chunk is empty or misaligned.");
      const samples = new Float32Array(size / 2);
      for (let index = 0; index < samples.length; index += 1) samples[index] = view.getInt16(body + index * 2, true) / 32767;
      return { sampleRate: format.rate, samples };
    }
    offset = body + size + (size % 2);
  }
  throw new SoundWavError("The WAV file has no data chunk.");
}
