// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-seasonal-theme.test.ts
// specs/tui-retro-look.md, "Seasonal and holiday themes": every seasonal palette against WCAG
// (text 4.5:1, accents 3:1, the status bar 4.5:1, light and dark), `off` and the colourless
// paths returning the unchanged tokens, and `auto` following the local date.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SEASONAL_THEME_IDS, type SeasonalThemeId } from "@orvlet/shared/seasonal-themes";
import {
  RETRO90_TUI_THEME,
  contrastRatio,
  resolveSeasonalThemeId,
  resolveTuiLook,
  tuiLookChrome,
  tuiLookTokens,
} from "../src/theme/index.ts";
import type { TuiLookChrome } from "../src/theme/look-palettes.ts";
import type { TuiThemeTokens } from "../src/theme/types.ts";

const MODES = ["light", "dark"] as const;
const LOOKS = ["retro", "classic"] as const;

const hex = (color: unknown): string => {
  assert.equal(typeof color, "string", `expected a hex colour, got ${String(color)}`);
  return color as string;
};

test("every seasonal palette meets WCAG in light and dark for retro and classic", () => {
  for (const id of SEASONAL_THEME_IDS) {
    for (const mode of MODES) {
      for (const look of LOOKS) {
        const name = `${id}/${mode}/${look}`;
        const resolved = resolveTuiLook({ look, depth: "truecolor", mode, seasonalTheme: id });
        assert.equal(resolved.seasonal, id, name);
        const tokens = tuiLookTokens(resolved);
        const chrome = tuiLookChrome(resolved);
        const backgrounds: readonly (readonly [string, unknown])[] = [
          ["background", tokens.background],
          ["panel", tokens.backgroundPanel],
          ["userMessage", tokens.backgroundMessageUser],
        ];
        const texts: readonly (readonly [string, unknown])[] = [
          ["text", tokens.text],
          ["textMuted", tokens.textMuted],
        ];
        for (const [backgroundName, background] of backgrounds) {
          for (const [textName, text] of texts) {
            const ratio = contrastRatio(hex(text), hex(background));
            assert.ok(ratio >= 4.5, `${name} ${textName}/${backgroundName}: ${ratio.toFixed(2)}:1`);
          }
        }
        const accents: readonly (readonly [string, unknown])[] = [
          ["primary", tokens.primary],
          ["accent", tokens.accent],
          ["error", tokens.error],
          ["warning", tokens.warning],
          ["success", tokens.success],
        ];
        for (const [accentName, accent] of accents) {
          for (const [backgroundName, background] of backgrounds) {
            const ratio = contrastRatio(hex(accent), hex(background));
            assert.ok(ratio >= 3, `${name} ${accentName}/${backgroundName}: ${ratio.toFixed(2)}:1`);
          }
        }
        const statusPairs: readonly (readonly [string, unknown])[] = [
          ["status text", chrome.statusBarText],
          ["status accent", chrome.statusBarAccent],
          ["status warning", chrome.statusBarWarning],
          ["status muted", chrome.statusBarMuted],
        ];
        for (const [label, foreground] of statusPairs) {
          const ratio = contrastRatio(hex(foreground), hex(chrome.statusBarBackground));
          assert.ok(ratio >= 4.5, `${name} ${label}: ${ratio.toFixed(2)}:1`);
        }
        // The recolour touches colours only: mode and the reduced-motion opacity stay put.
        const base = tuiLookTokens(resolveTuiLook({ look, depth: "truecolor", mode }));
        assert.equal(tokens.mode, base.mode, name);
        assert.equal(tokens.thinkingOpacity, base.thinkingOpacity, name);
        assert.notEqual(tokens, base, name);
      }
    }
  }
});

test("off returns the unchanged look tokens and chrome", () => {
  for (const mode of MODES) {
    for (const look of LOOKS) {
      const off = resolveTuiLook({ look, depth: "truecolor", mode, seasonalTheme: "off" });
      const plain = resolveTuiLook({ look, depth: "truecolor", mode });
      assert.equal(off.seasonal, undefined);
      assert.strictEqual(tuiLookTokens(off), tuiLookTokens(plain), `${mode}/${look} tokens`);
      assert.strictEqual(tuiLookChrome(off), tuiLookChrome(plain), `${mode}/${look} chrome`);
    }
  }
});

test("NO_COLOR, plain and 16-colour terminals are never recoloured", () => {
  const cases = [
    { look: "retro", depth: "none" as const },
    { look: "classic", depth: "none" as const },
    { look: "plain", depth: "truecolor" as const },
    { look: "retro", depth: "16" as const },
    { look: "classic", depth: "16" as const },
  ];
  for (const { look, depth } of cases) {
    for (const mode of MODES) {
      const name = `${look}/${depth}/${mode}`;
      const seasonal = resolveTuiLook({ look, depth, mode, seasonalTheme: "halloween" });
      const base = resolveTuiLook({ look, depth, mode });
      assert.equal(seasonal.seasonal, undefined, name);
      assert.strictEqual(tuiLookTokens(seasonal), tuiLookTokens(base), `${name} tokens`);
      assert.strictEqual(tuiLookChrome(seasonal), tuiLookChrome(base), `${name} chrome`);
    }
  }
  for (const mode of MODES) {
    const auto = resolveTuiLook({ look: "plain", depth: "truecolor", mode, seasonalTheme: "auto" });
    assert.equal(auto.seasonal, undefined, `plain stays plain in ${mode}`);
  }
});

test("auto follows the local date; a manual id is used as it is", () => {
  const cases: readonly (readonly [Date, SeasonalThemeId])[] = [
    [new Date(2026, 9, 31), "halloween"],
    [new Date(2027, 1, 6), "lunar-new-year"],
    [new Date(2026, 11, 25), "winter-holidays"],
    [new Date(2026, 6, 4), "summer"],
    [new Date(2026, 0, 1), "new-year"],
  ];
  for (const [now, expected] of cases) {
    const resolved = resolveTuiLook({
      look: "retro",
      depth: "truecolor",
      mode: "dark",
      seasonalTheme: "auto",
      now,
    });
    assert.equal(resolved.seasonal, expected, now.toDateString());
    assert.equal(resolveSeasonalThemeId("auto", now), expected, now.toDateString());
  }
  const manual = resolveTuiLook({
    look: "classic",
    depth: "truecolor",
    mode: "light",
    seasonalTheme: "spring",
    now: new Date(2026, 11, 25),
  });
  assert.equal(manual.seasonal, "spring", "a manual choice ignores the date");
  assert.equal(resolveSeasonalThemeId("lunar-new-year", new Date(2026, 6, 4)), "lunar-new-year");
});

test("the seasonal chrome recolours the status bar and banner only for that look", () => {
  const resolved = resolveTuiLook({
    look: "retro",
    depth: "truecolor",
    mode: "dark",
    seasonalTheme: "winter-holidays",
  });
  const base: TuiLookChrome = tuiLookChrome(resolveTuiLook({ look: "retro", depth: "truecolor", mode: "dark" }));
  const seasonal: TuiLookChrome = tuiLookChrome(resolved);
  assert.equal(seasonal.statusBarBackground, "#14532d");
  assert.equal(seasonal.bannerRows.length, base.bannerRows.length);
  assert.equal(seasonal.bannerRule.length, base.bannerRule.length);
  assert.notEqual(seasonal.bannerTagline, base.bannerTagline);
  // Base token objects are shared constants; the seasonal one is its own object.
  const tokens: TuiThemeTokens = tuiLookTokens(resolved);
  assert.notEqual(tokens, RETRO90_TUI_THEME);
});
