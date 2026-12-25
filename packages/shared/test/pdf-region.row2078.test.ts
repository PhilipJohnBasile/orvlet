// Run with: pnpm exec tsx --test packages/shared/test/pdf-region.row2078.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { pdfPageTop, pdfRegionFromDrag, pdfRegionRect, pdfRenderWindow } from "../src/index.js";

test("drag in any direction gives the same fractions, clamped to the page", () => {
  const forward = pdfRegionFromDrag(2, 400, 800, { x: 100, y: 200 }, { x: 300, y: 400 });
  const backward = pdfRegionFromDrag(2, 400, 800, { x: 300, y: 400 }, { x: 100, y: 200 });
  assert.deepEqual(forward, { page: 2, x: 0.25, y: 0.25, w: 0.5, h: 0.25 });
  assert.deepEqual(backward, forward);
  const clamped = pdfRegionFromDrag(1, 400, 800, { x: 300, y: 700 }, { x: 500, y: 900 })!;
  assert.equal(clamped.x + clamped.w, 1);
  assert.equal(clamped.y + clamped.h, 1);
});

test("tiny drags and bad pages are rejected", () => {
  assert.equal(pdfRegionFromDrag(1, 400, 800, { x: 1, y: 1 }, { x: 3, y: 100 }), null);
  assert.equal(pdfRegionFromDrag(0, 400, 800, { x: 1, y: 1 }, { x: 30, y: 100 }), null);
  assert.equal(pdfRegionFromDrag(1, 0, 800, { x: 1, y: 1 }, { x: 30, y: 100 }), null);
});

test("a region on an unrendered page is still placed from page heights", () => {
  const heights = [800, 800, 600, 800];
  assert.equal(pdfPageTop(heights, 3, 16), 1632);
  const rect = pdfRegionRect({ page: 3, x: 0.1, y: 0.5, w: 0.2, h: 0.1 }, heights, 500, 16)!;
  assert.deepEqual(rect, { left: 50, top: 1632 + 300, width: 100, height: 60 });
  assert.equal(pdfRegionRect({ page: 9, x: 0, y: 0, w: 1, h: 1 }, heights, 500, 16), null);
});

test("render window keeps visible pages plus overscan", () => {
  const heights = [800, 800, 800, 800, 800];
  assert.deepEqual(pdfRenderWindow(heights, 16, 0, 600, 1), [1, 2]);
  assert.deepEqual(pdfRenderWindow(heights, 16, 1700, 600, 1), [2, 3, 4]);
  assert.deepEqual(pdfRenderWindow(heights, 16, 100000, 600, 1), []);
});
