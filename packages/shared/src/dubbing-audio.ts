/**
 * PCM, 16-bit WAV codec and the background-preserving dub mix with its measurements
 * (specs/timed-dialogue-dubbing.md). Pure: no I/O.
 */

// ----------------------------------------------------------------------------------------------------
// PCM and WAV

export interface Pcm {
  readonly sampleRate: number;
  /** One Float32Array per channel, samples in [-1, 1]. All channels have the same length. */
  readonly channels: Float32Array[];
}

export class WavError extends Error {}

export function pcmFrames(pcm: Pcm): number {
  return pcm.channels[0]?.length ?? 0;
}

export function pcmDurationMs(pcm: Pcm): number {
  return (pcmFrames(pcm) / pcm.sampleRate) * 1000;
}

/** Parses 16-bit PCM WAV (including WAVE_FORMAT_EXTENSIBLE PCM). Anything else is a `WavError`. */
export function parsePcm16Wav(bytes: Uint8Array): Pcm {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (bytes.byteLength < 44 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new WavError("Not a RIFF/WAVE file.");
  let offset = 12;
  let format: { channels: number; sampleRate: number; bits: number; code: number } | undefined;
  let data: { start: number; length: number } | undefined;
  while (offset + 8 <= bytes.byteLength) {
    const name = tag(offset);
    let size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (name === "data") {
      // Streamed WAV files may declare 0 or 0xFFFFFFFF; the data then runs to the end of the file.
      if (size === 0 || size === 0xffffffff || body + size > bytes.byteLength) size = bytes.byteLength - body;
      data = { start: body, length: size };
      break;
    }
    if (name === "fmt ") {
      if (size < 16) throw new WavError("Malformed fmt chunk.");
      let code = view.getUint16(body, true);
      if (code === 0xfffe && size >= 26) code = view.getUint16(body + 24, true);
      format = {
        code,
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bits: view.getUint16(body + 14, true),
      };
    }
    offset = body + size + (size % 2);
  }
  if (!format || !data) throw new WavError("The WAV file has no fmt or data chunk.");
  if (format.code !== 1 || format.bits !== 16) throw new WavError("Only 16-bit PCM WAV is supported.");
  if (format.channels < 1 || format.channels > 8) throw new WavError("Unsupported channel count.");
  const frames = Math.floor(data.length / (2 * format.channels));
  const channels = Array.from({ length: format.channels }, () => new Float32Array(frames));
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < format.channels; channel += 1) {
      channels[channel]![frame] = view.getInt16(data.start + (frame * format.channels + channel) * 2, true) / 32768;
    }
  }
  return { sampleRate: format.sampleRate, channels };
}

export function encodePcm16Wav(pcm: Pcm): Uint8Array {
  const frames = pcmFrames(pcm);
  const channelCount = pcm.channels.length;
  const dataBytes = frames * channelCount * 2;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  const put = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) out[offset + index] = text.charCodeAt(index);
  };
  put(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  put(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channelCount, true);
  view.setUint32(24, pcm.sampleRate, true);
  view.setUint32(28, pcm.sampleRate * channelCount * 2, true);
  view.setUint16(32, channelCount * 2, true);
  view.setUint16(34, 16, true);
  put(36, "data");
  view.setUint32(40, dataBytes, true);
  let position = 44;
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channelCount; channel += 1) {
      const value = Math.max(-1, Math.min(1, pcm.channels[channel]![frame]!));
      view.setInt16(position, Math.round(value < 0 ? value * 32768 : value * 32767), true);
      position += 2;
    }
  }
  return out;
}

/** Linear-interpolation resampling of one channel. Adequate for speech placed under a mix. */
export function resampleLinear(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return samples;
  const length = Math.max(1, Math.round((samples.length * to) / from));
  const out = new Float32Array(length);
  const ratio = from / to;
  for (let index = 0; index < length; index += 1) {
    const position = index * ratio;
    const base = Math.floor(position);
    const fraction = position - base;
    const a = samples[Math.min(base, samples.length - 1)] ?? 0;
    const b = samples[Math.min(base + 1, samples.length - 1)] ?? 0;
    out[index] = a + (b - a) * fraction;
  }
  return out;
}

export function monoOf(pcm: Pcm): Float32Array {
  if (pcm.channels.length === 1) return pcm.channels[0]!;
  const frames = pcmFrames(pcm);
  const out = new Float32Array(frames);
  for (const channel of pcm.channels) for (let index = 0; index < frames; index += 1) out[index]! += channel[index]!;
  for (let index = 0; index < frames; index += 1) out[index]! /= pcm.channels.length;
  return out;
}

/** Removes leading and trailing samples below `thresholdDb`, keeping `padMs` of margin. */
export function trimSilence(
  samples: Float32Array,
  sampleRate: number,
  options: { thresholdDb?: number; padMs?: number } = {},
): { samples: Float32Array; leadingMs: number } {
  const threshold = 10 ** ((options.thresholdDb ?? -48) / 20);
  const pad = Math.round(((options.padMs ?? 8) / 1000) * sampleRate);
  let first = 0;
  while (first < samples.length && Math.abs(samples[first]!) < threshold) first += 1;
  if (first === samples.length) return { samples: new Float32Array(0), leadingMs: 0 };
  let last = samples.length - 1;
  while (last > first && Math.abs(samples[last]!) < threshold) last -= 1;
  const start = Math.max(0, first - pad);
  const end = Math.min(samples.length, last + 1 + pad);
  return { samples: samples.slice(start, end), leadingMs: (start / sampleRate) * 1000 };
}

export function rmsDb(samples: Float32Array, from = 0, to = samples.length): number {
  const a = Math.max(0, from);
  const b = Math.min(samples.length, to);
  if (b <= a) return -Infinity;
  let sum = 0;
  for (let index = a; index < b; index += 1) sum += samples[index]! * samples[index]!;
  const rms = Math.sqrt(sum / (b - a));
  return rms === 0 ? -Infinity : 20 * Math.log10(rms);
}

// ----------------------------------------------------------------------------------------------------
// Mixing

export interface DubClip {
  readonly segmentId: string;
  readonly startMs: number;
  /** The slot's end; the duck span extends to the clip's end when the clip overflows it. */
  readonly slotEndMs: number;
  readonly samples: Float32Array;
  readonly sampleRate: number;
}

export interface MixReport {
  readonly mode: "stem" | "duck" | "mute";
  readonly sampleRate: number;
  readonly channels: number;
  readonly durationMs: number;
  readonly duckSpans: { startMs: number; endMs: number }[];
  /** Largest absolute difference from the background outside every duck span (0 means untouched). */
  readonly backgroundMaxDiffOutsideSpeech: number;
  /** Mean background attenuation inside duck spans, dB (positive = quieter). `null` when not measured. */
  readonly backgroundAttenuationInsideDb: number | null;
  readonly dubGain: number;
  readonly peak: number;
}

/**
 * Mixes dub clips over `background` (the stem, or the original mix for `duck`). For `mute` the background
 * is silent. Ramps lie inside the spans, so the background outside speech is bit-exact.
 */
export function mixDub(options: {
  background: Pcm;
  clips: readonly DubClip[];
  mode: "stem" | "duck" | "mute";
  duckDb: number;
  fadeMs: number;
}): { pcm: Pcm; report: MixReport } {
  const { background, clips, mode } = options;
  const rate = background.sampleRate;
  const frames = pcmFrames(background);
  const toFrame = (valueMs: number) => Math.max(0, Math.min(frames, Math.round((valueMs / 1000) * rate)));
  const placed = clips.map((clip) => {
    const samples = resampleLinear(clip.samples, clip.sampleRate, rate);
    const start = toFrame(clip.startMs);
    const end = Math.min(frames, start + samples.length);
    return { clip, samples, start, end, spanEnd: Math.max(end, toFrame(clip.slotEndMs)) };
  });
  // Background envelope.
  const envelope = new Float32Array(frames).fill(mode === "mute" ? 0 : 1);
  const spans: { startMs: number; endMs: number }[] = [];
  if (mode === "duck") {
    const floor = 10 ** (-options.duckDb / 20);
    const ramp = Math.max(1, Math.round((options.fadeMs / 1000) * rate));
    for (const item of placed) {
      const a = item.start;
      const b = item.spanEnd;
      if (b <= a) continue;
      spans.push({ startMs: (a / rate) * 1000, endMs: (b / rate) * 1000 });
      for (let index = a; index < b; index += 1) {
        const edge = Math.min(index - a, b - 1 - index);
        const level = edge >= ramp ? floor : 1 - (1 - floor) * (edge / ramp);
        if (level < envelope[index]!) envelope[index] = level;
      }
    }
  }
  const channelCount = background.channels.length;
  const dub = new Float32Array(frames);
  for (const item of placed) {
    for (let index = 0; index < item.end - item.start; index += 1) dub[item.start + index]! += item.samples[index]!;
  }
  // Largest dub gain (<= 1) that keeps the mix below full scale.
  let gain = 1;
  const ceiling = 0.99;
  const fits = (candidate: number) => {
    for (let index = 0; index < frames; index += 1) {
      const d = dub[index]! * candidate;
      if (d === 0) continue;
      for (let channel = 0; channel < channelCount; channel += 1) {
        if (Math.abs(background.channels[channel]![index]! * envelope[index]! + d) > ceiling) return false;
      }
    }
    return true;
  };
  if (!fits(1)) {
    let low = 0;
    let high = 1;
    for (let step = 0; step < 14; step += 1) {
      const mid = (low + high) / 2;
      if (fits(mid)) low = mid;
      else high = mid;
    }
    gain = low;
  }
  let peak = 0;
  const channels = background.channels.map((channel) => {
    const out = new Float32Array(frames);
    for (let index = 0; index < frames; index += 1) {
      const value = channel[index]! * envelope[index]! + dub[index]! * gain;
      out[index] = value;
      if (Math.abs(value) > peak) peak = Math.abs(value);
    }
    return out;
  });
  const mix: Pcm = { sampleRate: rate, channels };
  // Measurements against the (unprocessed) background.
  const inside = new Uint8Array(frames);
  for (const item of placed) inside.fill(1, item.start, Math.max(item.end, item.spanEnd));
  let maxDiff = 0;
  let sumBg = 0;
  let sumMixMinusDub = 0;
  let countInside = 0;
  for (let index = 0; index < frames; index += 1) {
    for (let channel = 0; channel < channelCount; channel += 1) {
      const bg = background.channels[channel]![index]!;
      const without = channels[channel]![index]! - dub[index]! * gain;
      if (!inside[index]) {
        const diff = Math.abs(channels[channel]![index]! - (mode === "mute" ? 0 : bg));
        if (diff > maxDiff) maxDiff = diff;
      } else {
        sumBg += bg * bg;
        sumMixMinusDub += without * without;
        countInside += 1;
      }
    }
  }
  const attenuation =
    countInside === 0 || sumBg === 0
      ? null
      : sumMixMinusDub === 0
        ? Infinity
        : 10 * Math.log10(sumBg / sumMixMinusDub);
  return {
    pcm: mix,
    report: {
      mode,
      sampleRate: rate,
      channels: channelCount,
      durationMs: (frames / rate) * 1000,
      duckSpans: spans,
      backgroundMaxDiffOutsideSpeech: maxDiff,
      backgroundAttenuationInsideDb: attenuation === Infinity ? null : attenuation,
      dubGain: gain,
      peak,
    },
  };
}

