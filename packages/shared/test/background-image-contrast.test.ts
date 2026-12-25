import assert from "node:assert/strict";
import test from "node:test";
import {
  clampBackgroundOpacity,
  worstCaseContrast,
} from "../src/background-image-contrast.js";

const white = { r: 255, g: 255, b: 255, a: 1 };
const black = { r: 0, g: 0, b: 0, a: 1 };
const base = white;
const common = { text: black, surface: white, base };

test("keeps the request when the image is light enough", () => {
  const r = clampBackgroundOpacity({
    ...common,
    opacity: 0.8,
    imageDarkest: white,
    imageBrightest: white,
  });
  assert.deepEqual(r, { opacity: 0.8, clamped: false });
});
test("lowers opacity for a dark image under dark text and meets 4.5:1", () => {
  const input = { ...common, imageDarkest: black, imageBrightest: black };
  const r = clampBackgroundOpacity({ ...input, opacity: 1 });
  assert.equal(r.clamped, true);
  assert.ok(r.opacity > 0);
  assert.ok(r.opacity < 1);
  assert.ok(worstCaseContrast(input, r.opacity) >= 4.5);
});
test("returns 0 when even the bare surface fails, and handles bad input", () => {
  assert.equal(
    clampBackgroundOpacity({
      ...common,
      text: white,
      opacity: 1,
      imageDarkest: white,
      imageBrightest: white,
    }).opacity,
    0,
  );
  assert.equal(
    clampBackgroundOpacity({
      ...common,
      opacity: Number.NaN,
      imageDarkest: white,
      imageBrightest: white,
    }).opacity,
    0,
  );
  assert.equal(
    clampBackgroundOpacity({
      ...common,
      opacity: 5,
      imageDarkest: white,
      imageBrightest: white,
    }).opacity,
    1,
  );
});
