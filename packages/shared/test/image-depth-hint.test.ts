// Row 2630: the local depth hint respects the ground-plane, focus and sky cues, is deterministic,
// and never returns a flat or out-of-range map except for a genuinely flat input.
import assert from "node:assert/strict";
import test from "node:test";
import { estimateDepthHint } from "../src/image-depth-hint.ts";

function image(width: number, height: number, pixel: (x: number, y: number) => [number, number, number]) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = pixel(x, y);
      const offset = (y * width + x) * 4;
      rgba[offset] = r;
      rgba[offset + 1] = g;
      rgba[offset + 2] = b;
      rgba[offset + 3] = 255;
    }
  }
  return { width, height, rgba };
}

const average = (values: Float32Array, from: number, to: number) => {
  let sum = 0;
  for (let index = from; index < to; index += 1) sum += values[index];
  return sum / Math.max(1, to - from);
};

test("the ground plane is nearer at the bottom than at the top", () => {
  const width = 64;
  const height = 64;
  const hint = estimateDepthHint(image(width, height, (_x, y) => [40 + y, 40 + y, 40 + y]));
  const top = average(hint.gray, 0, width * 16);
  const bottom = average(hint.gray, width * (height - 16), width * height);
  assert.ok(bottom > top + 0.2, `bottom ${bottom.toFixed(3)} is clearly nearer than top ${top.toFixed(3)}`);
});

test("a bright low-saturation sky at the top reads as far and a sharp subject as near", () => {
  let seed = 7;
  const noise = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return (seed % 60) - 30;
  };
  const width = 96;
  const height = 96;
  const hint = estimateDepthHint(
    image(width, height, (x, y) => {
      const inside = x > 28 && x < 68 && y > 40 && y < 92;
      if (inside) {
        const value = 120 + noise();
        return [value, value, value];
      }
      if (y < 30) return [235, 240, 245];
      return [90, 100, 90];
    }),
  );
  const subject = average(hint.gray, 60 * width + 40, 80 * width + 60);
  const sky = average(hint.gray, 2 * width, 20 * width);
  assert.ok(subject > sky + 0.25, `subject ${subject.toFixed(3)} is nearer than sky ${sky.toFixed(3)}`);
});

test("the same pixels give the same map, and a flat image gives a bounded map", () => {
  const input = image(32, 24, (x, y) => [x * 8, y * 10, 128]);
  const a = estimateDepthHint(input);
  const b = estimateDepthHint(input);
  assert.deepEqual([...a.gray], [...b.gray]);
  assert.equal(a.width, 32);
  assert.equal(a.height, 24);
  const flat = estimateDepthHint(image(16, 16, () => [128, 128, 128]));
  for (const value of flat.gray) assert.ok(value >= 0 && value <= 1 && Number.isFinite(value));
  assert.equal(flat.rgba.length, 16 * 16 * 4);
  assert.equal(flat.rgba[3], 255);
});

test("dimensions and pixel counts are checked", () => {
  assert.throws(() => estimateDepthHint({ width: 0, height: 4, rgba: new Uint8Array() }), /positive integer/u);
  assert.throws(() => estimateDepthHint({ width: 2, height: 2, rgba: new Uint8Array(3) }), /do not match/u);
});
