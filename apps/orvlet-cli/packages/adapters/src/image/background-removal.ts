// Transparent backgrounds for generated images (specs/orvlet-engine-images.md, "Transparent backgrounds",
// row 1882). The image model draws opaque pixels, so a request for a transparent background asks it for the
// subject on a plain background and this step makes that background see-through: the border colour is
// found, every pixel connected to the border within a colour tolerance becomes transparent, and the edge
// is softened so the subject keeps no halo. Enclosed areas of the same colour inside the subject stay opaque.
import { decodeBitmap, encodePngRgba } from "./bitmap-codec.js";

/** Largest per-channel-sum distance from the background colour that still counts as background. */
const SOLID_TOLERANCE = 36;
/** Pixels within this much more than the tolerance get partial alpha, for a soft edge. */
const FEATHER = 40;

export class BackgroundNotUniformError extends Error {
  constructor() {
    super("The image has no plain background to remove. Generate the subject on a solid, uniform background and try again.");
    this.name = "BackgroundNotUniformError";
  }
}

function distance(data: Uint8Array | Buffer, offset: number, rgb: readonly [number, number, number]): number {
  return Math.abs(data[offset]! - rgb[0]) + Math.abs(data[offset + 1]! - rgb[1]) + Math.abs(data[offset + 2]! - rgb[2]);
}

/** The most common border colour (quantized), averaged; null when the border is not mostly one colour. */
function borderColour(data: Uint8Array | Buffer, width: number, height: number): [number, number, number] | null {
  const buckets = new Map<string, { count: number; r: number; g: number; b: number }>();
  let total = 0;
  const sample = (x: number, y: number) => {
    const offset = (y * width + x) * 4;
    const key = `${data[offset]! >> 5}:${data[offset + 1]! >> 5}:${data[offset + 2]! >> 5}`;
    const bucket = buckets.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
    bucket.count += 1;
    bucket.r += data[offset]!;
    bucket.g += data[offset + 1]!;
    bucket.b += data[offset + 2]!;
    buckets.set(key, bucket);
    total += 1;
  };
  for (let x = 0; x < width; x += 1) {
    sample(x, 0);
    sample(x, height - 1);
  }
  for (let y = 1; y < height - 1; y += 1) {
    sample(0, y);
    sample(width - 1, y);
  }
  let best: { count: number; r: number; g: number; b: number } | undefined;
  for (const bucket of buckets.values()) if (!best || bucket.count > best.count) best = bucket;
  if (!best || best.count / total < 0.6) return null;
  return [Math.round(best.r / best.count), Math.round(best.g / best.count), Math.round(best.b / best.count)];
}

/** PNG bytes in, PNG bytes out, with the border-connected plain background made transparent. */
export async function removeUniformBackground(png: Uint8Array): Promise<Uint8Array> {
  const image = await decodeBitmap(png);
  const { width, height, data } = image;
  const colour = borderColour(data, width, height);
  if (!colour) throw new BackgroundNotUniformError();
  const visited = new Uint8Array(width * height);
  const stack: number[] = [];
  const push = (x: number, y: number) => {
    const index = y * width + x;
    if (visited[index]) return;
    if (distance(data, index * 4, colour) > SOLID_TOLERANCE) return;
    visited[index] = 1;
    stack.push(index);
  };
  for (let x = 0; x < width; x += 1) {
    push(x, 0);
    push(x, height - 1);
  }
  for (let y = 0; y < height; y += 1) {
    push(0, y);
    push(width - 1, y);
  }
  while (stack.length > 0) {
    const index = stack.pop()!;
    const x = index % width;
    const y = (index - x) / width;
    if (x > 0) push(x - 1, y);
    if (x < width - 1) push(x + 1, y);
    if (y > 0) push(x, y - 1);
    if (y < height - 1) push(x, y + 1);
  }
  let removed = 0;
  for (let index = 0; index < visited.length; index += 1) {
    if (visited[index]) {
      data[index * 4 + 3] = 0;
      removed += 1;
    }
  }
  // Soften the edge: an opaque pixel next to the removed region fades with its closeness to the background.
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      if (visited[index]) continue;
      const nearRemoved =
        (x > 0 && visited[index - 1]) || (x < width - 1 && visited[index + 1]) || (y > 0 && visited[index - width]) || (y < height - 1 && visited[index + width]);
      if (!nearRemoved) continue;
      const away = distance(data, index * 4, colour) - SOLID_TOLERANCE;
      if (away < FEATHER) data[index * 4 + 3] = Math.round(255 * Math.max(0.15, away / FEATHER));
    }
  }
  if (removed === 0) throw new BackgroundNotUniformError();
  return new Uint8Array(encodePngRgba(width, height, data));
}
