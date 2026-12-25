// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/colorThemePreview.test.ts
// The theme preview paints the workspace stage as the chosen theme will: Clean draws no backdrop (a flat canvas,
// DESIGN.md "Theme Modes"), other named themes their panoramic SVG.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { previewColorTheme } from "../src/lib/colorThemePreview.js";
import { resolveThemeStageBackdropUrl } from "../src/lib/themeBackdrops.js";

const document = testDom.window.document;

function previewedBackdrop(id: "clean" | "odyssey"): string {
  const stop = previewColorTheme(document.documentElement, id);
  try {
    const style = document.head.querySelector<HTMLStyleElement>(`style[data-color-theme-preview="${id}"]`);
    assert.ok(style?.sheet, "the preview stylesheet is installed");
    const rule = style.sheet.cssRules[0] as CSSStyleRule;
    return rule.style.getPropertyValue("--theme-stage-backdrop").trim();
  } finally {
    stop();
  }
}

test("previewing Clean shows the flat stage the live workspace paints", () => {
  assert.equal(previewedBackdrop("clean"), "none");
});

test("previewing another named theme still shows its backdrop", () => {
  const value = previewedBackdrop("odyssey");
  assert.match(value, /^url\(/u);
  assert.ok(value.includes(resolveThemeStageBackdropUrl("odyssey", "light")), value);
});
