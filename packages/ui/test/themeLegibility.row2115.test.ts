// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/themeLegibility.row2115.test.ts
// Theme legibility gate (specs/themes.md "Legibility gate", ledger row 2115).
import assert from "node:assert/strict";
import test from "node:test";
import { BUILT_IN_COLOR_THEMES, resolveThemeTokens } from "@orvlet/shared/color-themes";
import {
  HOVER_DISTINCTION_MINIMUM,
  checkThemeLegibility,
  legibilityVerdict,
} from "@orvlet/shared/color-themes-legibility";

const appearances = ["light", "dim", "dark"] as const;

test("every built-in theme gives text AA on every resting surface it sets", () => {
  for (const id of BUILT_IN_COLOR_THEMES) {
    for (const appearance of appearances) {
      const warnings = checkThemeLegibility(resolveThemeTokens(id, undefined, appearance), appearance).filter(
        (warning) => warning.kind === "text",
      );
      assert.deepEqual(warnings.map((warning) => warning.message), [], `${id} ${appearance}`);
    }
  }
});

test("the high-contrast built-in reaches AAA on resting surfaces", () => {
  for (const appearance of appearances) {
    const warnings = checkThemeLegibility(resolveThemeTokens("high-contrast", undefined, appearance), appearance, "aaa");
    assert.deepEqual(warnings.filter((warning) => warning.kind === "text"), [], appearance);
  }
});

test("the gate reports a theme that is AA but not AAA", () => {
  const tokens = { background: "#ffffff", card: "#ffffff", popover: "#ffffff", foreground: "#595959", "foreground-subtle": "#767676" };
  assert.deepEqual(checkThemeLegibility(tokens, "light", "aa").filter((w) => w.kind === "text"), []);
  const aaa = checkThemeLegibility(tokens, "light", "aaa").filter((w) => w.kind === "text");
  assert.ok(aaa.length >= 1);
  assert.match(aaa[0]!.message, /needs 7:1 \(AAA\)/);
});

test("low-contrast text on a resting surface warns, and below 3:1 refuses", () => {
  const warn = checkThemeLegibility({ background: "#ffffff", foreground: "#222222", "foreground-subtle": "#8a8a8a" }, "light");
  assert.ok(warn.some((w) => w.kind === "text" && w.token === "foreground-subtle" && w.surface === "background"));
  assert.equal(legibilityVerdict(warn), "warn");
  const refuse = checkThemeLegibility({ background: "#777777", foreground: "#888888" }, "dark");
  assert.equal(legibilityVerdict(refuse), "refuse");
  assert.equal(legibilityVerdict([]), "ok");
});

test("a hover fill under 1.15:1 against a resting surface warns", () => {
  const faint = checkThemeLegibility({ background: "#ffffff", hover: "rgba(0, 0, 0, 0.02)" }, "light").filter(
    (w) => w.kind === "hover",
  );
  assert.ok(faint.length >= 1);
  assert.ok(faint.every((w) => w.ratio < HOVER_DISTINCTION_MINIMUM && w.minimum === 1.15));
  const strong = checkThemeLegibility({ background: "#ffffff", hover: "rgba(0, 0, 0, 0.2)" }, "light").filter(
    (w) => w.kind === "hover",
  );
  assert.deepEqual(strong, []);
  // No hover token set: nothing is invented.
  assert.deepEqual(checkThemeLegibility({ background: "#ffffff" }, "light").filter((w) => w.kind === "hover"), []);
});

test("every built-in theme's hover fill meets 1.15:1 against every resting surface", () => {
  for (const id of BUILT_IN_COLOR_THEMES) {
    if (id === "default") continue;
    for (const appearance of appearances) {
      const warnings = checkThemeLegibility(resolveThemeTokens(id, undefined, appearance), appearance);
      assert.deepEqual(warnings.map((w) => w.message), [], `${id} ${appearance}`);
      assert.equal(legibilityVerdict(warnings), "ok");
    }
  }
});

test("the stylesheet's own hover fills meet 1.15:1 on its resting surfaces", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  for (const [selector, appearance] of [
    [".theme-orvlet-light", "light"],
    [".theme-orvlet-dim", "dim"],
    [".theme-orvlet-dark", "dark"],
  ] as const) {
    const start = css.indexOf(`${selector} {`);
    const block = css.slice(start, css.indexOf("\n}", start));
    const token = (name: string) => new RegExp(`--color-${name}:\\s*([^;]+);`).exec(block)?.[1]?.trim();
    const tokens: Record<string, string> = {};
    for (const name of ["hover", "background", "header", "panel", "sidebar", "card", "popover", "input", "menu"]) {
      const value = token(name);
      if (value) tokens[name] = value;
    }
    assert.ok(tokens.hover && tokens.background, `${selector} sets hover and background`);
    const warnings = checkThemeLegibility(tokens, appearance).filter((w) => w.kind === "hover");
    assert.deepEqual(warnings.map((w) => w.message), [], selector);
  }
});
