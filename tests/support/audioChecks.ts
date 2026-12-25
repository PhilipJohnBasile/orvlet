// Objective audio checks for real-model speech receipts (specs/neural-voice-synthesis.md,
// "Objective audio checks"): duration, peak, RMS loudness, voiced fraction and median pitch of a
// 16-bit PCM WAV, and word error rate of an ASR transcript. Pure functions; nothing is played.

export interface WavMetrics {
  sampleRate: number;
  channels: number;
  durationSeconds: number;
  peak: number;
  rmsDbfs: number;
  /** Share of 40 ms frames whose RMS is within 30 dB of the loudest frame and that carry a pitch. */
  voicedFraction: number;
  /** Median fundamental frequency over voiced frames (autocorrelation, 60–500 Hz), or null. */
  medianF0Hz: number | null;
}

function findChunk(view: DataView, id: string): { offset: number; size: number } | null {
  let offset = 12;
  while (offset + 8 <= view.byteLength) {
    const name = String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
    const size = view.getUint32(offset + 4, true);
    if (name === id) return { offset: offset + 8, size: Math.min(size, view.byteLength - offset - 8) };
    offset += 8 + size + (size % 2);
  }
  return null;
}

/** Mono float samples of a 16-bit PCM WAV (channels averaged). */
export function decodeWav(bytes: Uint8Array): { sampleRate: number; channels: number; samples: Float32Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== "RIFF" || String.fromCharCode(...bytes.subarray(8, 12)) !== "WAVE") {
    throw new Error("Not a WAV file.");
  }
  const format = findChunk(view, "fmt ");
  const data = findChunk(view, "data");
  if (!format || !data) throw new Error("The WAV file has no fmt or data chunk.");
  const audioFormat = view.getUint16(format.offset, true);
  const channels = view.getUint16(format.offset + 2, true);
  const sampleRate = view.getUint32(format.offset + 4, true);
  const bits = view.getUint16(format.offset + 14, true);
  if (audioFormat !== 1 || bits !== 16) throw new Error(`Only 16-bit PCM WAV is supported (format ${audioFormat}, ${bits} bits).`);
  const frames = Math.floor(data.size / (2 * channels));
  const samples = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) sum += view.getInt16(data.offset + (frame * channels + channel) * 2, true);
    samples[frame] = sum / channels / 32768;
  }
  return { sampleRate, channels, samples };
}

function framePitch(frame: Float32Array, sampleRate: number): number | null {
  const minLag = Math.floor(sampleRate / 500);
  const maxLag = Math.min(Math.floor(sampleRate / 60), frame.length - 1);
  let energy = 0;
  for (const value of frame) energy += value * value;
  if (energy === 0) return null;
  const correlations: number[] = [];
  let best = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let sum = 0;
    for (let index = 0; index + lag < frame.length; index += 1) sum += frame[index]! * frame[index + lag]!;
    correlations.push(sum / energy);
    best = Math.max(best, sum / energy);
  }
  // A clearly periodic frame only. Take the shortest lag that is a local peak within 90 % of the
  // best one, so a period's multiples (an octave too low) do not win.
  if (best < 0.45) return null;
  for (let index = 1; index < correlations.length - 1; index += 1) {
    const value = correlations[index]!;
    if (value >= best * 0.9 && value >= correlations[index - 1]! && value >= correlations[index + 1]!) return sampleRate / (minLag + index);
  }
  return null;
}

export function analyzeWav(bytes: Uint8Array): WavMetrics & { peak: number } {
  const { sampleRate, channels, samples } = decodeWav(bytes);
  let peak = 0;
  let square = 0;
  for (const value of samples) {
    peak = Math.max(peak, Math.abs(value));
    square += value * value;
  }
  const rms = samples.length === 0 ? 0 : Math.sqrt(square / samples.length);
  const frameLength = Math.floor(sampleRate * 0.04);
  const frames: Array<{ rms: number; start: number }> = [];
  for (let start = 0; start + frameLength <= samples.length; start += frameLength) {
    let sum = 0;
    for (let index = start; index < start + frameLength; index += 1) sum += samples[index]! * samples[index]!;
    frames.push({ rms: Math.sqrt(sum / frameLength), start });
  }
  const loudest = Math.max(0, ...frames.map((frame) => frame.rms));
  const pitches: number[] = [];
  let voiced = 0;
  for (const frame of frames) {
    if (loudest === 0 || frame.rms < loudest * 10 ** (-30 / 20)) continue;
    const pitch = framePitch(samples.subarray(frame.start, frame.start + frameLength), sampleRate);
    if (pitch !== null) {
      voiced += 1;
      pitches.push(pitch);
    }
  }
  pitches.sort((a, b) => a - b);
  return {
    sampleRate,
    channels,
    durationSeconds: samples.length / sampleRate,
    peak: Math.round(peak * 32767),
    rmsDbfs: rms === 0 ? -Infinity : 20 * Math.log10(rms),
    voicedFraction: frames.length === 0 ? 0 : voiced / frames.length,
    medianF0Hz: pitches.length === 0 ? null : pitches[Math.floor(pitches.length / 2)]!,
  };
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .split(/\s+/u)
    .filter(Boolean);
}

/** Word-level Levenshtein distance divided by the reference length. */
export function wordErrorRate(reference: string, hypothesis: string): number {
  const ref = words(reference);
  const hyp = words(hypothesis);
  if (ref.length === 0) return hyp.length === 0 ? 0 : 1;
  let previous = Array.from({ length: hyp.length + 1 }, (_, index) => index);
  for (let i = 1; i <= ref.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= hyp.length; j += 1) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (ref[i - 1] === hyp[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[hyp.length]! / ref.length;
}
