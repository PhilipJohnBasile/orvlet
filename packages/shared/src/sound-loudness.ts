/**
 * Integrated loudness (LUFS) of a mono signal per ITU-R BS.1770-4 / EBU R128 (specs/sound-timeline.md
 * "Loudness"). Pure. K-weighting is a high shelf followed by a high pass, designed for the signal's own
 * sample rate. 400 ms blocks overlap by 75%, a -70 LUFS absolute gate and a -10 LU relative gate apply.
 * A signal shorter than one block is measured as a single ungated block and reported with `blocks: 1`.
 * True peak and loudness range are not measured.
 */

export interface SoundLoudness {
  /** Integrated loudness in LUFS, or null for silence (everything below the absolute gate). */
  integratedLufs: number | null;
  /** Highest 400 ms momentary loudness in LUFS, or null for silence. */
  maxMomentaryLufs: number | null;
  /** Number of 400 ms blocks measured (1 for a signal shorter than a block). */
  blocks: number;
}

const ABSOLUTE_GATE_LUFS = -70;
const RELATIVE_GATE_LU = -10;
const OFFSET = -0.691;

interface Biquad {
  b: [number, number, number];
  a: [number, number];
}

/** The two K-weighting stages for `sampleRate` (the BS.1770 reference coefficients at 48 kHz). */
export function kWeightingFilters(sampleRate: number): [Biquad, Biquad] {
  const shelfF0 = 1681.974450955533;
  const shelfGain = 3.999843853973347;
  const shelfQ = 0.7071752369554196;
  let k = Math.tan((Math.PI * shelfF0) / sampleRate);
  const vh = 10 ** (shelfGain / 20);
  const vb = vh ** 0.4996667741545416;
  let a0 = 1 + k / shelfQ + k * k;
  const shelf: Biquad = {
    b: [(vh + (vb * k) / shelfQ + k * k) / a0, (2 * (k * k - vh)) / a0, (vh - (vb * k) / shelfQ + k * k) / a0],
    a: [(2 * (k * k - 1)) / a0, (1 - k / shelfQ + k * k) / a0],
  };
  const highpassF0 = 38.13547087602444;
  const highpassQ = 0.5003270373238773;
  k = Math.tan((Math.PI * highpassF0) / sampleRate);
  a0 = 1 + k / highpassQ + k * k;
  const highpass: Biquad = { b: [1, -2, 1], a: [(2 * (k * k - 1)) / a0, (1 - k / highpassQ + k * k) / a0] };
  return [shelf, highpass];
}

function filter(input: Float64Array<ArrayBuffer>, section: Biquad): Float64Array<ArrayBuffer> {
  const out = new Float64Array(input.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  const [b0, b1, b2] = section.b;
  const [a1, a2] = section.a;
  for (let index = 0; index < input.length; index += 1) {
    const x = input[index] ?? 0;
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    out[index] = y;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
  }
  return out;
}

const lufsOf = (meanSquare: number) => OFFSET + 10 * Math.log10(meanSquare);
const round3 = (value: number) => Math.round(value * 1000) / 1000;

export function measureLoudness(samples: Float32Array, sampleRate: number): SoundLoudness {
  if (samples.length === 0) return { integratedLufs: null, maxMomentaryLufs: null, blocks: 0 };
  let weighted: Float64Array<ArrayBuffer> = new Float64Array(samples.length);
  weighted.set(samples);
  for (const section of kWeightingFilters(sampleRate)) weighted = filter(weighted, section);
  const squares = new Float64Array(weighted.length + 1);
  for (let index = 0; index < weighted.length; index += 1) squares[index + 1] = (squares[index] ?? 0) + (weighted[index] ?? 0) ** 2;
  const blockSize = Math.round(0.4 * sampleRate);
  const step = Math.round(0.1 * sampleRate);
  const meanSquares: number[] = [];
  if (weighted.length < blockSize) meanSquares.push((squares[weighted.length] ?? 0) / weighted.length);
  else for (let start = 0; start + blockSize <= weighted.length; start += step) meanSquares.push(((squares[start + blockSize] ?? 0) - (squares[start] ?? 0)) / blockSize);
  const shortSignal = weighted.length < blockSize;
  const aboveAbsolute = shortSignal ? meanSquares.filter((value) => value > 0) : meanSquares.filter((value) => value > 0 && lufsOf(value) > ABSOLUTE_GATE_LUFS);
  if (aboveAbsolute.length === 0) return { integratedLufs: null, maxMomentaryLufs: null, blocks: meanSquares.length };
  const relativeThreshold = lufsOf(aboveAbsolute.reduce((sum, value) => sum + value, 0) / aboveAbsolute.length) + RELATIVE_GATE_LU;
  const gated = shortSignal ? aboveAbsolute : aboveAbsolute.filter((value) => lufsOf(value) > relativeThreshold);
  const integrated = lufsOf(gated.reduce((sum, value) => sum + value, 0) / gated.length);
  return { integratedLufs: round3(integrated), maxMomentaryLufs: round3(lufsOf(Math.max(...meanSquares))), blocks: meanSquares.length };
}
