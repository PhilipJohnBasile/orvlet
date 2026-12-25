// Run with: cd packages/ui && pnpm exec tsx --test test/terminalContrast.row2090.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { contrastRatio, isHighContrastRoot, liftToContrast, stripDimAttribute, terminalContrastFloor } from "../src/terminal/terminalContrast.js";

const E = "\u001b";

test("floor is 4.5 normally and 7 in increased contrast", () => {
  assert.equal(terminalContrastFloor(false), 4.5);
  assert.equal(terminalContrastFloor(true), 7);
  assert.equal(isHighContrastRoot({ getAttribute: () => "more" }), true);
  assert.equal(isHighContrastRoot({ getAttribute: () => null }), false);
  assert.equal(isHighContrastRoot(null), false);
});

test("contrast math: black on white is 21, identical colours 1", () => {
  assert.equal(Math.round(contrastRatio([0, 0, 0], [255, 255, 255])), 21);
  assert.equal(contrastRatio([10, 10, 10], [10, 10, 10]), 1);
});

test("liftToContrast reaches the floor without touching readable colours", () => {
  const bg: [number, number, number] = [30, 30, 30];
  assert.deepEqual(liftToContrast([240, 240, 240], bg, 4.5), [240, 240, 240]);
  const lifted = liftToContrast([50, 50, 50], bg, 7);
  assert.ok(contrastRatio(lifted, bg) >= 7);
  const onLight = liftToContrast([220, 220, 220], [255, 255, 255], 4.5);
  assert.ok(contrastRatio(onLight, [255, 255, 255]) >= 4.5);
});

test("stripDimAttribute removes only SGR 2", () => {
  assert.equal(stripDimAttribute(`${E}[2mdim${E}[0m`), `dim${E}[0m`);
  assert.equal(stripDimAttribute(`${E}[1;2;31mx`), `${E}[1;31mx`);
  assert.equal(stripDimAttribute(`${E}[38;5;2mx${E}[38;2;2;2;2my`), `${E}[38;5;2mx${E}[38;2;2;2;2my`);
  assert.equal(stripDimAttribute("plain"), "plain");
  assert.equal(stripDimAttribute(`${E}[1mb`), `${E}[1mb`);
});
