// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/dimTheme.test.ts
// First-class Dim appearance tests (specs/themes.md):
// - ThemeAppearance "dim" resolution, normalization ("dim" -> "orvlet-dim"), settings validation & persistence
// - Every built-in (all 16) and every seasonal (all 9) theme has a distinct Dim palette whose canvas
//   luminance sits strictly between dark and light and passes contrast + AA legibility (AAA for high-contrast)
// - Legacy custom/imported themes without a `dim` block deterministically synthesize a valid, contrast-safe Dim palette
// - Settings UI config, inspector, backdrop resolution, and app-control mappings support Dim cleanly.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILT_IN_COLOR_THEMES,
  BUILT_IN_THEME_DEFINITIONS,
  DEFAULT_CONTRAST_TOKENS,
  SEASONAL_THEME_DEFINITIONS,
  checkThemeContrast,
  contrastRatio,
  parseThemeColor,
  parseUserThemeFile,
  resolveThemeTokens,
  synthesizeDimThemeTokens,
  type UserColorTheme,
} from "@orvlet/shared/color-themes";
import { checkThemeLegibility, legibilityVerdict } from "@orvlet/shared/color-themes-legibility";
import { SEASONAL_THEME_IDS } from "@orvlet/shared/seasonal-themes";
import { appSettingsPatchSchema, appSettingsSchema } from "@orvlet/shared/validationAppSettings";
import {
  APP_CONTROL_THEMES,
  appControlThemeToStoreTheme,
  storeThemeToAppControlTheme,
} from "@orvlet/shared";
import { resolveThemeSlot } from "@orvlet/shared/appearance-preferences";
import {
  PREFER_DIM_FOR_SYSTEM_DARK_STORAGE_KEY,
  isDarkSurfaceTheme,
  normalizeSettingsPreferDimForSystemDark,
  normalizeSettingsThemePreference,
  normalizeThemePreference,
  resolveBinaryTheme,
  resolveTheme,
} from "../src/useTheme.js";
import { planPreferDimForSystemDarkSync } from "../src/lib/themePreferenceSync.js";
import { currentThemeAppearance } from "../src/lib/colorThemes.js";
import { resolveThemeStageBackdropUrl } from "../src/lib/themeBackdrops.js";
import { themeJsonWithToken } from "../src/lib/themeInspector.js";
import { THEME_MODES } from "../src/settings/settingsPageConfig.js";
import { resolveQuickThemeSwatchColors } from "../src/settings/ColorThemeQuickRow.js";
import enUS from "../src/i18n/locales/en-US.js";

function relativeLuminance(colorStr: string): number {
  const c = parseThemeColor(colorStr);
  assert.ok(c, `invalid color: ${colorStr}`);
  const lin = (channel: number) => {
    const v = channel / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

test("dim appearance resolution, normalization, and root detection", () => {
  assert.equal(normalizeThemePreference("dim"), "orvlet-dim");
  assert.equal(normalizeThemePreference("orvlet-dim"), "orvlet-dim");
  assert.equal(normalizeSettingsThemePreference("orvlet-dim"), "orvlet-dim");
  assert.equal(normalizeSettingsThemePreference("dim"), null);
  assert.equal(resolveTheme("dim"), "dim");
  assert.equal(resolveTheme("orvlet-dim"), "dim");
  assert.equal(isDarkSurfaceTheme("dim"), true);
  assert.equal(isDarkSurfaceTheme("dark"), true);
  assert.equal(isDarkSurfaceTheme("light"), false);
  assert.equal(resolveBinaryTheme("orvlet-dim"), "dark");
  assert.equal(resolveBinaryTheme("orvlet-light"), "light");

  const dimRoot = {
    classList: { contains: (name: string) => name === "dark" || name === "theme-orvlet-dim" },
    getAttribute: (name: string) => (name === "data-theme-appearance" ? "dim" : null),
  };
  assert.equal(currentThemeAppearance(dimRoot), "dim");
  assert.equal(
    currentThemeAppearance({ classList: { contains: (name) => name === "dark" || name === "theme-orvlet-dark" } }),
    "dark",
  );
  assert.equal(
    currentThemeAppearance({ classList: { contains: (name) => name === "theme-orvlet-light" } }),
    "light",
  );
});

test("appSettingsSchema, appSettingsPatchSchema, and app-control settings accept orvlet-dim / dim", () => {
  const parsed = appSettingsSchema.parse({ themePreference: "orvlet-dim" });
  assert.equal(parsed.themePreference, "orvlet-dim");
  const patch = appSettingsPatchSchema.parse({ themePreference: "orvlet-dim" });
  assert.equal(patch.themePreference, "orvlet-dim");

  assert.ok(APP_CONTROL_THEMES.includes("dim"));
  assert.equal(appControlThemeToStoreTheme("dim"), "orvlet-dim");
  assert.equal(storeThemeToAppControlTheme("orvlet-dim"), "dim");
  assert.equal(storeThemeToAppControlTheme("dim"), "dim");
});

test("every built-in theme (all 36) has a distinct Dim palette with luminance strictly between dark and light", () => {
  assert.equal(BUILT_IN_COLOR_THEMES.length, 36);
  for (const id of BUILT_IN_COLOR_THEMES) {
    const def = BUILT_IN_THEME_DEFINITIONS[id];
    const darkBg = def.dark.background ?? DEFAULT_CONTRAST_TOKENS.dark.background;
    const dimBg = def.dim.background ?? DEFAULT_CONTRAST_TOKENS.dim.background;
    const lightBg = def.light.background ?? DEFAULT_CONTRAST_TOKENS.light.background;

    const lDark = relativeLuminance(darkBg);
    const lDim = relativeLuminance(dimBg);
    const lLight = relativeLuminance(lightBg);

    assert.ok(
      lDark < lDim && lDim < lLight,
      `${id}: expected dark (${lDark.toFixed(4)}) < dim (${lDim.toFixed(4)}) < light (${lLight.toFixed(4)})`,
    );
    if (id !== "default") {
      assert.notEqual(dimBg.toLowerCase(), darkBg.toLowerCase(), `${id}: dim background must differ from dark`);
      assert.notEqual(dimBg.toLowerCase(), lightBg.toLowerCase(), `${id}: dim background must differ from light`);
    }

    const contrastWarnings = checkThemeContrast(resolveThemeTokens(id, undefined, "dim"), "dim");
    assert.deepEqual(contrastWarnings, [], `${id} dim contrast`);

    const level = id === "high-contrast" ? "aaa" : "aa";
    const legibilityWarnings = checkThemeLegibility(resolveThemeTokens(id, undefined, "dim"), "dim", level);
    assert.deepEqual(legibilityWarnings, [], `${id} dim legibility (${level})`);
    assert.equal(legibilityVerdict(legibilityWarnings), "ok");
  }
});

test("every seasonal theme (all 9) has a distinct Dim palette with luminance strictly between dark and light", () => {
  assert.equal(SEASONAL_THEME_IDS.length, 9);
  for (const id of SEASONAL_THEME_IDS) {
    const def = SEASONAL_THEME_DEFINITIONS[id];
    const lDark = relativeLuminance(def.dark.background!);
    const lDim = relativeLuminance(def.dim.background!);
    const lLight = relativeLuminance(def.light.background!);

    assert.ok(
      lDark < lDim && lDim < lLight,
      `${id}: expected dark (${lDark.toFixed(4)}) < dim (${lDim.toFixed(4)}) < light (${lLight.toFixed(4)})`,
    );
    assert.deepEqual(checkThemeContrast(def.dim, "dim"), [], `${id} dim contrast`);
    assert.deepEqual(checkThemeLegibility(def.dim, "dim", "aa"), [], `${id} dim legibility`);
  }
});

test("legacy custom/imported themes without a dim block synthesize a valid, contrast-safe Dim palette", () => {
  const darkOnly: UserColorTheme = {
    name: "Legacy Night",
    dark: {
      background: "#070b14",
      sidebar: "#05080f",
      header: "#0b1120",
      card: "#11192b",
      popover: "#11192b",
      menu: "#11192b",
      input: "#11192b",
      foreground: "#ffffff",
      "foreground-subtle": "#94a3b8",
      "foreground-subtlest": "#64748b",
      brand: "#60a5fa",
      primary: "#3b82f6",
      "primary-foreground": "#ffffff",
      hover: "rgba(255, 255, 255, 0.06)",
      "terminal-bg": "#05080f",
      "terminal-fg": "#e2e8f0",
    },
  };
  const synthesizedFromDark = resolveThemeTokens("custom", darkOnly, "dim");
  assert.ok(synthesizedFromDark.background, "synthesizes background");
  assert.ok(
    relativeLuminance(synthesizedFromDark.background!) > relativeLuminance(darkOnly.dark!.background!),
    "synthesized dim background is lighter than pitch-dark source",
  );
  assert.deepEqual(checkThemeContrast(synthesizedFromDark, "dim"), [], "synthesized dim from dark passes contrast");
  assert.deepEqual(checkThemeLegibility(synthesizedFromDark, "dim", "aa"), [], "synthesized dim from dark passes AA legibility");

  const lightOnly: UserColorTheme = {
    name: "Legacy Daylight",
    light: {
      background: "#f8f4ee",
      foreground: "#2b241c",
      brand: "#9a4a12",
      primary: "#9a4a12",
      "primary-foreground": "#ffffff",
    },
  };
  const synthesizedFromLight = resolveThemeTokens("custom", lightOnly, "dim");
  assert.ok(synthesizedFromLight.background, "synthesizes background from light-only theme");
  assert.ok(
    relativeLuminance(synthesizedFromLight.background!) < relativeLuminance(lightOnly.light!.background!),
    "synthesized dim background is deeper than light source",
  );
  assert.deepEqual(checkThemeContrast(synthesizedFromLight, "dim"), [], "synthesized dim from light passes contrast");
  assert.deepEqual(checkThemeLegibility(synthesizedFromLight, "dim", "aa"), [], "synthesized dim from light passes AA legibility");

  // Explicit dim block is preserved verbatim and validated by parseUserThemeFile.
  const explicitJson = JSON.stringify({
    name: "Explicit Dim",
    dim: { background: "#262c36", foreground: "#e6ebf2" },
  });
  const parsed = parseUserThemeFile(explicitJson);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(synthesizeDimThemeTokens(parsed.theme), { background: "#262c36", foreground: "#e6ebf2" });
  }
});

test("Settings theme modes, i18n labels, inspector, and backdrop resolution support Dim", () => {
  assert.deepEqual(
    THEME_MODES.map((entry) => entry.mode),
    ["system", "orvlet-light", "orvlet-dim", "orvlet-dark"],
  );
  const catalog = enUS as Record<string, string>;
  assert.equal(catalog["settings.themeMode.orvlet-dim"], "Dim");
  assert.equal(catalog["sidebar.settings.theme.orvlet-dim"], "Dim theme");
  assert.equal(catalog["quickPick.command.switchThemeToDim"], "Switch appearance to dim");

  const edited = JSON.parse(themeJsonWithToken('{"name":"Test"}', "dim", "background", "#282e38"));
  assert.equal(edited.dim.background, "#282e38");

  assert.equal(resolveThemeStageBackdropUrl("clean", "dim"), resolveThemeStageBackdropUrl("clean", "dark"));
});

test("Use Dim for System Dark: System + OS Dark resolves to dim when enabled, dark when off, and light when OS is light", () => {
  // Explicit option overrides: System + OS Dark
  assert.equal(
    resolveTheme("system", { systemPrefersDark: true, preferDimForSystemDark: false }),
    "dark",
  );
  assert.equal(
    resolveTheme("system", { systemPrefersDark: true, preferDimForSystemDark: true }),
    "dim",
  );
  // System + OS Light always resolves to light regardless of the flag
  assert.equal(
    resolveTheme("system", { systemPrefersDark: false, preferDimForSystemDark: false }),
    "light",
  );
  assert.equal(
    resolveTheme("system", { systemPrefersDark: false, preferDimForSystemDark: true }),
    "light",
  );
  // Explicit appearance choices ignore preferDimForSystemDark
  assert.equal(
    resolveTheme("orvlet-dark", { systemPrefersDark: true, preferDimForSystemDark: true }),
    "dark",
  );
  assert.equal(
    resolveTheme("orvlet-dim", { systemPrefersDark: false, preferDimForSystemDark: false }),
    "dim",
  );
  assert.equal(
    resolveTheme("orvlet-light", { systemPrefersDark: true, preferDimForSystemDark: true }),
    "light",
  );

  // Binary polarity for native chrome stays "dark" for System Dark -> Dim
  assert.equal(
    resolveBinaryTheme("system", { systemPrefersDark: true, preferDimForSystemDark: true }),
    "dark",
  );
  assert.equal(
    resolveBinaryTheme("system", { systemPrefersDark: false, preferDimForSystemDark: true }),
    "light",
  );

  // Theme slot resolution honors preferDimForSystemDark
  assert.deepEqual(
    resolveThemeSlot("system", "system", {
      prefersDark: true,
      prefersMoreContrast: false,
      preferDimForSystemDark: true,
    }),
    { appearance: "dim", level: "default" },
  );
  assert.deepEqual(
    resolveThemeSlot("system", "system", {
      prefersDark: true,
      prefersMoreContrast: false,
      preferDimForSystemDark: false,
    }),
    { appearance: "dark", level: "default" },
  );
  assert.deepEqual(
    resolveThemeSlot("system", "system", {
      prefersDark: false,
      prefersMoreContrast: false,
      preferDimForSystemDark: true,
    }),
    { appearance: "light", level: "default" },
  );

  // Reading from global localStorage when options.preferDimForSystemDark is omitted
  const prevStorage = globalThis.localStorage;
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    },
  });
  try {
    assert.equal(resolveTheme("system", { systemPrefersDark: true }), "dark");
    store.set(PREFER_DIM_FOR_SYSTEM_DARK_STORAGE_KEY, "true");
    assert.equal(resolveTheme("system", { systemPrefersDark: true }), "dim");
    assert.equal(resolveTheme("system", { systemPrefersDark: false }), "light");
    store.set(PREFER_DIM_FOR_SYSTEM_DARK_STORAGE_KEY, "false");
    assert.equal(resolveTheme("system", { systemPrefersDark: true }), "dark");
  } finally {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: prevStorage });
  }
});

test("preferDimForSystemDark validates in appSettings schemas, reconciles cleanly, and has en-US copy", () => {
  assert.equal(appSettingsSchema.parse({}).preferDimForSystemDark, undefined);
  assert.equal(appSettingsSchema.parse({ preferDimForSystemDark: true }).preferDimForSystemDark, true);
  assert.equal(appSettingsSchema.parse({ preferDimForSystemDark: false }).preferDimForSystemDark, false);
  // Invalid stored value is dropped instead of breaking other settings.
  assert.equal(appSettingsSchema.parse({ preferDimForSystemDark: "yes" }).preferDimForSystemDark, undefined);

  assert.equal(appSettingsPatchSchema.parse({ preferDimForSystemDark: true }).preferDimForSystemDark, true);
  assert.equal(appSettingsPatchSchema.safeParse({ preferDimForSystemDark: "yes" }).success, false);

  assert.equal(normalizeSettingsPreferDimForSystemDark(true), true);
  assert.equal(normalizeSettingsPreferDimForSystemDark(false), false);
  assert.equal(normalizeSettingsPreferDimForSystemDark("true"), null);

  // Sync planning: settings win, local-only migrates once, untouched default stays unsaved.
  assert.deepEqual(
    planPreferDimForSystemDarkSync({ settingsValue: true, storeValue: false, hasLocalChoice: false }),
    { apply: true },
  );
  assert.deepEqual(
    planPreferDimForSystemDarkSync({ settingsValue: false, storeValue: true, hasLocalChoice: true }),
    { apply: false },
  );
  assert.deepEqual(
    planPreferDimForSystemDarkSync({ settingsValue: true, storeValue: true, hasLocalChoice: true }),
    {},
  );
  assert.deepEqual(
    planPreferDimForSystemDarkSync({ settingsValue: undefined, storeValue: true, hasLocalChoice: true }),
    { persist: true },
  );
  assert.deepEqual(
    planPreferDimForSystemDarkSync({ settingsValue: undefined, storeValue: false, hasLocalChoice: false }),
    {},
  );

  const catalog = enUS as Record<string, string>;
  assert.equal(catalog["settings.preferDimForSystemDark"], "Use Dim for system dark mode");
  assert.ok(catalog["settings.preferDimForSystemDarkDescription"]?.includes("Dim"));
});

test("Clean Dim preserves the four-step surface elevation ramp, primary/brand WCAG contrast, and accurate Dim quick swatches", async () => {
  const { readFile } = await import("node:fs/promises");
  const cleanDim = resolveThemeTokens("clean", undefined, "dim");
  const lSidebar = relativeLuminance(cleanDim.sidebar!);
  const lCanvas = relativeLuminance(cleanDim.background!);
  const lCard = relativeLuminance(cleanDim.card!);
  const lPopover = relativeLuminance(cleanDim.popover!);
  const lMenu = relativeLuminance(cleanDim.menu!);
  assert.ok(
    lSidebar < lCanvas && lCanvas < lCard && lCard < lPopover && lPopover === lMenu,
    `expected sidebar < canvas < card < popover=menu, got ${JSON.stringify({ lSidebar, lCanvas, lCard, lPopover, lMenu })}`,
  );
  assert.equal(cleanDim.sidebar?.toUpperCase(), "#1A1E25");
  assert.equal(cleanDim.background?.toUpperCase(), "#262A32");
  assert.equal(cleanDim.card?.toUpperCase(), "#303540");
  assert.equal(cleanDim.popover?.toUpperCase(), "#363C49");
  assert.equal(cleanDim.menu?.toUpperCase(), "#363C49");
  assert.equal(cleanDim.primary?.toUpperCase(), "#6E9CFF");
  assert.equal(cleanDim["primary-foreground"]?.toUpperCase(), "#0A0D14");

  const base = parseThemeColor(cleanDim.background!)!;
  const primaryColor = parseThemeColor(cleanDim.primary!)!;
  const primaryFgColor = parseThemeColor(cleanDim["primary-foreground"]!)!;
  for (const surface of ["background", "card", "popover"] as const) {
    const surfaceColor = parseThemeColor(cleanDim[surface]!)!;
    const primaryVsSurface = contrastRatio(primaryColor, surfaceColor, base);
    assert.ok(
      primaryVsSurface >= 3.0,
      `expected Clean Dim primary fill contrast >= 3.0:1 vs ${surface}, got ${primaryVsSurface.toFixed(3)}:1`,
    );
  }
  const primaryFgOnPrimary = contrastRatio(primaryFgColor, primaryColor, base);
  assert.ok(
    primaryFgOnPrimary >= 4.7,
    `expected Clean Dim primary-foreground contrast >= 4.7:1 vs primary, got ${primaryFgOnPrimary.toFixed(3)}:1`,
  );

  const brandColor = parseThemeColor(cleanDim.brand!)!;
  for (const surface of ["sidebar", "background", "card", "popover", "menu"] as const) {
    const surfaceColor = parseThemeColor(cleanDim[surface]!)!;
    const brandRatio = contrastRatio(brandColor, surfaceColor, base);
    assert.ok(
      brandRatio >= 4.5,
      `expected Clean Dim brand (${cleanDim.brand}) >= 4.5:1 AA on ${surface} (${cleanDim[surface]}), got ${brandRatio.toFixed(2)}:1`,
    );
  }

  // styles.css .theme-orvlet-dim stays synchronized with Clean Dim primary/brand tokens.
  const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  const dimStart = css.indexOf(".theme-orvlet-dim {");
  const dimBlock = css.slice(dimStart, css.indexOf("\n}", dimStart));
  assert.match(dimBlock, /--color-primary:\s*#6e9cff;/iu);
  assert.match(dimBlock, /--color-primary-foreground:\s*#0a0d14;/iu);
  assert.match(dimBlock, /--color-brand:\s*#aacbff;/iu);

  const cleanSwatch = resolveQuickThemeSwatchColors("clean", undefined, "dim");
  assert.equal(cleanSwatch.sidebar.toUpperCase(), "#1A1E25");
  assert.equal(cleanSwatch.background.toUpperCase(), "#262A32");
  assert.equal(cleanSwatch.card.toUpperCase(), "#303540");
  assert.equal(cleanSwatch.accent.toUpperCase(), "#AACBFF");
  assert.ok(cleanSwatch.border.length > 0);

  const highContrastSwatch = resolveQuickThemeSwatchColors("high-contrast", undefined, "dim");
  assert.equal(highContrastSwatch.sidebar.toUpperCase(), "#1C1C1C");
  assert.equal(highContrastSwatch.background.toUpperCase(), "#242424");

  const paperSwatch = resolveQuickThemeSwatchColors("paper", undefined, "dim");
  assert.equal(paperSwatch.background.toUpperCase(), "#312B23");
});
