// Mouth shapes of the voice avatar from the synthesized speech audio itself (specs/voice-avatar.md,
// "Mouth"). Pure: decodes the WAV the engine rendered for one sentence and turns it into a track of
// 20 ms mouth frames (openness from loudness, shape from the sound's brightness and noisiness). This
// is an audio-driven approximation of visemes, not a phoneme alignment.

export type MouthShape = "rest" | "closed" | "open" | "wide" | "round";

export interface MouthFrame {
  /** 0 (closed) to 1 (fully open). */
  open: number;
  shape: MouthShape;
}

export interface MouthTrack {
  frameSeconds: number;
  durationSeconds: number;
  frames: MouthFrame[];
}

export const MOUTH_FRAME_SECONDS = 0.02;
/** Frames quieter than this share of the sentence's loud level are silence. */
const SILENCE_SHARE = 0.08;
/** A silence this short between sounds is a closed mouth (m, b, p), not rest. */
const CLOSURE_MAX_FRAMES = 6;
// Calibrated on macOS system voices (20 ms frames): back vowels sit near 0.001-0.003, front and open
// vowels 0.004-0.02, fricatives 0.2 and above.
const ROUND_BRIGHTNESS_MAX = 0.004;
const WIDE_BRIGHTNESS_MIN = 0.15;
const WIDE_CROSSING_MIN = 0.2;

export interface DecodedAudio {
  sampleRate: number;
  /** Mono samples in -1…1 (channels averaged). */
  samples: Float32Array;
}

/** Decodes a RIFF WAV with 16/24/32-bit integer PCM or 32-bit float samples; null when it is not one. */
export function decodeWav(bytes: Uint8Array): DecodedAudio | null {
  if (bytes.length < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let format = 0;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let dataOffset = -1;
  let dataLength = 0;
  for (let offset = 12; offset + 8 <= bytes.length; ) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt " && body + 16 <= bytes.length) {
      format = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
      // WAVE_FORMAT_EXTENSIBLE carries the real format in its sub-format GUID.
      if (format === 0xfffe && size >= 26 && body + 26 <= bytes.length) format = view.getUint16(body + 24, true);
    } else if (id === "data") {
      dataOffset = body;
      dataLength = Math.min(size, bytes.length - body);
      break;
    }
    offset = body + size + (size % 2);
  }
  if (dataOffset < 0 || channels < 1 || sampleRate < 1) return null;
  const width = bits / 8;
  if (!((format === 1 && (bits === 16 || bits === 24 || bits === 32)) || (format === 3 && bits === 32))) return null;
  const count = Math.floor(dataLength / (width * channels));
  const samples = new Float32Array(count);
  for (let frame = 0; frame < count; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      const at = dataOffset + (frame * channels + channel) * width;
      if (format === 3) sum += view.getFloat32(at, true);
      else if (bits === 16) sum += view.getInt16(at, true) / 32_768;
      else if (bits === 24) sum += ((view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getInt8(at + 2) << 16)) as number) / 8_388_608;
      else sum += view.getInt32(at, true) / 2_147_483_648;
    }
    samples[frame] = sum / channels;
  }
  return { sampleRate, samples };
}

function percentile(values: number[], share: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]!;
}

/**
 * The mouth track of one sentence: per 20 ms frame, loudness (RMS) against the sentence's own loud
 * level gives openness; brightness (energy of the sample-to-sample difference over the energy) and
 * the zero-crossing rate pick the shape: noisy and bright is wide (s, sh, f, ee), dark is round
 * (oo, oh), otherwise open (ah). Short silences between sounds are a closed mouth, longer ones rest.
 */
export function mouthTrack(audio: DecodedAudio, frameSeconds = MOUTH_FRAME_SECONDS): MouthTrack {
  const size = Math.max(1, Math.round(audio.sampleRate * frameSeconds));
  const count = Math.floor(audio.samples.length / size);
  const measures: Array<{ rms: number; brightness: number; crossings: number }> = [];
  for (let index = 0; index < count; index += 1) {
    let energy = 0;
    let difference = 0;
    let crossings = 0;
    let previous = audio.samples[index * size] ?? 0;
    for (let i = index * size; i < (index + 1) * size; i += 1) {
      const sample = audio.samples[i]!;
      energy += sample * sample;
      difference += (sample - previous) * (sample - previous);
      if ((sample >= 0) !== (previous >= 0)) crossings += 1;
      previous = sample;
    }
    measures.push({ rms: Math.sqrt(energy / size), brightness: energy > 0 ? difference / energy / 4 : 0, crossings: crossings / size });
  }
  const loud = percentile(measures.map((measure) => measure.rms), 0.95) || 1;
  const frames: MouthFrame[] = measures.map((measure) => {
    const level = measure.rms / loud;
    if (level < SILENCE_SHARE) return { open: 0, shape: "rest" as const };
    const open = Math.min(1, Math.max(0.15, (level - SILENCE_SHARE) / (1 - SILENCE_SHARE)));
    if (measure.brightness >= WIDE_BRIGHTNESS_MIN || measure.crossings >= WIDE_CROSSING_MIN) return { open: Math.min(open, 0.45), shape: "wide" as const };
    if (measure.brightness <= ROUND_BRIGHTNESS_MAX) return { open: Math.min(open, 0.7), shape: "round" as const };
    return { open, shape: "open" as const };
  });
  // Short gaps between sounds close the lips; leading, trailing and long gaps rest.
  for (let start = 0; start < frames.length; ) {
    if (frames[start]!.shape !== "rest") {
      start += 1;
      continue;
    }
    let end = start;
    while (end < frames.length && frames[end]!.shape === "rest") end += 1;
    if (start > 0 && end < frames.length && end - start <= CLOSURE_MAX_FRAMES) for (let i = start; i < end; i += 1) frames[i] = { open: 0, shape: "closed" };
    start = end;
  }
  // Release: an opening may close over two frames instead of snapping shut.
  for (let index = 1; index < frames.length; index += 1) {
    const before = frames[index - 1]!;
    const frame = frames[index]!;
    if (frame.open < before.open * 0.5 && frame.shape !== "closed") frames[index] = { ...frame, open: Math.max(frame.open, before.open * 0.5) };
  }
  return { frameSeconds, durationSeconds: audio.samples.length / audio.sampleRate, frames };
}

/** The mouth at playback time `seconds`; rest before the start and after the end. */
export function mouthAt(track: MouthTrack | null, seconds: number): MouthFrame {
  if (!track || !Number.isFinite(seconds) || seconds < 0) return { open: 0, shape: "rest" };
  return track.frames[Math.floor(seconds / track.frameSeconds)] ?? { open: 0, shape: "rest" };
}
