// Row 1489: the pure pixel steps of the Images panel's image workspace (sketch only inside the mask,
// reference placed inside the marked region) and the stroke geometry saved in designs.
import assert from "node:assert/strict";
import test from "node:test";
import { denormalizeStrokes, normalizeStrokes } from "@orvlet/shared";
import { applySketchInsideMask, maskBounds, placeReferenceInsideMask } from "../src/settings/model-library/imageCanvasMask.js";

function rgba(width: number, height: number, pick: (x: number, y: number) => [number, number, number, number]): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) out.set(pick(x, y), (y * width + x) * 4);
  return out;
}
const px = (data: Uint8ClampedArray, width: number, x: number, y: number) => [...data.slice((y * width + x) * 4, (y * width + x) * 4 + 4)];

test("a sketch is applied only where the mask is white and never outside it", () => {
  const source = rgba(8, 8, () => [10, 20, 30, 255]);
  const mask = rgba(8, 8, (x, y) => (x >= 2 && x < 6 && y >= 2 && y < 6 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
  const sketch = rgba(8, 8, (x, y) => (y === 4 ? [200, 0, 0, 255] : [0, 0, 0, 0]));
  const original = new Uint8ClampedArray(source);
  const painted = applySketchInsideMask(source, sketch, mask);
  assert.equal(painted, 4, "one row of the 4-wide masked area");
  assert.deepEqual(px(source, 8, 3, 4), [200, 0, 0, 255]);
  assert.deepEqual(px(source, 8, 0, 4), [10, 20, 30, 255], "sketch outside the mask is dropped");
  assert.deepEqual(px(source, 8, 7, 4), [10, 20, 30, 255]);
  for (let index = 0; index < source.length; index += 4) {
    const x = (index / 4) % 8;
    const y = Math.floor(index / 4 / 8);
    if (y === 4 && x >= 2 && x < 6) continue;
    assert.deepEqual([...source.slice(index, index + 4)], [...original.slice(index, index + 4)], `pixel ${x},${y} untouched`);
  }
});

test("a sketch entirely outside the mask changes nothing", () => {
  const source = rgba(4, 4, () => [1, 2, 3, 255]);
  const mask = rgba(4, 4, (x) => (x === 0 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
  const sketch = rgba(4, 4, (x) => (x === 3 ? [9, 9, 9, 255] : [0, 0, 0, 0]));
  assert.equal(applySketchInsideMask(source, sketch, mask), 0);
  assert.deepEqual(px(source, 4, 3, 1), [1, 2, 3, 255]);
});

test("mask bounds cover the white pixels and are undefined for an empty mask", () => {
  const mask = rgba(10, 6, (x, y) => (x >= 3 && x <= 7 && y >= 1 && y <= 2 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
  assert.deepEqual(maskBounds(mask, 10, 6), { x: 3, y: 1, width: 5, height: 2 });
  assert.equal(maskBounds(rgba(2, 2, () => [0, 0, 0, 255]), 2, 2), undefined);
});

test("a reference is fitted and centered in the marked region and written only inside the mask", () => {
  const source = rgba(16, 16, () => [0, 0, 0, 255]);
  // A 8x8 white-masked region with a 4x2 reference: scaled by 2 to 8x4, centered vertically.
  const mask = rgba(16, 16, (x, y) => (x >= 4 && x < 12 && y >= 4 && y < 12 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
  const reference = { width: 4, height: 2, pixels: rgba(4, 2, (x) => (x < 2 ? [255, 0, 0, 255] : [0, 0, 255, 255])) };
  const written = placeReferenceInsideMask(source, 16, 16, mask, reference);
  assert.equal(written, 8 * 4);
  assert.deepEqual(px(source, 16, 4, 6), [255, 0, 0, 255], "left half red, starting at the box left, below 2 rows of margin");
  assert.deepEqual(px(source, 16, 11, 9), [0, 0, 255, 255]);
  assert.deepEqual(px(source, 16, 4, 4), [0, 0, 0, 255], "the letterbox rows stay as they were");
  assert.deepEqual(px(source, 16, 3, 6), [0, 0, 0, 255], "outside the mask is untouched");
});

test("a reference does not paint outside a non-rectangular mask", () => {
  const source = rgba(8, 8, () => [5, 5, 5, 255]);
  const mask = rgba(8, 8, (x, y) => (x >= 2 && x < 6 && y >= 2 && y < 6 && x + y < 8 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
  const reference = { width: 2, height: 2, pixels: rgba(2, 2, () => [250, 250, 0, 255]) };
  placeReferenceInsideMask(source, 8, 8, mask, reference);
  assert.deepEqual(px(source, 8, 5, 5), [5, 5, 5, 255], "masked-out corner kept");
  assert.deepEqual(px(source, 8, 3, 3), [250, 250, 0, 255]);
});

test("saved designs scale strokes to another image size", () => {
  const strokes = [{ size: 48, erase: false, points: [{ x: 128, y: 256 }, { x: 384, y: 256 }] }, { size: 20, erase: true, points: [{ x: 10, y: 10 }] }];
  const saved = normalizeStrokes(strokes, 512, 512);
  assert.equal(saved[0]!.size, 48 / 512);
  assert.deepEqual(saved[0]!.points[0], { x: 0.25, y: 0.5 });
  const bigger = denormalizeStrokes(saved, 1024, 768);
  assert.deepEqual(bigger[0]!.points, [{ x: 256, y: 384 }, { x: 768, y: 384 }]);
  assert.equal(bigger[0]!.size, Math.round((48 / 512) * 1024));
  assert.equal(bigger[1]!.erase, true);
});
