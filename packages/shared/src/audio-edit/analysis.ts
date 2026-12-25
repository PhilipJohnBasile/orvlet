import type { PcmAudio } from "./wav.js";

export interface LevelReport {
  peak: number;
  rmsDb: number | null;
  /** Samples whose magnitude exceeds full scale (1.0) before any limiting. */
  clippedSamples: number;
  frames: number;
}

export function levelReport(audio: PcmAudio): LevelReport {
  let peak = 0;
  let clipped = 0;
  let sumSquares = 0;
  let count = 0;
  for (const channel of audio.channels) {
    for (let i = 0; i < channel.length; i += 1) {
      const v = channel[i] as number;
      const a = Math.abs(v);
      if (a > peak) peak = a;
      if (a > 1) clipped += 1;
      sumSquares += v * v;
      count += 1;
    }
  }
  const rms = count > 0 ? Math.sqrt(sumSquares / count) : 0;
  return { peak, rmsDb: rms > 0 ? 20 * Math.log10(rms) : null, clippedSamples: clipped, frames: audio.channels[0]?.length ?? 0 };
}

export interface AlignmentReport {
  referenceFrames: number;
  candidateFrames: number;
  frameDelta: number;
  durationDeltaSeconds: number;
  /** Candidate lags this many frames behind (positive) or ahead of the reference at best correlation. */
  lagFrames: number;
  /** Max |reference - candidate| and RMS error over the overlap at zero lag; null when empty. */
  maxAbsError: number | null;
  errorRmsDb: number | null;
  /** 10*log10(reference energy / error energy) at zero lag; null when the error is exactly zero or empty. */
  snrDb: number | null;
}

function mono(audio: PcmAudio): Float32Array {
  const frames = audio.channels[0]?.length ?? 0;
  const out = new Float32Array(frames);
  for (const channel of audio.channels) for (let i = 0; i < frames; i += 1) out[i] = (out[i] as number) + (channel[i] as number) / audio.channels.length;
  return out;
}

function bestLag(a: Float32Array, b: Float32Array, maxLag: number): number {
  const decimate = 8;
  const len = Math.min(a.length, b.length);
  const coarse = (x: Float32Array): Float32Array => {
    const out = new Float32Array(Math.floor(len / decimate));
    for (let i = 0; i < out.length; i += 1) {
      let s = 0;
      for (let k = 0; k < decimate; k += 1) s += x[i * decimate + k] as number;
      out[i] = s / decimate;
    }
    return out;
  };
  const ca = coarse(a);
  const cb = coarse(b);
  // Normalized cross-correlation over the overlap, requiring at least half of the signal to overlap.
  const score = (x: Float32Array, y: Float32Array, lag: number): number => {
    const from = Math.max(0, -lag);
    const to = Math.min(x.length, y.length - lag);
    if (to - from < Math.min(x.length, y.length) / 2) return -Infinity;
    let s = 0;
    let ex = 0;
    let ey = 0;
    for (let i = from; i < to; i += 1) {
      const xv = x[i] as number;
      const yv = y[i + lag] as number;
      s += xv * yv;
      ex += xv * xv;
      ey += yv * yv;
    }
    return ex > 0 && ey > 0 ? s / Math.sqrt(ex * ey) : -Infinity;
  };
  // Smaller |lag| wins ties within 0.1%, so periodic material never reports a spurious shift.
  const search = (x: Float32Array, y: Float32Array, from: number, to: number): number => {
    const scores: [number, number][] = [];
    for (let lag = from; lag <= to; lag += 1) scores.push([lag, score(x, y, lag)]);
    const top = Math.max(...scores.map(([, v]) => v));
    if (top === -Infinity) return 0;
    return scores.filter(([, v]) => v >= top - 1e-3).sort((l, r) => Math.abs(l[0]) - Math.abs(r[0]))[0]?.[0] ?? 0;
  };
  const coarseMax = Math.ceil(maxLag / decimate);
  const coarseBest = search(ca, cb, -coarseMax, coarseMax);
  return search(a.subarray(0, len), b.subarray(0, len), coarseBest * decimate - decimate, coarseBest * decimate + decimate);
}

export function compareAlignment(reference: PcmAudio, candidate: PcmAudio, maxLagFrames = 4096): AlignmentReport {
  const referenceFrames = reference.channels[0]?.length ?? 0;
  const candidateFrames = candidate.channels[0]?.length ?? 0;
  const overlap = Math.min(referenceFrames, candidateFrames);
  const channels = Math.min(reference.channels.length, candidate.channels.length);
  let maxAbs = 0;
  let errEnergy = 0;
  let refEnergy = 0;
  for (let c = 0; c < channels; c += 1) {
    const r = reference.channels[c] as Float32Array;
    const k = candidate.channels[c] as Float32Array;
    for (let i = 0; i < overlap; i += 1) {
      const d = (r[i] as number) - (k[i] as number);
      maxAbs = Math.max(maxAbs, Math.abs(d));
      errEnergy += d * d;
      refEnergy += (r[i] as number) * (r[i] as number);
    }
  }
  const n = overlap * channels;
  return {
    referenceFrames,
    candidateFrames,
    frameDelta: candidateFrames - referenceFrames,
    durationDeltaSeconds: (candidateFrames - referenceFrames) / reference.sampleRate,
    lagFrames: overlap >= 64 ? bestLag(mono(reference), mono(candidate), maxLagFrames) : 0,
    maxAbsError: n > 0 ? maxAbs : null,
    errorRmsDb: n > 0 && errEnergy > 0 ? 10 * Math.log10(errEnergy / n) : null,
    snrDb: n > 0 && errEnergy > 0 && refEnergy > 0 ? 10 * Math.log10(refEnergy / errEnergy) : null,
  };
}

/** Per-sample difference `a - b` over the common length (used for the residual: mixture - target). */
export function subtractAudio(a: PcmAudio, b: PcmAudio): PcmAudio {
  const frames = Math.min(a.channels[0]?.length ?? 0, b.channels[0]?.length ?? 0);
  return {
    sampleRate: a.sampleRate,
    channels: a.channels.map((channel, c) => {
      const other = b.channels[c] as Float32Array;
      const out = new Float32Array(frames);
      for (let i = 0; i < frames; i += 1) out[i] = (channel[i] as number) - (other[i] as number);
      return out;
    }),
  };
}

export interface SeamReport {
  positions: number;
  /** Largest sample-to-sample jump within 8 samples of a seam, divided by the file's 99th-percentile jump. */
  worstRatio: number | null;
}

/** Looks for discontinuities at chunk seams: a ratio near or below 1 means the seam is not an outlier. */
export function seamReport(audio: PcmAudio, seamFrames: readonly number[]): SeamReport {
  const jumps: number[] = [];
  const frames = audio.channels[0]?.length ?? 0;
  const channel = mono(audio);
  for (let i = 1; i < frames; i += 1) jumps.push(Math.abs((channel[i] as number) - (channel[i - 1] as number)));
  if (jumps.length === 0 || seamFrames.length === 0) return { positions: seamFrames.length, worstRatio: null };
  const sorted = Float32Array.from(jumps).sort();
  const reference = Math.max(sorted[Math.floor(sorted.length * 0.99)] as number, 1e-9);
  let worst = 0;
  for (const seam of seamFrames) {
    for (let i = Math.max(1, seam - 8); i <= Math.min(frames - 1, seam + 8); i += 1) {
      worst = Math.max(worst, Math.abs((channel[i] as number) - (channel[i - 1] as number)));
    }
  }
  return { positions: seamFrames.length, worstRatio: worst / reference };
}
