/**
 * Deterministic procedural sound generator (specs/sound-timeline.md "Routes"). Seeded noise,
 * one-pole filters, envelopes and sine sweeps. This is signal processing, not a learned model.
 */

export const SOUND_EFFECT_KINDS = ["impact", "whoosh", "click", "riser", "swell"] as const;
export const SOUND_AMBIENCE_KINDS = ["wind", "rain", "hum", "room-tone"] as const;
export const SOUND_MIN_SECONDS = 0.05;
export const SOUND_MAX_SECONDS = 30;
export const SOUND_LOOP_SEAM_LIMIT = 3;
const LOOP_CROSSFADE_SECONDS = 0.25;

export type SoundEffectKind = (typeof SOUND_EFFECT_KINDS)[number];
export type SoundAmbienceKind = (typeof SOUND_AMBIENCE_KINDS)[number];
export type SoundKind = SoundEffectKind | SoundAmbienceKind;

export function isAmbienceKind(kind: string): kind is SoundAmbienceKind {
  return (SOUND_AMBIENCE_KINDS as readonly string[]).includes(kind);
}

export function isSoundKind(kind: string): kind is SoundKind {
  return isAmbienceKind(kind) || (SOUND_EFFECT_KINDS as readonly string[]).includes(kind);
}

function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };
}

/** One-pole low-pass coefficient for a cutoff in Hz. */
function lowpass(cutoff: number, rate: number): number {
  return 1 - Math.exp((-2 * Math.PI * cutoff) / rate);
}

function normalizePeak(samples: Float32Array, target: number): void {
  let peak = 0;
  for (const value of samples) peak = Math.max(peak, Math.abs(value));
  if (peak === 0) return;
  const gain = target / peak;
  for (let index = 0; index < samples.length; index += 1) samples[index] = (samples[index] ?? 0) * gain;
}

function noiseLowpassed(random: () => number, count: number, rate: number, cutoff: number): Float32Array {
  const out = new Float32Array(count);
  const alpha = lowpass(cutoff, rate);
  let state = 0;
  for (let index = 0; index < count; index += 1) {
    state += alpha * (random() - state);
    out[index] = state;
  }
  return out;
}

function renderEffect(kind: SoundEffectKind, count: number, rate: number, random: () => number): Float32Array {
  const out = new Float32Array(count);
  const seconds = count / rate;
  const hp = noiseLowpassed(random, count, rate, 6000);
  for (let index = 0; index < count; index += 1) {
    const t = index / rate;
    const u = t / seconds;
    const noise = hp[index] ?? 0;
    let value = 0;
    if (kind === "impact") {
      const phase = 2 * Math.PI * (45 * t + (110 / 18) * (1 - Math.exp(-18 * t)));
      value = Math.sin(phase) * Math.exp(-6 * t / Math.min(1, seconds)) + noise * 3 * Math.exp(-40 * t);
    } else if (kind === "whoosh") {
      const envelope = Math.sin(Math.PI * u) ** 2;
      value = noise * 4 * envelope * (0.4 + 0.6 * Math.sin(Math.PI * u));
    } else if (kind === "click") {
      value = noise * 5 * Math.exp(-900 * t) + Math.sin(2 * Math.PI * 2400 * t) * Math.exp(-500 * t);
    } else if (kind === "riser") {
      value = Math.sin(2 * Math.PI * ((180 * t) + (1400 * seconds * u ** 3) / 3)) * u * u + noise * 1.5 * u ** 3;
    } else {
      const envelope = Math.sin((Math.PI * u) / 2) ** 2 * (u < 0.85 ? 1 : Math.max(0, (1 - u) / 0.15));
      value = (Math.sin(2 * Math.PI * 110 * t) + 0.5 * Math.sin(2 * Math.PI * 165 * t + 0.7)) * envelope + noise * 0.6 * envelope;
    }
    out[index] = value;
  }
  normalizePeak(out, 0.7);
  // 2 ms edge ramps remove start and end clicks that are not part of the effect.
  const ramp = Math.min(Math.floor(rate * 0.002), count >> 1);
  for (let index = 0; index < ramp; index += 1) {
    const gain = index / ramp;
    out[count - 1 - index] = (out[count - 1 - index] ?? 0) * gain;
    if (kind !== "click" && kind !== "impact") out[index] = (out[index] ?? 0) * gain;
  }
  return out;
}

function renderAmbienceBody(kind: SoundAmbienceKind, count: number, rate: number, random: () => number, loopSeconds: number): Float32Array {
  const out = new Float32Array(count);
  if (kind === "hum") {
    // Integer cycles over the loop keep the sine continuous across the wrap.
    const cycles = Math.max(1, Math.round(60 * loopSeconds));
    const frequency = cycles / loopSeconds;
    const grit = noiseLowpassed(random, count, rate, 300);
    for (let index = 0; index < count; index += 1) {
      const t = index / rate;
      out[index] = Math.sin(2 * Math.PI * frequency * t) + 0.4 * Math.sin(2 * Math.PI * frequency * 2 * t) + (grit[index] ?? 0) * 0.3;
    }
    return out;
  }
  const slow = noiseLowpassed(random, count, rate, kind === "wind" ? 0.4 : 2);
  const base = noiseLowpassed(random, count, rate, kind === "wind" ? 700 : kind === "rain" ? 7000 : 450);
  const drops = noiseLowpassed(random, count, rate, 9000);
  let peakSlow = 0;
  for (const value of slow) peakSlow = Math.max(peakSlow, Math.abs(value));
  for (let index = 0; index < count; index += 1) {
    const modulation = 0.65 + 0.35 * ((slow[index] ?? 0) / (peakSlow || 1));
    const dropGate = kind === "rain" && Math.abs(drops[index] ?? 0) > 0.55 ? 1.8 : 1;
    out[index] = (base[index] ?? 0) * (kind === "room-tone" ? 1 : modulation) * dropGate;
  }
  return out;
}

export interface SynthRequest {
  kind: SoundKind;
  durationSeconds: number;
  seed: number;
  sampleRate: number;
}

export interface SynthResult {
  samples: Float32Array;
  loopable: boolean;
  loop?: { seamDeltaRatio: number; crossfadeSeconds: number };
}

/** |last - first| over the RMS of consecutive-sample differences. */
export function loopSeamDeltaRatio(samples: Float32Array): number {
  if (samples.length < 3) return Number.POSITIVE_INFINITY;
  let sum = 0;
  for (let index = 1; index < samples.length; index += 1) {
    const diff = (samples[index] ?? 0) - (samples[index - 1] ?? 0);
    sum += diff * diff;
  }
  const rms = Math.sqrt(sum / (samples.length - 1));
  const jump = Math.abs((samples[0] ?? 0) - (samples[samples.length - 1] ?? 0));
  return rms === 0 ? 0 : jump / rms;
}

export function synthesize(request: SynthRequest): SynthResult {
  const { kind, durationSeconds, seed, sampleRate } = request;
  const count = Math.round(durationSeconds * sampleRate);
  const random = prng(seed);
  if (!isAmbienceKind(kind)) return { samples: renderEffect(kind, count, sampleRate, random), loopable: false };
  const crossfade = Math.min(LOOP_CROSSFADE_SECONDS, durationSeconds / 4);
  const fadeCount = Math.max(2, Math.round(crossfade * sampleRate));
  const body = renderAmbienceBody(kind, count + fadeCount, sampleRate, random, durationSeconds);
  const out = new Float32Array(count);
  for (let index = 0; index < count; index += 1) {
    if (index < fadeCount) {
      // Equal-power blend of the head with the overflow, so the tail flows into the head.
      const position = (index + 1) / (fadeCount + 1);
      const head = Math.sin((position * Math.PI) / 2);
      const tail = Math.cos((position * Math.PI) / 2);
      out[index] = (body[index] ?? 0) * head + (body[count + index] ?? 0) * tail;
    } else {
      out[index] = body[index] ?? 0;
    }
  }
  let mean = 0;
  for (const value of out) mean += value;
  mean /= out.length;
  for (let index = 0; index < out.length; index += 1) out[index] = (out[index] ?? 0) - mean;
  normalizePeak(out, kind === "hum" ? 0.35 : 0.3);
  return { samples: out, loopable: true, loop: { seamDeltaRatio: loopSeamDeltaRatio(out), crossfadeSeconds: crossfade } };
}
