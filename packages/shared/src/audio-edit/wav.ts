/**
 * RIFF/WAVE reading and writing for the non-destructive audio workspace
 * (specs/audio-editing-and-separation.md). Pure functions over bytes: no file I/O.
 */

export interface PcmAudio {
  sampleRate: number;
  /** One Float32Array per channel; all the same length. Samples are not clamped. */
  channels: Float32Array[];
}

export type WavBitDepth = 16 | 24 | "32f";

export class WavError extends Error {}

const FORMAT_PCM = 1;
const FORMAT_FLOAT = 3;
const FORMAT_EXTENSIBLE = 0xfffe;

export function frameCount(audio: PcmAudio): number {
  return audio.channels[0]?.length ?? 0;
}

export function parseWav(bytes: Uint8Array): PcmAudio {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number): string => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (bytes.length < 44 || tag(0) !== "RIFF" || tag(8) !== "WAVE") {
    throw new WavError("Not a RIFF/WAVE file. Convert the audio to WAV (PCM 16/24-bit or 32-bit float) first.");
  }
  let format = 0;
  let channelCount = 0;
  let sampleRate = 0;
  let bits = 0;
  let dataStart = -1;
  let dataLength = 0;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = tag(offset);
    let size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      format = view.getUint16(body, true);
      channelCount = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
      if (format === FORMAT_EXTENSIBLE && size >= 26) format = view.getUint16(body + 24, true);
    } else if (id === "data") {
      if (body + size > bytes.length) size = bytes.length - body;
      dataStart = body;
      dataLength = size;
      break;
    }
    offset = body + size + (size % 2);
  }
  if (dataStart < 0 || channelCount < 1 || sampleRate < 1) throw new WavError("The WAV file has no readable fmt/data chunks.");
  const supported =
    (format === FORMAT_PCM && (bits === 16 || bits === 24 || bits === 32)) || (format === FORMAT_FLOAT && bits === 32);
  if (!supported) {
    throw new WavError(`Unsupported WAV encoding (format ${format}, ${bits}-bit). Use PCM 16/24/32-bit or 32-bit float.`);
  }
  const bytesPer = bits / 8;
  const frames = Math.floor(dataLength / (bytesPer * channelCount));
  const channels = Array.from({ length: channelCount }, () => new Float32Array(frames));
  let p = dataStart;
  for (let i = 0; i < frames; i += 1) {
    for (let c = 0; c < channelCount; c += 1) {
      let v: number;
      if (format === FORMAT_FLOAT) v = view.getFloat32(p, true);
      else if (bits === 16) v = view.getInt16(p, true) / 32768;
      else if (bits === 24) v = ((view.getUint8(p) | (view.getUint8(p + 1) << 8) | (view.getInt8(p + 2) << 16)) | 0) / 8388608;
      else v = view.getInt32(p, true) / 2147483648;
      (channels[c] as Float32Array)[i] = v;
      p += bytesPer;
    }
  }
  return { sampleRate, channels };
}

/** Encodes audio. Integer depths clamp to full scale; callers decide clipping policy beforehand. */
export function encodeWav(audio: PcmAudio, depth: WavBitDepth): Uint8Array {
  const channelCount = audio.channels.length;
  const frames = frameCount(audio);
  const bytesPer = depth === 16 ? 2 : depth === 24 ? 3 : 4;
  const dataLength = frames * channelCount * bytesPer;
  const out = new Uint8Array(44 + dataLength);
  const view = new DataView(out.buffer);
  const put = (offset: number, text: string): void => {
    for (let i = 0; i < 4; i += 1) out[offset + i] = text.charCodeAt(i);
  };
  put(0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  put(8, "WAVE");
  put(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, depth === "32f" ? FORMAT_FLOAT : FORMAT_PCM, true);
  view.setUint16(22, channelCount, true);
  view.setUint32(24, audio.sampleRate, true);
  view.setUint32(28, audio.sampleRate * channelCount * bytesPer, true);
  view.setUint16(32, channelCount * bytesPer, true);
  view.setUint16(34, bytesPer * 8, true);
  put(36, "data");
  view.setUint32(40, dataLength, true);
  let p = 44;
  for (let i = 0; i < frames; i += 1) {
    for (let c = 0; c < channelCount; c += 1) {
      const v = (audio.channels[c] as Float32Array)[i] as number;
      if (depth === "32f") view.setFloat32(p, v, true);
      else {
        const clamped = Math.max(-1, Math.min(1, v));
        if (depth === 16) view.setInt16(p, Math.round(clamped * 32767), true);
        else {
          const n = Math.round(clamped * 8388607);
          view.setUint8(p, n & 0xff);
          view.setUint8(p + 1, (n >> 8) & 0xff);
          view.setUint8(p + 2, (n >> 16) & 0xff);
        }
      }
      p += bytesPer;
    }
  }
  return out;
}
