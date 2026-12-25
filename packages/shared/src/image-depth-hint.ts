// Local depth hint for the Images panel (specs/orvlet-engine-controlnet-row1282-v153.md, row 2630).
//
// A photo chosen for a depth-conditioned generation can be turned into a relative depth map on this
// Mac without downloading a depth network. This is a cue-fusion estimator, not a learned monocular
// depth model: it combines the ground-plane prior (lower in the frame is nearer), local focus
// (sharper regions are nearer), a centred-subject prior and a sky/expanse prior (bright, unsaturated
// regions at the top are farther), then normalizes the result to 0…1 with near = white — the
// convention the depth ControlNet was trained on. It never reads a file, writes a file or performs
// I/O; callers pass pixels and receive pixels.

export interface DepthHintInput {
  readonly width: number;
  readonly height: number;
  /** sRGB, row-major, four bytes per pixel (RGBA or BGRA; alpha is ignored). */
  readonly rgba: Uint8Array;
}

export interface DepthHint {
  readonly width: number;
  readonly height: number;
  /** sRGB grayscale, row-major, four bytes per pixel, near = white. */
  readonly rgba: Uint8Array;
  /** 0…1 grayscale, row-major; exposed for tests and diagnostics. */
  readonly gray: Float32Array;
}

const MAX_SIDE = 384;

/** Typed-array read with the index check that matters (bounds) made explicit. */
function at(values: Float32Array | Uint8Array, index: number): number {
  return values[index] as number;
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/** Downscale to `maxSide` by averaging every source pixel that falls into a target cell. */
function lumaGrid(input: DepthHintInput): {
  width: number;
  height: number;
  luma: Float32Array;
  saturation: Float32Array;
} {
  const scale = Math.min(1, MAX_SIDE / Math.max(input.width, input.height));
  const width = Math.max(1, Math.round(input.width * scale));
  const height = Math.max(1, Math.round(input.height * scale));
  const luma = new Float32Array(width * height);
  const saturation = new Float32Array(width * height);
  const counts = new Float32Array(width * height);
  const sx = input.width / width;
  const sy = input.height / height;
  for (let y = 0; y < input.height; y += 1) {
    const ty = Math.min(height - 1, Math.floor(y / sy));
    for (let x = 0; x < input.width; x += 1) {
      const tx = Math.min(width - 1, Math.floor(x / sx));
      const offset = (y * input.width + x) * 4;
      const r = at(input.rgba, offset) / 255;
      const g = at(input.rgba, offset + 1) / 255;
      const b = at(input.rgba, offset + 2) / 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const index = ty * width + tx;
      luma[index] = at(luma, index) + 0.2126 * r + 0.7152 * g + 0.0722 * b;
      saturation[index] = at(saturation, index) + (max === 0 ? 0 : (max - min) / max);
      counts[index] = at(counts, index) + 1;
    }
  }
  for (let index = 0; index < luma.length; index += 1) {
    const count = at(counts, index) || 1;
    luma[index] = at(luma, index) / count;
    saturation[index] = at(saturation, index) / count;
  }
  return { width, height, luma, saturation };
}

/** One separable box blur, edge-clamped. */
function boxBlur(source: Float32Array, width: number, height: number, radius: number): Float32Array {
  const horizontal = new Float32Array(source.length);
  const result = new Float32Array(source.length);
  const window = radius * 2 + 1;
  for (let y = 0; y < height; y += 1) {
    let sum = 0;
    for (let x = -radius; x <= radius; x += 1)
      sum += at(source, y * width + Math.min(width - 1, Math.max(0, x)));
    for (let x = 0; x < width; x += 1) {
      horizontal[y * width + x] = sum / window;
      const remove = Math.min(width - 1, Math.max(0, x - radius));
      const add = Math.min(width - 1, Math.max(0, x + radius + 1));
      sum += at(source, y * width + add) - at(source, y * width + remove);
    }
  }
  for (let x = 0; x < width; x += 1) {
    let sum = 0;
    for (let y = -radius; y <= radius; y += 1)
      sum += at(horizontal, Math.min(height - 1, Math.max(0, y)) * width + x);
    for (let y = 0; y < height; y += 1) {
      result[y * width + x] = sum / window;
      const remove = Math.min(height - 1, Math.max(0, y - radius));
      const add = Math.min(height - 1, Math.max(0, y + radius + 1));
      sum += at(horizontal, add * width + x) - at(horizontal, remove * width + x);
    }
  }
  return result;
}

function percentile(values: Float32Array, fraction: number): number {
  const sorted = Float32Array.from(values).sort();
  return at(sorted, Math.min(sorted.length - 1, Math.max(0, Math.round(fraction * (sorted.length - 1)))));
}

/**
 * Estimates a relative depth map. Deterministic for the same pixels; no random state.
 */
export function estimateDepthHint(input: DepthHintInput): DepthHint {
  if (
    !Number.isInteger(input.width) ||
    !Number.isInteger(input.height) ||
    input.width <= 0 ||
    input.height <= 0
  )
    throw new Error("The depth hint needs positive integer dimensions.");
  if (input.rgba.length !== input.width * input.height * 4)
    throw new Error("The depth hint pixels do not match the image dimensions.");
  const { width, height, luma, saturation } = lumaGrid(input);
  const smooth = boxBlur(luma, width, height, 2);
  const detail = new Float32Array(luma.length);
  for (let index = 0; index < luma.length; index += 1)
    detail[index] = Math.abs(at(luma, index) - at(smooth, index));
  const focus = boxBlur(detail, width, height, 4);
  const focusLow = percentile(focus, 0.1);
  const focusHigh = percentile(focus, 0.85);
  const focusSpan = Math.max(1e-4, focusHigh - focusLow);
  // Sky/expanse: bright, low-saturation rows near the top are farther. Row scores are smoothed down
  // the image so a bright wall below the sky keeps some of the far prior, and a dark object in the
  // sky breaks it.
  const rowSky = new Float32Array(height);
  for (let y = 0; y < height; y += 1) {
    let sum = 0;
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      if (at(luma, index) > 0.7 && at(saturation, index) < 0.18) sum += 1;
    }
    rowSky[y] = sum / width;
  }
  const sky = boxBlur(rowSky, 1, height, 3);
  const depth = new Float32Array(luma.length);
  for (let y = 0; y < height; y += 1) {
    const vertical = height === 1 ? 0.5 : y / (height - 1);
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const centeredX = width === 1 ? 0 : (x / (width - 1) - 0.5) / 0.36;
      const centeredY = height === 1 ? 0 : (y / (height - 1) - 0.6) / 0.34;
      const center = Math.exp(-0.5 * (centeredX * centeredX + centeredY * centeredY));
      const sharpness = clamp01((at(focus, index) - focusLow) / focusSpan);
      const skyHere = y / Math.max(1, height - 1) < 0.55 ? at(sky, y) : 0;
      depth[index] = 0.52 * vertical + 0.28 * sharpness + 0.22 * center - 0.5 * skyHere;
    }
  }
  const low = percentile(depth, 0.02);
  const high = percentile(depth, 0.98);
  const span = Math.max(1e-5, high - low);
  const normalized = new Float32Array(depth.length);
  for (let index = 0; index < depth.length; index += 1)
    normalized[index] = clamp01((at(depth, index) - low) / span);
  // Guided smoothing: average neighbours whose luma is close, so the map follows edges without
  // stair-stepping. Two passes keep it cheap and stable.
  let guided = normalized;
  for (let pass = 0; pass < 2; pass += 1) {
    const next = new Float32Array(guided.length);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = y * width + x;
        let sum = 0;
        let weight = 0;
        for (let dy = -1; dy <= 1; dy += 1) {
          const ny = Math.min(height - 1, Math.max(0, y + dy));
          for (let dx = -1; dx <= 1; dx += 1) {
            const nx = Math.min(width - 1, Math.max(0, x + dx));
            const neighbour = ny * width + nx;
            const similar = Math.exp(-Math.abs(at(luma, neighbour) - at(luma, index)) * 18);
            sum += at(guided, neighbour) * similar;
            weight += similar;
          }
        }
        next[index] = weight > 0 ? sum / weight : at(guided, index);
      }
    }
    guided = next;
  }
  const rgba = new Uint8Array(guided.length * 4);
  const gray = new Float32Array(guided.length);
  for (let index = 0; index < guided.length; index += 1) {
    const value = Math.round(clamp01(at(guided, index)) * 255);
    gray[index] = clamp01(at(guided, index));
    const offset = index * 4;
    rgba[offset] = value;
    rgba[offset + 1] = value;
    rgba[offset + 2] = value;
    rgba[offset + 3] = 255;
  }
  return { width, height, rgba, gray };
}
