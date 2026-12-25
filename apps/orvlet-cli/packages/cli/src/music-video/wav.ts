// WAV decoding for music-video analysis (specs/music-video-assembly.md). Pure: bytes in, mono
// samples out. 8-bit unsigned, 16/24/32-bit signed PCM and 32/64-bit float are supported, including
// WAVE_FORMAT_EXTENSIBLE.

export interface DecodedAudio {
  readonly sampleRate: number;
  readonly channels: number;
  readonly durationSec: number;
  readonly mono: Float32Array;
}

export class WavDecodeError extends Error {}

export function isWav(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WAVE";
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

export function decodeWav(bytes: Uint8Array): DecodedAudio {
  if (!isWav(bytes)) throw new WavDecodeError("Not a RIFF/WAVE file.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let format: { tag: number; channels: number; sampleRate: number; bits: number } | undefined;
  let dataStart = -1;
  let dataLength = 0;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = ascii(bytes, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      let tag = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true);
      const sampleRate = view.getUint32(body + 4, true);
      const bits = view.getUint16(body + 14, true);
      if (tag === 0xfffe && size >= 26) tag = view.getUint16(body + 24, true);
      format = { tag, channels, sampleRate, bits };
    } else if (id === "data") {
      dataStart = body;
      dataLength = Math.min(size, bytes.length - body);
      break;
    }
    offset = body + size + (size % 2);
  }
  if (format === undefined) throw new WavDecodeError("WAV file has no fmt chunk.");
  if (dataStart < 0) throw new WavDecodeError("WAV file has no data chunk.");
  const { tag, channels, sampleRate, bits } = format;
  if (channels < 1 || sampleRate < 1000) throw new WavDecodeError("WAV header is not plausible.");
  const bytesPerSample = bits / 8;
  const isFloat = tag === 3;
  if (!(tag === 1 || isFloat) || !Number.isInteger(bytesPerSample)) {
    throw new WavDecodeError(`Unsupported WAV encoding (tag ${tag}, ${bits} bits).`);
  }
  if (isFloat ? bits !== 32 && bits !== 64 : ![8, 16, 24, 32].includes(bits)) {
    throw new WavDecodeError(`Unsupported WAV sample size: ${bits} bits.`);
  }
  const frames = Math.floor(dataLength / (bytesPerSample * channels));
  const mono = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      const at = dataStart + (frame * channels + channel) * bytesPerSample;
      let value: number;
      if (isFloat) value = bits === 32 ? view.getFloat32(at, true) : view.getFloat64(at, true);
      else if (bits === 8) value = (view.getUint8(at) - 128) / 128;
      else if (bits === 16) value = view.getInt16(at, true) / 32768;
      else if (bits === 24) value = (((view.getUint8(at + 2) << 24) | (view.getUint8(at + 1) << 16) | (view.getUint8(at) << 8)) >> 8) / 8388608;
      else value = view.getInt32(at, true) / 2147483648;
      sum += value;
    }
    mono[frame] = sum / channels;
  }
  return { sampleRate, channels, durationSec: frames / sampleRate, mono };
}

/** 16-bit mono PCM WAV bytes; used by tests and by ffmpeg-decoded audio hand-off. */
export function encodeWav16(samples: Float32Array, sampleRate: number): Uint8Array {
  const out = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(out.buffer);
  const write = (at: number, text: string) => [...text].forEach((c, i) => (out[at + i] = c.charCodeAt(0)));
  write(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  write(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, samples[i] ?? 0)) * 32767), true);
  }
  return out;
}
