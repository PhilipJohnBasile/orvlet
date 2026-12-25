// Onset, tempo and beat estimation (specs/music-video-assembly.md "Timing rules"). Pure signal
// processing over mono samples; no I/O. The result carries a confidence and warnings: an estimate is
// never presented as ground truth.

export interface BeatAnalysis {
  readonly method: "spectral-flux-autocorrelation-v1";
  /** `user` when the person supplied the tempo (`--tempo`); `detected` when it was estimated. */
  readonly tempoSource: "detected" | "user";
  readonly tempoBpm: number;
  readonly beats: readonly number[];
  readonly onsets: readonly number[];
  readonly confidence: number;
  readonly tempoStability: number;
  readonly reliable: boolean;
  readonly warnings: readonly string[];
}

export const BEAT_RELIABLE_CONFIDENCE = 0.35;
const FRAME = 1024;
const HOP = 256;
const TARGET_RATE = 11025;
const MIN_BPM = 60;
const MAX_BPM = 180;
/** Spectral-flux peaks lead the physical onset by about this much (calibrated on click tracks). */
const ONSET_LATENCY_SEC = -0.0175;

function fftInPlace(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j] as number, re[i] as number];
      [im[i], im[j]] = [im[j] as number, im[i] as number];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    const wRe = Math.cos(angle);
    const wIm = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let k = 0; k < len / 2; k += 1) {
        const a = i + k;
        const b = a + len / 2;
        const tRe = (re[b] as number) * curRe - (im[b] as number) * curIm;
        const tIm = (re[b] as number) * curIm + (im[b] as number) * curRe;
        re[b] = (re[a] as number) - tRe;
        im[b] = (im[a] as number) - tIm;
        re[a] = (re[a] as number) + tRe;
        im[a] = (im[a] as number) + tIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

function downsample(samples: Float32Array, sampleRate: number): { data: Float32Array; rate: number } {
  const factor = Math.max(1, Math.round(sampleRate / TARGET_RATE));
  if (factor === 1) return { data: samples, rate: sampleRate };
  const out = new Float32Array(Math.floor(samples.length / factor));
  for (let i = 0; i < out.length; i += 1) {
    let sum = 0;
    for (let k = 0; k < factor; k += 1) sum += samples[i * factor + k] as number;
    out[i] = sum / factor;
  }
  return { data: out, rate: sampleRate / factor };
}

function onsetEnvelope(data: Float32Array): Float32Array {
  const frames = Math.max(0, Math.floor((data.length - FRAME) / HOP) + 1);
  const envelope = new Float32Array(frames);
  const window = new Float32Array(FRAME).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1)));
  const re = new Float32Array(FRAME);
  const im = new Float32Array(FRAME);
  let previous = new Float32Array(FRAME / 2);
  for (let f = 0; f < frames; f += 1) {
    for (let i = 0; i < FRAME; i += 1) {
      re[i] = (data[f * HOP + i] as number) * (window[i] as number);
      im[i] = 0;
    }
    fftInPlace(re, im);
    const current = new Float32Array(FRAME / 2);
    let flux = 0;
    for (let k = 0; k < FRAME / 2; k += 1) {
      const magnitude = Math.log1p(10 * Math.hypot(re[k] as number, im[k] as number));
      current[k] = magnitude;
      const rise = magnitude - (previous[k] as number);
      if (f > 0 && rise > 0) flux += rise;
    }
    envelope[f] = flux;
    previous = current;
  }
  return envelope;
}

function movingMean(values: Float32Array, radius: number): Float32Array {
  const out = new Float32Array(values.length);
  let sum = 0;
  let lo = 0;
  let hi = -1;
  for (let i = 0; i < values.length; i += 1) {
    const wantHi = Math.min(values.length - 1, i + radius);
    const wantLo = Math.max(0, i - radius);
    while (hi < wantHi) sum += values[++hi] as number;
    while (lo < wantLo) sum -= values[lo++] as number;
    out[i] = sum / (hi - lo + 1);
  }
  return out;
}

function pickPeaks(envelope: Float32Array, frameSec: number): number[] {
  const local = movingMean(envelope, Math.round(0.5 / frameSec));
  const maxValue = envelope.reduce((a, b) => Math.max(a, b), 0);
  if (maxValue <= 0) return [];
  const minGap = Math.round(0.05 / frameSec);
  const peaks: number[] = [];
  for (let i = 1; i < envelope.length - 1; i += 1) {
    const v = envelope[i] as number;
    if (v < (envelope[i - 1] as number) || v < (envelope[i + 1] as number)) continue;
    if (v < (local[i] as number) * 1.5 + 0.08 * maxValue) continue;
    const last = peaks[peaks.length - 1];
    if (last !== undefined && i - last < minGap) {
      if (v > (envelope[last] as number)) peaks[peaks.length - 1] = i;
      continue;
    }
    peaks.push(i);
  }
  return peaks;
}

function refine(envelope: Float32Array, index: number): number {
  const a = envelope[index - 1] ?? 0;
  const b = envelope[index] ?? 0;
  const c = envelope[index + 1] ?? 0;
  const denominator = a - 2 * b + c;
  return denominator === 0 ? index : index + (0.5 * (a - c)) / denominator;
}

function envelopeAt(envelope: Float32Array, position: number): number {
  const i = Math.floor(position);
  if (i < 0 || i + 1 >= envelope.length) return 0;
  const frac = position - i;
  return (envelope[i] as number) * (1 - frac) + (envelope[i + 1] as number) * frac;
}

export interface BeatOptions {
  /** A tempo the person knows (BPM, 40 to 240); the beat grid is then fitted to it instead of estimated. */
  readonly tempoBpm?: number;
  /** The time of a known beat in seconds; fixes the grid phase. */
  readonly firstBeatSec?: number;
}

export function analyzeBeats(samples: Float32Array, sampleRate: number, options: BeatOptions = {}): BeatAnalysis {
  const warnings: string[] = [];
  const { data, rate } = downsample(samples, sampleRate);
  const durationSec = samples.length / sampleRate;
  const envelope = onsetEnvelope(data);
  const frameSec = HOP / rate;
  // Frame f covers samples [f*HOP, f*HOP+FRAME); report time at the window centre.
  const frameTime = (index: number) => ((index * HOP + FRAME / 2) / rate) - ONSET_LATENCY_SEC;
  const empty = (reason: string): BeatAnalysis => ({
    method: "spectral-flux-autocorrelation-v1",
    tempoSource: "detected",
    tempoBpm: 0,
    beats: [],
    onsets: [],
    confidence: 0,
    tempoStability: 0,
    reliable: false,
    warnings: [...warnings, reason],
  });
  if (durationSec < 3 || envelope.length < 64) return empty("Audio is shorter than 3 seconds: no tempo estimate.");

  const mean = movingMean(envelope, Math.round(0.5 / frameSec));
  const detrended = new Float32Array(envelope.length).map((_, i) => Math.max(0, (envelope[i] as number) - (mean[i] as number)));
  const peakIndexes = pickPeaks(envelope, frameSec);
  const onsets = peakIndexes.map((i) => Number(frameTime(refine(envelope, i)).toFixed(4)));
  if (peakIndexes.length < 4) return { ...empty("Fewer than 4 onsets were detected: the track has no usable pulse."), onsets };

  const energy = detrended.reduce((sum, v) => sum + v * v, 0);
  if (energy <= 0) return { ...empty("The onset envelope is flat."), onsets };
  const autocorrelation = (lag: number): number => {
    let sum = 0;
    for (let i = 0; i + lag < detrended.length; i += 1) sum += (detrended[i] as number) * (detrended[i + lag] as number);
    return sum / energy;
  };
  const minLag = Math.floor(60 / MAX_BPM / frameSec);
  const maxLag = Math.ceil(60 / MIN_BPM / frameSec);
  const scores: number[] = [];
  let bestLag = minLag;
  let bestScore = -Infinity;
  let bestRaw = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    const raw = autocorrelation(lag);
    const bpm = 60 / (lag * frameSec);
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 120) / 1.0) ** 2);
    const comb = raw + 0.25 * autocorrelation(lag * 2) + 0.5 * autocorrelation(Math.round(lag / 2));
    const score = comb * (0.3 + 0.7 * prior);
    scores.push(score);
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
      bestRaw = raw;
    }
  }
  const slowBpm = 60 / (bestLag * frameSec);
  const halfLag = Math.round(bestLag / 2);
  if (slowBpm < 90 && halfLag >= minLag && autocorrelation(halfLag) >= 0.7 * bestRaw) {
    bestLag = halfLag;
    bestScore = scores[halfLag - minLag] as number;
    bestRaw = autocorrelation(halfLag);
  }
  const before = scores[bestLag - minLag - 1] ?? bestScore;
  const after = scores[bestLag - minLag + 1] ?? bestScore;
  const curve = before - 2 * bestScore + after;
  const detectedLag = bestLag + (curve === 0 ? 0 : (0.5 * (before - after)) / curve);
  const userTempo = options.tempoBpm;
  if (userTempo !== undefined) {
    bestRaw = autocorrelation(Math.round(60 / (userTempo * frameSec)));
  }
  const fractionalLag = userTempo === undefined ? detectedLag : 60 / (userTempo * frameSec);
  // Joint search of period (+-3%) and phase for the grid with the most envelope support. A user tempo
  // fixes the period; a user beat time fixes the phase.
  let bestPhase = 0;
  let bestSupport = -Infinity;
  let periodFrames = fractionalLag;
  const scales = userTempo === undefined ? Array.from({ length: 61 }, (_, i) => 0.97 + i * 0.001) : [1];
  for (const scale of scales) {
    const candidate = fractionalLag * scale;
    const fixedPhase =
      options.firstBeatSec === undefined
        ? undefined
        : ((((options.firstBeatSec + ONSET_LATENCY_SEC) * rate - FRAME / 2) / HOP) % candidate + candidate) % candidate;
    for (let phase = fixedPhase ?? 0; phase < candidate; phase += fixedPhase === undefined ? 0.25 : candidate) {
      let support = 0;
      for (let position = phase; position < detrended.length - 1; position += candidate) {
        support += envelopeAt(detrended, position);
      }
      support /= Math.floor((detrended.length - phase) / candidate) + 1;
      if (support > bestSupport) {
        bestSupport = support;
        bestPhase = phase;
        periodFrames = candidate;
      }
    }
  }
  const periodSec = periodFrames * frameSec;
  const tempoBpm = Number((60 / periodSec).toFixed(2));
  const beats: number[] = [];
  let snapped = 0;
  const offsets: number[] = [];
  const totalBeats = Math.floor((detrended.length - 1 - bestPhase) / periodFrames) + 1;
  for (let k = 0; k < totalBeats; k += 1) {
    const grid = frameTime(bestPhase + k * periodFrames);
    let nearest: number | undefined;
    for (const onset of onsets) {
      if (Math.abs(onset - grid) <= 0.05 && (nearest === undefined || Math.abs(onset - grid) < Math.abs(nearest - grid))) nearest = onset;
    }
    if (nearest !== undefined) {
      snapped += 1;
      offsets.push(nearest - grid);
    }
    const time = nearest ?? grid;
    if (userTempo === undefined && time >= 0 && time <= durationSec) beats.push(Number(time.toFixed(4)));
  }
  if (userTempo !== undefined) {
    // A supplied tempo is an exact period: the grid is one rigid comb, never snapped beat by beat.
    // A supplied first beat fixes its phase exactly; otherwise the fitted phase is shifted once by the
    // median offset of the onsets that sit near the grid.
    const sorted = [...offsets].sort((a, b) => a - b);
    const shift = options.firstBeatSec !== undefined || sorted.length === 0 ? 0 : (sorted[Math.floor(sorted.length / 2)] as number);
    const start =
      options.firstBeatSec !== undefined
        ? ((options.firstBeatSec % periodSec) + periodSec) % periodSec
        : frameTime(bestPhase) + shift;
    for (let time = start; time <= durationSec; time += periodSec) {
      if (time >= 0) beats.push(Number(time.toFixed(4)));
    }
  }
  const gridSupport = totalBeats > 0 ? snapped / totalBeats : 0;
  const prominence = Math.max(0, Math.min(1, (bestRaw - 0.05) / 0.5));
  const confidence = Number((prominence * (0.4 + 0.6 * gridSupport)).toFixed(3));
  const spread = offsets.length > 1
    ? Math.sqrt(offsets.reduce((s, o) => s + o * o, 0) / offsets.length)
    : 0.05;
  const tempoStability = Number(Math.max(0, 1 - spread / (periodSec / 4)).toFixed(3));
  const reliable = userTempo !== undefined ? beats.length >= 4 : confidence >= BEAT_RELIABLE_CONFIDENCE;
  if (userTempo !== undefined) {
    warnings.push(`Tempo ${userTempo} BPM was supplied by the person; the beat grid is fitted to it, not detected.`);
  }
  if (!reliable) {
    warnings.push(
      `Beat timing is unreliable (confidence ${confidence}, threshold ${BEAT_RELIABLE_CONFIDENCE}): cuts will not be snapped to beats.`,
    );
  }
  if (gridSupport < 0.5) warnings.push(`Only ${Math.round(gridSupport * 100)}% of grid beats coincide with a detected onset.`);
  if (userTempo === undefined) {
    warnings.push(
      "Tempo is the strongest periodicity; half-time, double-time and 3:4 readings are possible (measured on real recorded loops: specs/music-video-assembly.md, Measured accuracy). Pass --tempo BPM when the tempo is known.",
    );
  }
  return {
    method: "spectral-flux-autocorrelation-v1",
    tempoSource: userTempo === undefined ? "detected" : "user",
    tempoBpm,
    beats,
    onsets,
    confidence,
    tempoStability,
    reliable,
    warnings,
  };
}
