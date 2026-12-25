// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/htmlWidthPresets.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { HTML_WIDTH_PRESETS, htmlFrameGeometry, readHtmlWidthPreset } from "../src/artifacts/htmlWidthPresets.js";

test("the presets are Desktop 1280, Tablet 768, Phone 390 and Fill", () => {
  assert.deepEqual(
    HTML_WIDTH_PRESETS.map((entry) => [entry.label, entry.width]),
    [["Desktop 1280", 1280], ["Tablet 768", 768], ["Phone 390", 390], ["Fill", null]],
  );
});

test("a design width wider than the pane is scaled down and keeps full pane height", () => {
  const geometry = htmlFrameGeometry("desktop", 640, 800);
  assert.equal(geometry.width, 1280);
  assert.equal(geometry.scale, 0.5);
  assert.equal(geometry.height, 1600);
});

test("a design width that fits renders unscaled and Fill follows the pane", () => {
  assert.deepEqual(htmlFrameGeometry("phone", 600, 500), { width: 390, height: 500, scale: 1 });
  assert.deepEqual(htmlFrameGeometry("fill", 600, 500), { width: 600, height: 500, scale: 1 });
  assert.equal(htmlFrameGeometry("tablet", 0, 0).scale <= 1, true);
});

test("the stored preset reads back and anything else is Fill", () => {
  assert.equal(readHtmlWidthPreset({ getItem: () => "tablet" }), "tablet");
  assert.equal(readHtmlWidthPreset({ getItem: () => "weird" }), "fill");
  assert.equal(readHtmlWidthPreset({ getItem: () => { throw new Error("no"); } }), "fill");
  assert.equal(readHtmlWidthPreset(null), "fill");
});
