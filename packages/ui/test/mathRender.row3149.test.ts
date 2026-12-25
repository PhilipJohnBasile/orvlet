import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeBackslashMath } from "../src/lib/mathDelimiters.js";
import { normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";

test("row 3149: \\( \\) and \\[ \\] become dollar math outside code", () => {
  assert.equal(normalizeBackslashMath("Inline \\(x^2\\) here"), "Inline $x^2$ here");
  assert.equal(normalizeBackslashMath("Before \\[a+b\\] after"), "Before \n$$\na+b\n$$\n after");
  assert.equal(normalizeBackslashMath("Keep `\\(code\\)` and \\(real\\)"), "Keep `\\(code\\)` and $real$");
});

test("row 3149: math fences become display math, other fences and escaped dollars are untouched", () => {
  assert.equal(normalizeBackslashMath("```math\nx = y\n```"), "$$\nx = y\n$$");
  const code = "```ts\nconst re = /\\(a\\)/;\n```";
  assert.equal(normalizeBackslashMath(code), code);
  assert.equal(normalizeBackslashMath("It costs \\$5 and \\$6"), "It costs \\$5 and \\$6");
});

test("row 3149/3150: new appearance preferences normalize field by field", () => {
  const prefs = normalizeAppearancePreferences({ renderMath: false, panelAnimationMs: 999, promptFont: "code", terminalFont: "menlo", codeWordWrap: true, fontSmoothing: "antialiased" });
  assert.equal(prefs.renderMath, false);
  assert.equal(prefs.panelAnimationMs, 400);
  assert.equal(prefs.promptFont, "code");
  assert.equal(prefs.terminalFont, "menlo");
  assert.equal(prefs.codeWordWrap, true);
  assert.equal(prefs.fontSmoothing, "antialiased");
  const defaults = normalizeAppearancePreferences({ renderMath: true, promptFont: "interface", terminalFont: "system", fontSmoothing: "auto", panelAnimationMs: "x" });
  assert.equal(defaults.renderMath, undefined);
  assert.equal(defaults.promptFont, undefined);
  assert.equal(defaults.terminalFont, undefined);
  assert.equal(defaults.fontSmoothing, undefined);
  assert.equal(defaults.panelAnimationMs, undefined);
});
