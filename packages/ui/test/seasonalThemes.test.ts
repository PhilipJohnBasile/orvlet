// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/seasonalThemes.test.ts
// Seasonal and holiday themes (specs/themes.md, "Seasonal and holiday themes"): the local-date
// rules, the automatic-switching switch, manual choice, and every palette against the contrast
// check and the AA legibility gate in light and dark.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILT_IN_COLOR_THEMES,
  BUILT_IN_THEME_DEFINITIONS,
  COLOR_THEME_IDS,
  SEASONAL_THEME_DEFINITIONS,
  checkThemeContrast,
  colorThemeName,
  resolveThemeTokens,
} from "@orvlet/shared/color-themes";
import { checkThemeLegibility } from "@orvlet/shared/color-themes-legibility";
import {
  DEFAULT_APPEARANCE_PREFERENCES,
  effectiveColorTheme,
  normalizeAppearancePreferences,
  type ThemeSlot,
} from "@orvlet/shared/appearance-preferences";
import {
  LUNAR_NEW_YEAR_DATES,
  SEASONAL_THEME_IDS,
  SEASONAL_THEME_NAMES,
  seasonalThemeForDate,
  type SeasonalThemeId,
} from "@orvlet/shared/seasonal-themes";
import { colorThemeVariables } from "../src/lib/colorThemes.js";
import { applyAppearancePreferences } from "../src/lib/appearancePreferences.js";

const date = (year: number, month: number, day: number): Date => new Date(year, month - 1, day);
const LIGHT_SLOT: ThemeSlot = { appearance: "light", level: "default" };

test("the local date picks the seasonal theme: holidays win over seasons", () => {
  const cases: readonly (readonly [Date, SeasonalThemeId, string])[] = [
    [date(2026, 10, 31), "halloween", "acceptance"],
    [date(2026, 10, 24), "halloween", "window opens"],
    [date(2026, 11, 1), "autumn", "November is autumn"],
    [date(2026, 12, 14), "winter", "before the winter holidays"],
    [date(2026, 12, 15), "winter-holidays", "window opens"],
    [date(2026, 12, 25), "winter-holidays", "acceptance"],
    [date(2026, 12, 28), "winter-holidays", "window closes"],
    [date(2026, 12, 29), "new-year", "window opens"],
    [date(2027, 1, 1), "new-year", "New Year's Day"],
    [date(2027, 1, 3), "new-year", "window closes"],
    [date(2027, 1, 4), "winter", "after the new-year window"],
    [date(2026, 7, 4), "summer", "acceptance"],
    [date(2026, 3, 1), "spring", "March"],
    [date(2026, 5, 31), "spring", "May"],
    [date(2026, 6, 1), "summer", "June"],
    [date(2026, 8, 31), "summer", "August"],
    [date(2026, 9, 1), "autumn", "September"],
    [date(2026, 1, 5), "winter", "January"],
    [date(2026, 2, 5), "winter", "early February"],
    [date(2026, 2, 10), "valentines", "Valentine window opens"],
    [date(2026, 2, 13), "valentines", "day before Valentine's Day"],
    [date(2026, 2, 14), "valentines", "February 14 beats the Lunar window"],
    [date(2026, 2, 15), "lunar-new-year", "three days before 2026-02-17"],
    [date(2026, 2, 17), "lunar-new-year", "the tabled day"],
    [date(2026, 2, 23), "lunar-new-year", "six days after"],
    [date(2026, 2, 24), "winter", "after the Lunar window the season applies"],
    [date(2027, 2, 6), "lunar-new-year", "acceptance"],
    [date(2027, 2, 10), "lunar-new-year", "overlap: Lunar wins over Valentine"],
    [date(2027, 2, 13), "valentines", "outside the 2027 window"],
    [date(2041, 2, 16), "winter", "outside the table: the season applies, never Lunar"],
  ];
  for (const [when, expected, why] of cases) {
    assert.equal(seasonalThemeForDate(when), expected, `${when.toDateString()}: ${why}`);
  }
});

test("the Lunar table covers 2026-2040 only", () => {
  assert.equal(LUNAR_NEW_YEAR_DATES[2026], "02-17");
  assert.equal(LUNAR_NEW_YEAR_DATES[2040], "02-12");
  assert.equal(LUNAR_NEW_YEAR_DATES[2025], undefined);
  assert.equal(LUNAR_NEW_YEAR_DATES[2041], undefined);
});

test("default preferences produce Clean on any date", () => {
  const preferences = normalizeAppearancePreferences({});
  assert.equal(preferences.colorTheme, "clean");
  assert.equal(preferences.autoSeasonalThemes, undefined, "absent means off");
  for (const when of [date(2026, 10, 31), date(2026, 7, 4), date(2027, 2, 6)]) {
    assert.equal(effectiveColorTheme(preferences, LIGHT_SLOT, when), "clean", when.toDateString());
  }
});

test("the switch off keeps the saved theme; on, the local date decides", () => {
  const saved = normalizeAppearancePreferences({ colorTheme: "slate" });
  const auto = { ...saved, autoSeasonalThemes: true };
  assert.equal(effectiveColorTheme(saved, LIGHT_SLOT, date(2026, 10, 31)), "slate", "off: the saved theme");
  assert.equal(effectiveColorTheme(auto, LIGHT_SLOT, date(2026, 10, 31)), "halloween");
  assert.equal(effectiveColorTheme(auto, LIGHT_SLOT, date(2027, 2, 6)), "lunar-new-year");
  assert.equal(effectiveColorTheme(auto, LIGHT_SLOT, date(2026, 12, 25)), "winter-holidays");
  assert.equal(effectiveColorTheme(auto, LIGHT_SLOT, date(2026, 7, 4)), "summer");
  // A per-slot choice is the user's choice too, until the switch asks for the date.
  const slotted = { ...saved, slotThemes: { "light-default": "paper" as const } };
  assert.equal(effectiveColorTheme(slotted, LIGHT_SLOT, date(2026, 10, 31)), "paper");
  assert.equal(effectiveColorTheme({ ...slotted, autoSeasonalThemes: true }, LIGHT_SLOT, date(2026, 10, 31)), "halloween");
  // Manual choice with the switch off is used whatever the date says.
  const manual = normalizeAppearancePreferences({ colorTheme: "halloween" });
  assert.equal(effectiveColorTheme(manual, LIGHT_SLOT, date(2026, 7, 4)), "halloween");
  // Reading the theme never writes the saved themes back.
  const frozen = Object.freeze({ ...manual, autoSeasonalThemes: true });
  assert.equal(effectiveColorTheme(frozen, LIGHT_SLOT, date(2026, 7, 4)), "summer");
  assert.equal(frozen.colorTheme, "halloween");
  assert.equal(saved.colorTheme, "slate");
});

test("only true turns automatic seasonal switching on", () => {
  assert.equal(normalizeAppearancePreferences({ autoSeasonalThemes: true }).autoSeasonalThemes, true);
  assert.equal(normalizeAppearancePreferences({ autoSeasonalThemes: false }).autoSeasonalThemes, undefined);
  assert.equal(normalizeAppearancePreferences({ autoSeasonalThemes: "on" }).autoSeasonalThemes, undefined);
  const roundTrip = normalizeAppearancePreferences({ ...DEFAULT_APPEARANCE_PREFERENCES, autoSeasonalThemes: true });
  assert.equal(roundTrip.autoSeasonalThemes, true);
});

test("every seasonal theme is a manual color theme, outside the pinned built-in list", () => {
  for (const id of SEASONAL_THEME_IDS) {
    assert.ok(COLOR_THEME_IDS.includes(id), `${id} is a color theme id`);
    assert.ok(id in SEASONAL_THEME_DEFINITIONS, `${id} has a definition`);
    assert.equal(colorThemeName(id), SEASONAL_THEME_NAMES[id]);
    assert.equal((BUILT_IN_COLOR_THEMES as readonly string[]).includes(id), false, `${id} is not built-in`);
  }
  assert.equal(colorThemeName("clean"), "Clean");
  assert.equal(colorThemeName("odyssey"), "Odyssey");
});

test("every seasonal theme sets the full token map and passes contrast and AA legibility", () => {
  for (const id of SEASONAL_THEME_IDS) {
    const definition = SEASONAL_THEME_DEFINITIONS[id];
    assert.equal(definition.name, SEASONAL_THEME_NAMES[id]);
    for (const appearance of ["light", "dim", "dark"] as const) {
      const tokens = resolveThemeTokens(id, undefined, appearance);
      const reference = resolveThemeTokens("odyssey", undefined, appearance);
      assert.deepEqual(
        Object.keys(tokens).sort(),
        Object.keys(reference).sort(),
        `${id} ${appearance}: the full token map`,
      );
      const contrast = checkThemeContrast(tokens, appearance);
      assert.equal(
        contrast.length,
        0,
        `${id} ${appearance}: ${contrast.map((warning) => warning.message).join("; ")}`,
      );
      const legibility = checkThemeLegibility(tokens, appearance, "aa");
      assert.equal(
        legibility.length,
        0,
        `${id} ${appearance}: ${legibility.map((warning) => warning.message).join("; ")}`,
      );
    }
  }
});

test("the applied variables follow the date only when the switch is on", () => {
  const when = date(2026, 10, 31);
  const off = colorThemeVariables({ colorTheme: "odyssey", accent: "default" }, "dark", false, when);
  assert.equal(off["--color-brand"], BUILT_IN_THEME_DEFINITIONS.odyssey.dark.brand);
  const on = colorThemeVariables(
    { colorTheme: "odyssey", accent: "default", autoSeasonalThemes: true },
    "dark",
    false,
    when,
  );
  assert.equal(on["--color-brand"], SEASONAL_THEME_DEFINITIONS.halloween.dark.brand);
  assert.equal(on["--color-background"], SEASONAL_THEME_DEFINITIONS.halloween.dark.background);
  const july = colorThemeVariables(
    { colorTheme: "odyssey", accent: "default", autoSeasonalThemes: true },
    "dark",
    false,
    date(2026, 7, 4),
  );
  assert.equal(july["--color-brand"], SEASONAL_THEME_DEFINITIONS.summer.dark.brand);
});

test("applyAppearancePreferences keeps data-color-theme, stage backdrop, and tokens synchronized for seasonal mode", () => {
  const properties = new Map<string, string>();
  const attributes = new Map<string, string>();
  const classes = new Set<string>(["dark", "theme-orvlet-dark"]);
  const root = {
    classList: { contains: (name: string) => classes.has(name) },
    style: {
      setProperty: (name: string, value: string) => void properties.set(name, value),
      removeProperty: (name: string) => void properties.delete(name),
      getPropertyValue: (name: string) => properties.get(name) ?? "",
    },
    setAttribute: (name: string, value: string) => void attributes.set(name, value),
    removeAttribute: (name: string) => void attributes.delete(name),
    getAttribute: (name: string) => attributes.get(name) ?? null,
  };
  const prefs = normalizeAppearancePreferences({ colorTheme: "slate", autoSeasonalThemes: true });
  applyAppearancePreferences(prefs, root);
  const expectedId = seasonalThemeForDate(new Date());
  assert.equal(attributes.get("data-color-theme"), expectedId);
  assert.equal(properties.get("--color-background"), SEASONAL_THEME_DEFINITIONS[expectedId].dark.background);
  assert.ok(properties.get("--theme-stage-backdrop")?.length, "seasonal stage backdrop should be set");
});
