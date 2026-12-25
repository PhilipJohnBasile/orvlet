// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/themeSlots.row2121.test.ts
// Theme mode plus contrast level, current slot and unavailable theme warning
// (specs/themes.md "Theme slots", ledger row 2121).
import assert from "node:assert/strict";
import test from "node:test";
import { colorThemeVariables } from "../src/lib/colorThemes.js";
import {
  appearancePreferencesPatchSchema,
  describeThemeSlot,
  effectiveColorTheme,
  findUnavailableThemeId,
  normalizeAppearancePreferences,
  resolveThemeSlot,
  stripThemeNotices,
  themeModeOf,
} from "@orvlet/shared/appearance-preferences";

test("mode maps from the stored preference", () => {
  assert.equal(themeModeOf("orvlet-light"), "light");
  assert.equal(themeModeOf("orvlet-dim"), "dim");
  assert.equal(themeModeOf("dim"), "dim");
  assert.equal(themeModeOf("orvlet-dark"), "dark");
  assert.equal(themeModeOf("system"), "system");
  assert.equal(themeModeOf(undefined), "system");
});

test("the slot follows mode and contrast; System follows the device", () => {
  const device = { prefersDark: true, prefersMoreContrast: false };
  assert.deepEqual(resolveThemeSlot("system", "system", device), { appearance: "dark", level: "default" });
  assert.deepEqual(resolveThemeSlot("system", "system", { prefersDark: false, prefersMoreContrast: true }), { appearance: "light", level: "high" });
  assert.deepEqual(resolveThemeSlot("light", "increased", device), { appearance: "light", level: "high" });
  assert.deepEqual(resolveThemeSlot("dim", "standard", device), { appearance: "dim", level: "default" });
  assert.deepEqual(resolveThemeSlot("dim", "increased", device), { appearance: "dim", level: "high" });
  assert.deepEqual(resolveThemeSlot("dark", "standard", { prefersDark: false, prefersMoreContrast: true }), { appearance: "dark", level: "default" });
  assert.equal(describeThemeSlot({ appearance: "dark", level: "high" }), "Dark, high contrast");
  assert.equal(describeThemeSlot({ appearance: "dim", level: "default" }), "Dim, default contrast");
  assert.equal(describeThemeSlot({ appearance: "dim", level: "high" }), "Dim, high contrast");
  assert.equal(describeThemeSlot({ appearance: "light", level: "default" }), "Light, default contrast");
});

test("moving mode or contrast never changes the theme family", () => {
  const before = normalizeAppearancePreferences({ colorTheme: "slate", contrast: "standard" });
  const after = normalizeAppearancePreferences({ ...before, contrast: "increased" });
  assert.equal(after.colorTheme, "slate");
  assert.equal(after.unavailableThemeId, undefined);
});

test("an unavailable configured theme id is reported and the default is used", () => {
  const unknown = normalizeAppearancePreferences({ colorTheme: "aurora-borealis", accent: "blue" });
  assert.equal(unknown.colorTheme, "clean");
  assert.equal(unknown.unavailableThemeId, "aurora-borealis");
  assert.equal(unknown.accent, "blue", "other fields stay");
  const missingCustom = normalizeAppearancePreferences({ colorTheme: "custom" });
  assert.equal(missingCustom.colorTheme, "clean");
  assert.equal(missingCustom.unavailableThemeId, "custom");
  const valid = normalizeAppearancePreferences({ colorTheme: "custom", customTheme: { name: "Mine", light: { background: "#ffffff" } } });
  assert.equal(valid.colorTheme, "custom");
  assert.equal(valid.unavailableThemeId, undefined);
  assert.equal(normalizeAppearancePreferences({}).unavailableThemeId, undefined);
  assert.equal(normalizeAppearancePreferences({ colorTheme: "slate" }).unavailableThemeId, undefined);
});

test("the notice is bounded, clean, never written back and does not break a round trip", () => {
  assert.equal(findUnavailableThemeId("x".repeat(500), false)?.length, 80);
  assert.equal(findUnavailableThemeId("bad\u0000id\u001f", false), "badid");
  assert.equal(findUnavailableThemeId("\u0000", false), undefined);
  assert.equal(findUnavailableThemeId(42, false), undefined);
  const read = normalizeAppearancePreferences({ colorTheme: "gone" });
  // A round-tripped read value validates against the write schema.
  assert.ok(appearancePreferencesPatchSchema.safeParse(read).success);
  // The settings snapshot is normalized once on read and again by Settings: the notice must survive that.
  assert.equal(normalizeAppearancePreferences(read).unavailableThemeId, "gone");
  // Writers store the stripped form, which no longer carries the notice.
  assert.equal(normalizeAppearancePreferences(stripThemeNotices(read)).unavailableThemeId, undefined);
});

test("per-slot themes: a configured slot wins, the others use the chosen family, mode and contrast pick the slot", () => {
  const prefs = normalizeAppearancePreferences({
    colorTheme: "slate",
    slotThemes: { "dark-high": "high-contrast", "light-default": "paper" },
  });
  assert.deepEqual(prefs.slotThemes, { "dark-high": "high-contrast", "light-default": "paper" });
  const device = { prefersDark: false, prefersMoreContrast: false };
  assert.equal(effectiveColorTheme(prefs, resolveThemeSlot("dark", "increased", device)), "high-contrast");
  assert.equal(effectiveColorTheme(prefs, resolveThemeSlot("light", "standard", device)), "paper");
  assert.equal(effectiveColorTheme(prefs, resolveThemeSlot("dark", "standard", device)), "slate");
  assert.equal(effectiveColorTheme(prefs, resolveThemeSlot("light", "increased", device)), "slate");
  // System contrast follows the device.
  assert.equal(effectiveColorTheme(prefs, resolveThemeSlot("dark", "system", { ...device, prefersMoreContrast: true })), "high-contrast");
});

test("per-slot themes change the applied variables for that slot only", () => {
  const prefs = normalizeAppearancePreferences({ colorTheme: "slate", slotThemes: { "dark-high": "paper" } });
  const slate = colorThemeVariables({ ...prefs, slotThemes: undefined }, "dark", true);
  const slotted = colorThemeVariables(prefs, "dark", true);
  assert.notDeepEqual(slotted, slate, "the dark/high slot uses its own theme");
  assert.deepEqual(colorThemeVariables(prefs, "dark", false), colorThemeVariables({ ...prefs, slotThemes: undefined }, "dark", false));
  assert.deepEqual(colorThemeVariables(prefs, "light", true), colorThemeVariables({ ...prefs, slotThemes: undefined }, "light", true));
});

test("an unavailable slot theme is reported once, bounded, dropped, and never written back", () => {
  const prefs = normalizeAppearancePreferences({
    colorTheme: "forest",
    slotThemes: { "light-high": "gone-theme\u0007" + "x".repeat(200), "dark-default": "ocean", "light-default": "custom" },
  });
  assert.deepEqual(prefs.slotThemes, { "dark-default": "ocean" });
  assert.equal(prefs.unavailableSlotThemes?.["light-high"]?.length, 80);
  assert.ok(!prefs.unavailableSlotThemes?.["light-high"]?.includes("\u0007"));
  assert.equal(prefs.unavailableSlotThemes?.["light-default"], "custom", "custom without a theme file is unavailable");
  assert.equal(prefs.colorTheme, "forest", "other preferences are untouched");
  // Round trip through the write schema, then normalization again: the notice is gone, the good slot stays.
  const parsed = appearancePreferencesPatchSchema.safeParse(prefs);
  assert.equal(parsed.success, true);
  assert.deepEqual(normalizeAppearancePreferences(prefs).unavailableSlotThemes, prefs.unavailableSlotThemes, "survives the second normalization");
  const again = normalizeAppearancePreferences(stripThemeNotices(prefs));
  assert.equal(again.unavailableSlotThemes, undefined);
  assert.deepEqual(again.slotThemes, { "dark-default": "ocean" });
  // The write schema refuses an unknown slot theme outright.
  assert.equal(appearancePreferencesPatchSchema.safeParse({ ...prefs, slotThemes: { "dark-high": "nope" } }).success, false);
  assert.equal(appearancePreferencesPatchSchema.safeParse({ ...prefs, slotThemes: { sideways: "ocean" } }).success, false);
});
