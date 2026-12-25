// Pure helpers of the Images panel canvas (row 1283): outpaint geometry, the edge-seeded source and the mask.
import assert from "node:assert/strict";
import test from "node:test";
import {
  NO_MARGINS,
  base64FromPngDataUrl,
  canvasGeometry,
  canvasPoint,
  composeMask,
  composeOutpaintSource,
  parseStrength,
} from "../src/settings/model-library/imageCanvasMask.js";

function solid(width: number, height: number, pick: (x: number, y: number) => [number, number, number]): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const [r, g, b] = pick(x, y);
    data.set([r, g, b, 255], (y * width + x) * 4);
  }
  return data;
}

test("geometry adds margins and refuses sizes the engine would refuse", () => {
  const plain = canvasGeometry(512, 512, NO_MARGINS);
  assert.deepEqual(plain, { ok: true, width: 512, height: 512, offsetX: 0, offsetY: 0, sourceWidth: 512, sourceHeight: 512 });
  const extended = canvasGeometry(512, 512, { left: 64, right: 128, top: 0, bottom: 256 });
  assert.ok(extended.ok);
  assert.equal(extended.width, 704);
  assert.equal(extended.height, 768);
  assert.equal(extended.offsetX, 64);
  assert.equal(extended.offsetY, 0);
  assert.equal(canvasGeometry(512, 512, { ...NO_MARGINS, left: 12 }).ok, false, "not a multiple of 8");
  assert.equal(canvasGeometry(512, 512, { ...NO_MARGINS, left: -64 }).ok, false);
  assert.equal(canvasGeometry(1920, 512, { ...NO_MARGINS, left: 256 }).ok, false, "wider than 2048");
  assert.equal(canvasGeometry(200, 512, NO_MARGINS).ok, false, "narrower than 256");
  assert.equal(canvasGeometry(2048, 2048, NO_MARGINS).ok, true);
});

test("the outpaint source keeps the source exactly and seeds margins from the nearest edge", () => {
  const source = solid(4, 2, (x, y) => [x * 10, y * 100, 7]);
  const geometry = { width: 4, height: 2, offsetX: 0, offsetY: 0, sourceWidth: 4, sourceHeight: 2 };
  assert.deepEqual(composeOutpaintSource(source, geometry), source);
  const wide = { width: 7, height: 4, offsetX: 2, offsetY: 1, sourceWidth: 4, sourceHeight: 2 };
  const out = composeOutpaintSource(source, wide);
  const at = (x: number, y: number) => Array.from(out.slice((y * 7 + x) * 4, (y * 7 + x) * 4 + 4));
  assert.deepEqual(at(2, 1), [0, 0, 7, 255], "source origin");
  assert.deepEqual(at(5, 2), [30, 100, 7, 255], "source last pixel");
  assert.deepEqual(at(0, 0), [0, 0, 7, 255], "top-left margin copies the corner");
  assert.deepEqual(at(6, 3), [30, 100, 7, 255], "bottom-right margin copies the corner");
  assert.deepEqual(at(6, 1), [30, 0, 7, 255], "right margin copies the row's edge");
  assert.throws(() => composeOutpaintSource(new Uint8ClampedArray(4), wide));
});

test("the mask is white where painted or in a margin and black elsewhere; invert flips only the source area", () => {
  const geometry = { width: 6, height: 4, offsetX: 1, offsetY: 0, sourceWidth: 4, sourceHeight: 4 };
  const brush = new Uint8ClampedArray(6 * 4 * 4);
  brush[(1 * 6 + 2) * 4 + 3] = 255; // painted
  brush[(2 * 6 + 3) * 4 + 3] = 100; // faint, under half: not painted
  const mask = composeMask(brush, geometry);
  const value = (pixels: Uint8ClampedArray, x: number, y: number) => pixels[(y * 6 + x) * 4]!;
  assert.equal(value(mask.pixels, 2, 1), 255);
  assert.equal(value(mask.pixels, 3, 2), 0);
  assert.equal(value(mask.pixels, 1, 0), 0);
  assert.equal(value(mask.pixels, 0, 3), 255, "left margin");
  assert.equal(value(mask.pixels, 5, 0), 255, "right margin");
  assert.equal(mask.margin, 8);
  assert.equal(mask.changed, 9);
  for (let index = 0; index < mask.pixels.length; index += 4) {
    assert.equal(mask.pixels[index + 3], 255);
    assert.ok(mask.pixels[index] === 0 || mask.pixels[index] === 255, "binary mask");
  }
  const inverted = composeMask(brush, geometry, true);
  assert.equal(value(inverted.pixels, 2, 1), 0);
  assert.equal(value(inverted.pixels, 1, 0), 255);
  assert.equal(value(inverted.pixels, 0, 0), 255, "margins stay white");
  assert.equal(inverted.changed, 24 - 1);
  assert.equal(composeMask(new Uint8ClampedArray(16 * 4), { width: 4, height: 4, offsetX: 0, offsetY: 0, sourceWidth: 4, sourceHeight: 4 }).changed, 0);
  assert.throws(() => composeMask(new Uint8ClampedArray(4), geometry));
});

test("pointer positions scale to image pixels and clamp to the canvas", () => {
  const rect = { left: 10, top: 20, width: 256, height: 128 };
  assert.deepEqual(canvasPoint(138, 84, rect, { width: 512, height: 256 }), { x: 256, y: 128 });
  assert.deepEqual(canvasPoint(0, 1000, rect, { width: 512, height: 256 }), { x: 0, y: 256 });
});

test("PNG data URLs and strength", () => {
  assert.equal(base64FromPngDataUrl("data:image/png;base64,iVBOR"), "iVBOR");
  assert.throws(() => base64FromPngDataUrl("data:image/jpeg;base64,/9j"));
  assert.deepEqual(parseStrength(""), { ok: true, value: 0.75 });
  assert.deepEqual(parseStrength("1"), { ok: true, value: 1 });
  assert.equal(parseStrength("0").ok, false);
  assert.equal(parseStrength("1.2").ok, false);
  assert.equal(parseStrength("x").ok, false);
});
