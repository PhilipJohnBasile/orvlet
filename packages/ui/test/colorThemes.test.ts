// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/colorThemes.test.ts
// Color themes (specs/themes.md): token list against DESIGN.md, value validation, theme files,
// contrast math and warnings, built-ins passing, appearance normalization and root application.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  BUILT_IN_COLOR_THEMES,
  BUILT_IN_THEME_DEFINITIONS,
  SYNTAX_THEME_TOKEN_NAMES,
  THEME_TOKEN_NAMES,
  checkThemeContrast,
  contrastRatio,
  isThemeColorValue,
  parseThemeColor,
  parseUserThemeFile,
  resolveThemeTokens,
  themeCssVariables,
} from "@orvlet/shared/color-themes";
import {
  DEFAULT_APPEARANCE_PREFERENCES,
  appearancePreferencesPatchSchema,
  normalizeAppearancePreferences,
} from "@orvlet/shared/appearance-preferences";
import { applyColorTheme, colorThemeVariables } from "../src/lib/colorThemes.js";

const design = readFileSync(new URL("../../../DESIGN.md", import.meta.url), "utf8");

test("every theme token is a DESIGN.md color token", () => {
  for (const name of THEME_TOKEN_NAMES) {
    assert.ok(design.includes(`--color-${name}`), `--color-${name} is not in DESIGN.md`);
  }
});

test("only plain CSS colors are accepted", () => {
  for (const value of ["#fff", "#ffffff", "#ffffff80", "rgb(1, 2, 3)", "rgba(1,2,3,0.5)", "hsl(210 50% 40%)", "hsla(210, 50%, 40%, 0.4)"]) {
    assert.ok(isThemeColorValue(value), value);
  }
  for (const value of ["red", "var(--x)", "url(https://x)", "#ff;background:url(x)", "rgb(1,2,3);}", "expression(alert(1))", "", "#12345"]) {
    assert.equal(isThemeColorValue(value), false, value);
  }
  assert.deepEqual(parseThemeColor("#08f"), { r: 0, g: 136, b: 255, a: 1 });
  const hsl = parseThemeColor("hsl(0, 100%, 50%)");
  assert.deepEqual(hsl && [Math.round(hsl.r), Math.round(hsl.g), Math.round(hsl.b)], [255, 0, 0]);
});

test("theme files are validated with the first problem named", () => {
  const good = parseUserThemeFile(JSON.stringify({ name: "Night", dark: { background: "#011627", foreground: "#d6deeb" } }));
  assert.ok(good.ok);
  assert.deepEqual(parseUserThemeFile("{"), { ok: false, error: "The theme file is not valid JSON." });
  const unknownToken = parseUserThemeFile(JSON.stringify({ name: "X", light: { "not-a-token": "#fff" } }));
  assert.equal(unknownToken.ok, false);
  assert.match(unknownToken.ok ? "" : unknownToken.error, /light\.not-a-token: not a DESIGN\.md color token/u);
  const injection = parseUserThemeFile(JSON.stringify({ name: "X", dark: { background: "#000;}body{display:none" } }));
  assert.equal(injection.ok, false);
  assert.match(injection.ok ? "" : injection.error, /dark\.background: not a CSS color/u);
  assert.equal(parseUserThemeFile(JSON.stringify({ name: "X" })).ok, false);
  assert.equal(parseUserThemeFile(JSON.stringify({ name: "X", light: {}, extra: 1 })).ok, false);
});

test("contrast math matches known pairs", () => {
  const white = parseThemeColor("#ffffff")!;
  const black = parseThemeColor("#000000")!;
  assert.equal(Math.round(contrastRatio(black, white, white) * 10) / 10, 21);
  assert.equal(Math.round(contrastRatio(parseThemeColor("#777777")!, white, white) * 100) / 100, 4.48);
  // 50% black over white composites to a mid gray.
  const halfBlack = parseThemeColor("rgba(0, 0, 0, 0.5)")!;
  assert.ok(contrastRatio(halfBlack, white, white) < 5);
});

test("the default palette and every built-in theme pass the contrast check", () => {
  assert.deepEqual(checkThemeContrast({}, "light"), []);
  assert.deepEqual(checkThemeContrast({}, "dim"), []);
  assert.deepEqual(checkThemeContrast({}, "dark"), []);
  for (const id of BUILT_IN_COLOR_THEMES) {
    for (const appearance of ["light", "dim", "dark"] as const) {
      assert.deepEqual(
        checkThemeContrast(resolveThemeTokens(id, undefined, appearance), appearance).map((warning) => warning.message),
        [],
        `${id} ${appearance}`,
      );
    }
  }
});

test("semantic states are distinct from the brand signal in every built-in theme", () => {
  for (const id of BUILT_IN_COLOR_THEMES) {
    if (id === "default") continue;
    for (const appearance of ["light", "dim", "dark"] as const) {
      const tokens = BUILT_IN_THEME_DEFINITIONS[id][appearance];
      for (const semantic of ["warning", "destructive", "success"] as const) {
        // Odyssey keeps success as ink, matching orvlet.app's black/white/silver/red scheme.
        if (id === "odyssey" && semantic === "success") continue;
        for (const signal of ["brand", "primary", "ring"] as const) {
          assert.notEqual(
            tokens[semantic],
            tokens[signal],
            `${id} ${appearance}: ${semantic} must not reuse ${signal}`,
          );
        }
      }
    }
  }
});

test("every non-default built-in sets the full token map (including all 13 calibrated syntax tokens) in all appearances", () => {
  for (const id of BUILT_IN_COLOR_THEMES) {
    if (id === "default") continue;
    for (const appearance of ["light", "dim", "dark"] as const) {
      const tokens = BUILT_IN_THEME_DEFINITIONS[id][appearance];
      for (const name of THEME_TOKEN_NAMES) {
        assert.ok(tokens[name], `${id} ${appearance} is missing ${name}`);
        assert.ok(isThemeColorValue(tokens[name]!), `${id} ${appearance} ${name}: ${tokens[name]}`);
      }
      assert.equal(
        SYNTAX_THEME_TOKEN_NAMES.every((name) => Boolean(tokens[name])),
        true,
        `${id} ${appearance} must set all 13 syntax tokens`,
      );
    }
  }
});

test("the new curated themes round-trip through appearance normalization", () => {
  for (const id of ["midnight", "dusk", "ocean"] as const) {
    assert.equal(normalizeAppearancePreferences({ colorTheme: id }).colorTheme, id);
  }
});

test("Clean is the default selection; Odyssey stays a named theme with its HAL red signal", () => {
  assert.equal(BUILT_IN_COLOR_THEMES[0], "clean");
  assert.equal(BUILT_IN_COLOR_THEMES[1], "odyssey");
  assert.equal(DEFAULT_APPEARANCE_PREFERENCES.colorTheme, "clean");
  assert.equal(normalizeAppearancePreferences(undefined).colorTheme, "clean");
  assert.equal(
    normalizeAppearancePreferences({ colorTheme: "default" }).colorTheme,
    "default",
    "an explicit Default choice is preserved",
  );
  assert.equal(
    normalizeAppearancePreferences({ colorTheme: "odyssey" }).colorTheme,
    "odyssey",
    "a saved Odyssey choice is never migrated",
  );

  const clean = BUILT_IN_THEME_DEFINITIONS.clean;
  assert.equal(clean.name, "Clean");
  assert.equal(clean.light.background, "#F6F6F7");
  assert.equal(clean.light.card, "#FFFFFF");
  assert.equal(clean.light.sidebar, "#ECECEF");
  assert.equal(clean.light.border, "rgba(24, 24, 27, 0.10)");
  assert.equal(clean.light["input-border"], "rgba(24, 24, 27, 0.50)");
  assert.equal(clean.light["input-border-hover"], "rgba(24, 24, 27, 0.62)");
  assert.equal(clean.light.foreground, "#18181B");
  assert.equal(clean.light.primary, "#3A5FC0");
  assert.equal(clean.dark.background, "#15171F");
  assert.equal(clean.dark.card, "#1D202A");
  assert.equal(clean.dark.sidebar, "#090A0D");
  assert.equal(clean.dark.border, "rgba(255, 255, 255, 0.10)");
  assert.equal(clean.dark["input-border"], "rgba(244, 244, 245, 0.40)");
  assert.equal(clean.dark.foreground, "#F4F4F5");
  assert.equal(clean.dark.primary, "#6E9CFF");
  assert.equal(clean.dark["primary-foreground"], "#0A0D14");
  for (const appearance of ["light", "dim", "dark"] as const) {
    const tokens = clean[appearance]!;
    const ring = parseThemeColor(tokens.ring!)!;
    assert.ok(ring.a < 1 && ring.b > ring.r, `${appearance}: the focus ring is the accent at reduced alpha, never HAL red`);
    assert.notEqual(tokens.brand, "#C80F24");
    assert.notEqual(tokens.brand, "#FF5265");
    const base =
      appearance === "light"
        ? { r: 255, g: 255, b: 255, a: 1 }
        : appearance === "dim"
          ? { r: 38, g: 42, b: 50, a: 1 }
          : { r: 0, g: 0, b: 0, a: 1 };
    for (const surface of ["background", "panel", "sidebar", "card"] as const) {
      const ratio = contrastRatio(ring, parseThemeColor(tokens[surface]!)!, base);
      assert.ok(ratio >= 4.5, `${appearance}: --color-ring on ${surface} must be >= 4.5:1 (got ${ratio.toFixed(2)}:1)`);
    }
  }

  const odyssey = BUILT_IN_THEME_DEFINITIONS.odyssey;
  assert.equal(odyssey.name, "Odyssey");
  // Warm stone / charcoal app surfaces; the exact station-white and void-black anchors
  // remain the terminal and brand extremes.
  assert.equal(odyssey.light.background, "#E9E4DB");
  assert.equal(odyssey.light.foreground, "#141619");
  assert.equal(odyssey.light.sidebar, "#DFD9CE");
  assert.equal(odyssey.light.card, "#FAF7F0");
  assert.equal(odyssey.light.border, "#CFC8BC");
  assert.equal(odyssey.light["terminal-bg"], "#F2F1ED");
  assert.equal(odyssey.light["terminal-fg"], "#050608");
  // HAL Red carries brand, focus and selection; primary actions use the ink anchor.
  assert.equal(odyssey.light.brand, "#C80F24");
  assert.equal(odyssey.light.primary, "#050608");
  assert.equal(odyssey.light["primary-foreground"], "#F2F1ED");
  assert.equal(odyssey.light["interaction-confirmation-foreground"], "#C80F24");
  assert.equal(odyssey.dark.background, "#15171B");
  assert.equal(odyssey.dark.foreground, "#F2F1ED");
  assert.equal(odyssey.dark.sidebar, "#101216");
  assert.equal(odyssey.dark.card, "#20242A");
  assert.equal(odyssey.dark.border, "#343A43");
  assert.equal(odyssey.dark["terminal-bg"], "#0A0C10");
  assert.equal(odyssey.dark["terminal-fg"], "#F2F1ED");
  assert.equal(odyssey.dark.brand, "#FF5265");
  assert.equal(odyssey.dark.primary, "#F2F1ED");
  assert.equal(odyssey.dark["primary-foreground"], "#15171B");
  assert.equal(odyssey.dark["terminal-cursor"], "#C80F24");
});

test("a poor theme warns with the pair and the ratio", () => {
  const warnings = checkThemeContrast({ background: "#777777", foreground: "#888888" }, "dark");
  assert.ok(warnings.some((warning) => warning.label === "Text on background"));
  assert.match(warnings[0]?.message ?? "", /^Text on background \(dark\): 1\.\d:1, needs 4\.5:1$/u);
});

test("appearance normalization keeps other fields when the stored theme is invalid", () => {
  const normalized = normalizeAppearancePreferences({
    accent: "blue",
    colorTheme: "custom",
    customTheme: { name: "Bad", dark: { background: "url(x)" } },
  });
  assert.equal(normalized.accent, "blue");
  assert.equal(normalized.colorTheme, "clean");
  assert.equal(normalized.customTheme, undefined);
  const custom = normalizeAppearancePreferences({
    colorTheme: "custom",
    customTheme: { name: "Good", light: { background: "#ffffff" } },
  });
  assert.equal(custom.colorTheme, "custom");
  assert.equal(custom.customTheme?.name, "Good");
  assert.equal(normalizeAppearancePreferences({ colorTheme: "slate" }).colorTheme, "slate");
  assert.equal(normalizeAppearancePreferences({ colorTheme: "neon" }).colorTheme, "clean");
  const patch = appearancePreferencesPatchSchema.safeParse({
    version: 1,
    interfaceFont: "system",
    codeFont: "system",
    accent: "default",
    contrast: "system",
    reduceMotion: "system",
    colorTheme: "custom",
    customTheme: { name: "Bad", dark: { background: "red" } },
  });
  assert.equal(patch.success, false);
});

test("accent and increased contrast keep their tokens, while high-contrast keeps its AAA tokens", () => {
  const tokens = BUILT_IN_THEME_DEFINITIONS.slate.light;
  const plain = themeCssVariables(tokens, { accentActive: false, increasedContrast: false });
  assert.equal(plain["--color-primary"], "#2e5f8f");
  assert.equal(plain["--color-foreground"], "#1d2733");
  assert.equal(plain["--color-input-border-focused"], "#2e5f8f");
  const owned = themeCssVariables(tokens, { accentActive: true, increasedContrast: true });
  assert.equal(owned["--color-primary"], undefined);
  assert.equal(owned["--color-brand"], undefined);
  assert.equal(owned["--color-input-border-focused"], undefined);
  assert.equal(owned["--color-foreground"], undefined);
  assert.equal(owned["--color-card-border"], undefined);
  assert.equal(owned["--color-input-border"], undefined);
  assert.equal(owned["--color-input-border-hover"], undefined);
  assert.equal(owned["--color-ring"], undefined);
  assert.equal(owned["--color-warning"], undefined);
  assert.equal(owned["--color-background"], "#f2f5f9");

  // Increased contrast never strips high-contrast's own AAA tokens.
  const hcVars = colorThemeVariables(
    { colorTheme: "high-contrast", accent: "default", contrast: "more" },
    "light",
    true,
  );
  assert.equal(hcVars["--color-foreground"], "#000000");
  assert.equal(hcVars["--color-input-border"], BUILT_IN_THEME_DEFINITIONS["high-contrast"].light["input-border"]);
});

test("applying sets the variables and clears the previous theme", () => {
  const properties = new Map<string, string>();
  const attributes = new Map<string, string>();
  const root = {
    style: {
      setProperty: (name: string, value: string) => properties.set(name, value),
      removeProperty: (name: string) => properties.delete(name),
    },
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name),
    getAttribute: (name: string) => attributes.get(name) ?? null,
  };
  applyColorTheme({ "--color-background": "#111111", "--color-card": "#222222" }, root);
  assert.equal(properties.get("--color-background"), "#111111");
  applyColorTheme({ "--color-background": "#333333" }, root);
  assert.equal(properties.get("--color-background"), "#333333");
  assert.equal(properties.has("--color-card"), false);
  applyColorTheme({}, root);
  assert.equal(properties.size, 0);
});

test("the owner-approved Nova-grade set is the exact ordered registry (2026-10-27, additive)", () => {
  // specs/themes.md "Curated built-in quality bar": approval removes, renames and reorders nothing;
  // Clean was added at the head on 2026-11-09 as the new default selection.
  assert.deepEqual([...BUILT_IN_COLOR_THEMES], [
    "clean", "odyssey", "default", "slate", "paper", "forest", "midnight", "dusk", "ocean", "high-contrast",
    // Appended after the approved set (color-themes-palettes-d.ts, f.ts, g.ts–j.ts), existing order unchanged.
    "blueberry", "cappuccino", "moonlight", "skyline", "catalog", "water-bearer",
    "graphite", "sage", "amber", "terracotta",
    "tokyo-ink", "nordic-frost", "retro-groove", "velvet-rose",
    "pastel-mocha", "moss-paper", "mirage-gold", "vampire-plum",
    "solstice-teal", "obsidian-citrus", "neon-twilight", "studio-graphite",
    "mint-obsidian", "charcoal-apricot", "inky-paper", "wave-indigo",
  ]);
  assert.deepEqual(
    BUILT_IN_COLOR_THEMES.map((id) => BUILT_IN_THEME_DEFINITIONS[id].name),
    [
      "Clean", "Odyssey", "Default", "Slate", "Paper", "Forest", "Midnight", "Dusk", "Ocean", "High contrast",
      "Blueberry", "Cappuccino", "Moonlight", "Skyline", "Catalog", "Water Bearer",
      "Graphite", "Sage", "Amber", "Terracotta",
      "Tokyo Ink", "Nordic Frost", "Retro Groove", "Velvet Rose",
      "Pastel Mocha", "Moss Paper", "Mirage Gold", "Vampire Plum",
      "Solstice Teal", "Obsidian Citrus", "Neon Twilight", "Studio Graphite",
      "Mint Obsidian", "Charcoal Apricot", "Inky Paper", "Wave Indigo",
    ],
  );
  for (const id of BUILT_IN_COLOR_THEMES) {
    assert.equal(BUILT_IN_THEME_DEFINITIONS[id].id, id);
    assert.equal(normalizeAppearancePreferences({ colorTheme: id }).colorTheme, id, id);
  }
  assert.equal(DEFAULT_APPEARANCE_PREFERENCES.colorTheme, "clean", "the default selection is Clean since 2026-11-09");
  assert.deepEqual(BUILT_IN_THEME_DEFINITIONS.default.light, {}, "Default still sets nothing (styles.css palette)");
  assert.deepEqual(BUILT_IN_THEME_DEFINITIONS.default.dim, {});
  assert.deepEqual(BUILT_IN_THEME_DEFINITIONS.default.dark, {});
});

// Anchor tokens sampled from the applied root styles in the approved matrix
// (docs/parity-workstreams/receipts/1598-theme-matrix-20261020/receipt.json, "tokens").
// `default` is absent: it sets no tokens, so its anchors come from styles.css, not this map.
const MATRIX_ANCHORS: Record<string, Record<string, string>> = {
  // Clean (2026-11-09, post-matrix): anchored to its shipped tokens.
  "clean-light": { background: "#F6F6F7", foreground: "#18181B", "foreground-subtle": "#52525C", sidebar: "#ECECEF", card: "#FFFFFF", border: "rgba(24, 24, 27, 0.10)", primary: "#3A5FC0", brand: "#2A4DA6", "terminal-bg": "#F6F6F7", "terminal-fg": "#18181B", "diff-added": "#0E602D", "diff-removed": "#9F1515" },
  "clean-dark": { background: "#15171F", foreground: "#F4F4F5", "foreground-subtle": "#B4B4BF", sidebar: "#090A0D", card: "#1D202A", border: "rgba(255, 255, 255, 0.10)", primary: "#6E9CFF", brand: "#94BCFF", "terminal-bg": "#111218", "terminal-fg": "#F4F4F5", "diff-added": "#4FD685", "diff-removed": "#FF9CA6" },
  "odyssey-light": { background: "#E9E4DB", foreground: "#141619", "foreground-subtle": "#404954", sidebar: "#DFD9CE", card: "#FAF7F0", border: "#CFC8BC", primary: "#050608", brand: "#C80F24", "terminal-bg": "#F2F1ED", "terminal-fg": "#050608", "diff-added": "#050608", "diff-removed": "#93091A" },
  "odyssey-dark": { background: "#15171B", foreground: "#F2F1ED", "foreground-subtle": "#A7B0BA", sidebar: "#101216", card: "#20242A", border: "#343A43", primary: "#F2F1ED", brand: "#FF5265", "terminal-bg": "#0A0C10", "terminal-fg": "#F2F1ED", "diff-added": "#F2F1ED", "diff-removed": "#FF6B78" },
  "slate-light": { background: "#f2f5f9", foreground: "#1d2733", "foreground-subtle": "#46586b", sidebar: "#e5ecf4", card: "#ffffff", border: "rgba(29, 39, 51, 0.13)", primary: "#2e5f8f", brand: "#2e5f8f", "terminal-bg": "#f6f9fc", "terminal-fg": "#1d2733", "diff-added": "#166e37", "diff-removed": "#b82424" },
  "slate-dark": { background: "#131b24", foreground: "#dae3ed", "foreground-subtle": "#a4b6c9", sidebar: "#0d131a", card: "#1e2936", border: "rgba(218, 227, 237, 0.13)", primary: "#86b9ec", brand: "#86b9ec", "terminal-bg": "#0d131a", "terminal-fg": "#dae3ed", "diff-added": "#54c982", "diff-removed": "#f57d75" },
  "paper-light": { background: "#f6f1e7", foreground: "#332b20", "foreground-subtle": "#5f5240", sidebar: "#e9dfcd", card: "#fffdf8", border: "rgba(51, 43, 32, 0.13)", primary: "#6e471a", brand: "#864a10", "terminal-bg": "#faf5eb", "terminal-fg": "#332b20", "diff-added": "#256e2c", "diff-removed": "#b33322" },
  "paper-dark": { background: "#1d1913", foreground: "#ebe1cf", "foreground-subtle": "#c4b398", sidebar: "#15120d", card: "#2a241c", border: "rgba(235, 225, 207, 0.13)", primary: "#e8b065", brand: "#e8b065", "terminal-bg": "#15120d", "terminal-fg": "#ebe1cf", "diff-added": "#84cf84", "diff-removed": "#f3917c" },
  "forest-light": { background: "#f0f5f0", foreground: "#1a291f", "foreground-subtle": "#445c4c", sidebar: "#e0ebe2", card: "#ffffff", border: "rgba(26, 41, 31, 0.13)", primary: "#1b6638", brand: "#1b6638", "terminal-bg": "#f5faf5", "terminal-fg": "#1a291f", "diff-added": "#176d35", "diff-removed": "#b82d23" },
  "forest-dark": { background: "#111913", foreground: "#d7e8d9", "foreground-subtle": "#a2bea7", sidebar: "#0b110d", card: "#1c2920", border: "rgba(215, 232, 217, 0.13)", primary: "#76d196", brand: "#76d196", "terminal-bg": "#0b110d", "terminal-fg": "#d7e8d9", "diff-added": "#60cf84", "diff-removed": "#f58574" },
  "midnight-light": { background: "#f0f1fa", foreground: "#1f213b", "foreground-subtle": "#4c4f73", sidebar: "#e2e4f3", card: "#ffffff", border: "rgba(31, 33, 59, 0.13)", primary: "#463cd1", brand: "#463cd1", "terminal-bg": "#f5f6fc", "terminal-fg": "#1f213b", "diff-added": "#176f3e", "diff-removed": "#bf2440" },
  "midnight-dark": { background: "#111424", foreground: "#e0e2f6", "foreground-subtle": "#a8acd0", sidebar: "#0a0c16", card: "#1d223b", border: "rgba(224, 226, 246, 0.13)", primary: "#aca0ff", brand: "#aca0ff", "terminal-bg": "#0a0c16", "terminal-fg": "#e0e2f6", "diff-added": "#54cf90", "diff-removed": "#ff829a" },
  "dusk-light": { background: "#f8f1f4", foreground: "#311f28", "foreground-subtle": "#674c59", sidebar: "#ede0e5", card: "#ffffff", border: "rgba(49, 31, 40, 0.13)", primary: "#a43059", brand: "#a43059", "terminal-bg": "#fbf5f7", "terminal-fg": "#311f28", "diff-added": "#216e44", "diff-removed": "#b82432" },
  "dusk-dark": { background: "#1b131b", foreground: "#f2e0e9", "foreground-subtle": "#c8a9b8", sidebar: "#130d13", card: "#2a1f2a", border: "rgba(242, 224, 233, 0.13)", primary: "#f292b6", brand: "#f292b6", "terminal-bg": "#130d13", "terminal-fg": "#f2e0e9", "diff-added": "#64cf96", "diff-removed": "#ff889c" },
  "ocean-light": { background: "#ecf5f5", foreground: "#142f38", "foreground-subtle": "#31515a", sidebar: "#d8e9e9", card: "#ffffff", border: "rgba(20, 47, 56, 0.13)", primary: "#086675", brand: "#086675", "terminal-bg": "#f3fafa", "terminal-fg": "#142f38", "diff-added": "#176f3e", "diff-removed": "#b82e24" },
  "ocean-dark": { background: "#0d1a20", foreground: "#d7ecf0", "foreground-subtle": "#a2c5cc", sidebar: "#071115", card: "#172c36", border: "rgba(215, 236, 240, 0.13)", primary: "#4cd0de", brand: "#4cd0de", "terminal-bg": "#071115", "terminal-fg": "#d7ecf0", "diff-added": "#54cf90", "diff-removed": "#ff8f7a" },
  "high-contrast-light": { background: "#f5f5f5", foreground: "#000000", "foreground-subtle": "#262626", sidebar: "#e5e5e5", card: "#ffffff", border: "rgba(0, 0, 0, 0.55)", primary: "#000000", brand: "#0030c0", "terminal-bg": "#ffffff", "terminal-fg": "#000000", "diff-added": "#085f1a", "diff-removed": "#a80000" },
  "high-contrast-dark": { background: "#0b0b0b", foreground: "#ffffff", "foreground-subtle": "#e0e0e0", sidebar: "#000000", card: "#161616", border: "rgba(255, 255, 255, 0.6)", primary: "#ffffff", brand: "#8ab4ff", "terminal-bg": "#000000", "terminal-fg": "#ffffff", "diff-added": "#4ce07a", "diff-removed": "#ff6b6b" },
  // Palette-adapted additions (color-themes-palettes-d.ts), anchored to their shipped tokens.
  "blueberry-light": { background: "#ECF2FC", foreground: "#1B2847", "foreground-subtle": "#41527A", sidebar: "#D8E4F8", card: "#FFFFFF", border: "rgba(27, 40, 71, 0.13)", primary: "#34519A", brand: "#34519A", "terminal-bg": "#F4F7FD", "terminal-fg": "#1B2847", "diff-added": "#166e37", "diff-removed": "#b82424" },
  "blueberry-dark": { background: "#151A2C", foreground: "#DAE6F8", "foreground-subtle": "#A4B7DB", sidebar: "#0F1321", card: "#212A44", border: "rgba(218, 230, 248, 0.13)", primary: "#A1C0F7", brand: "#A1C0F7", "terminal-bg": "#0F1321", "terminal-fg": "#DAE6F8", "diff-added": "#54c982", "diff-removed": "#f58078" },
  "cappuccino-light": { background: "#FBF4EB", foreground: "#332522", "foreground-subtle": "#614A3B", sidebar: "#EFE0D0", card: "#FFFDF9", border: "rgba(51, 37, 34, 0.13)", primary: "#8A3D36", brand: "#8A3D36", "terminal-bg": "#FAF2E6", "terminal-fg": "#332522", "diff-added": "#166e37", "diff-removed": "#B0281E" },
  "cappuccino-dark": { background: "#201716", foreground: "#F6EADB", "foreground-subtle": "#CFB59C", sidebar: "#17100F", card: "#2F2322", border: "rgba(246, 234, 219, 0.13)", primary: "#E2B58C", brand: "#E2B58C", "terminal-bg": "#17100F", "terminal-fg": "#F6EADB", "diff-added": "#54c982", "diff-removed": "#F48F7A" },
  "moonlight-light": { background: "#F0F3F4", foreground: "#242C2E", "foreground-subtle": "#48565A", sidebar: "#E1E7E9", card: "#FFFFFF", border: "rgba(36, 44, 46, 0.13)", primary: "#0C6976", brand: "#0C6976", "terminal-bg": "#F5F8F8", "terminal-fg": "#242C2E", "diff-added": "#166e37", "diff-removed": "#BA3622" },
  "moonlight-dark": { background: "#13191B", foreground: "#DCE8E9", "foreground-subtle": "#A9BEBF", sidebar: "#0D1214", card: "#1F292D", border: "rgba(220, 232, 233, 0.13)", primary: "#66CCD4", brand: "#66CCD4", "terminal-bg": "#0D1214", "terminal-fg": "#DCE8E9", "diff-added": "#54c982", "diff-removed": "#FE8E76" },
  "skyline-light": { background: "#F4F0FA", foreground: "#261238", "foreground-subtle": "#554373", sidebar: "#E6DEF3", card: "#FFFFFF", border: "rgba(38, 18, 56, 0.13)", primary: "#4D268A", brand: "#4D268A", "terminal-bg": "#F8F5FC", "terminal-fg": "#261238", "diff-added": "#166e37", "diff-removed": "#b82424" },
  "skyline-dark": { background: "#17141E", foreground: "#E8E2F2", "foreground-subtle": "#BEB0D6", sidebar: "#110F16", card: "#221E2B", border: "rgba(232, 226, 242, 0.13)", primary: "#C2AAEC", brand: "#C2AAEC", "terminal-bg": "#110F16", "terminal-fg": "#E8E2F2", "diff-added": "#54c982", "diff-removed": "#f58078" },
  "catalog-light": { background: "#FAF4E8", foreground: "#3D2920", "foreground-subtle": "#624739", sidebar: "#EDE0C7", card: "#FFFDF8", border: "rgba(61, 41, 32, 0.13)", primary: "#006976", brand: "#006976", "terminal-bg": "#FBF7EE", "terminal-fg": "#3D2920", "diff-added": "#256E2C", "diff-removed": "#BD222E" },
  "catalog-dark": { background: "#1E1410", foreground: "#F6EAD9", "foreground-subtle": "#CEAE94", sidebar: "#150D0A", card: "#2D1F19", border: "rgba(246, 234, 217, 0.13)", primary: "#4FCCE0", brand: "#4FCCE0", "terminal-bg": "#150D0A", "terminal-fg": "#F6EAD9", "diff-added": "#74D48E", "diff-removed": "#FF7880" },
  "water-bearer-light": { background: "#EDF5F7", foreground: "#233038", "foreground-subtle": "#43536B", sidebar: "#DAEBF0", card: "#FFFFFF", border: "rgba(35, 48, 56, 0.13)", primary: "#196777", brand: "#196777", "terminal-bg": "#F4FAFB", "terminal-fg": "#233038", "diff-added": "#166e37", "diff-removed": "#b82424" },
  "water-bearer-dark": { background: "#161E2C", foreground: "#DEEFF3", "foreground-subtle": "#ACC0DC", sidebar: "#0F1520", card: "#222E42", border: "rgba(222, 239, 243, 0.13)", primary: "#94D2DC", brand: "#94D2DC", "terminal-bg": "#0F1520", "terminal-fg": "#DEEFF3", "diff-added": "#54c982", "diff-removed": "#F6867E" },
  // Studio curated additions (color-themes-palettes-f.ts).
  "graphite-light": { background: "#f3f2ef", foreground: "#1c1c1a", "foreground-subtle": "#4e4e4a", sidebar: "#e5e3dd", card: "#fcfcfa", border: "rgba(28, 28, 26, 0.13)", primary: "#242422", brand: "#363632", "terminal-bg": "#f7f6f3", "terminal-fg": "#1c1c1a", "diff-added": "#1c6b3d", "diff-removed": "#b32626" },
  "graphite-dark": { background: "#121211", foreground: "#ecebe6", "foreground-subtle": "#b0afa8", sidebar: "#0b0b0a", card: "#1c1c1a", border: "rgba(236, 235, 230, 0.13)", primary: "#ecebe6", brand: "#d6d5cf", "terminal-bg": "#0b0b0a", "terminal-fg": "#ecebe6", "diff-added": "#63cc8c", "diff-removed": "#f08078" },
  "sage-light": { background: "#f2f4ee", foreground: "#242d23", "foreground-subtle": "#4d5c4c", sidebar: "#e3e8dc", card: "#fcfdf9", border: "rgba(36, 45, 35, 0.13)", primary: "#366444", brand: "#366444", "terminal-bg": "#f6f8f2", "terminal-fg": "#242d23", "diff-added": "#286e3e", "diff-removed": "#b3342a" },
  "sage-dark": { background: "#151a15", foreground: "#dfe8dc", "foreground-subtle": "#abbca8", sidebar: "#0e120e", card: "#202720", border: "rgba(223, 232, 220, 0.13)", primary: "#92cb98", brand: "#92cb98", "terminal-bg": "#0e120e", "terminal-fg": "#dfe8dc", "diff-added": "#7fd196", "diff-removed": "#eb8b7e" },
  "amber-light": { background: "#f7f3ec", foreground: "#241e18", "foreground-subtle": "#574b3e", sidebar: "#eae1d3", card: "#fffdf9", border: "rgba(36, 30, 24, 0.13)", primary: "#8a3e06", brand: "#944307", "terminal-bg": "#fbf7f0", "terminal-fg": "#241e18", "diff-added": "#1f6e3a", "diff-removed": "#b82820" },
  "amber-dark": { background: "#13110e", foreground: "#f0e9df", "foreground-subtle": "#bdb2a2", sidebar: "#0c0a08", card: "#1e1b17", border: "rgba(240, 233, 223, 0.13)", primary: "#f2ac40", brand: "#f2ac40", "terminal-bg": "#0c0a08", "terminal-fg": "#f0e9df", "diff-added": "#68cf88", "diff-removed": "#f58270" },
  "terracotta-light": { background: "#f7f2ed", foreground: "#2c211d", "foreground-subtle": "#5f4c45", sidebar: "#ebe0d6", card: "#fffdfb", border: "rgba(44, 33, 29, 0.13)", primary: "#9e3c1e", brand: "#9e3c1e", "terminal-bg": "#fbf6f1", "terminal-fg": "#2c211d", "diff-added": "#216e42", "diff-removed": "#b82032" },
  "terracotta-dark": { background: "#161110", foreground: "#f4e8e1", "foreground-subtle": "#c9b3a9", sidebar: "#0f0b0a", card: "#231c19", border: "rgba(244, 232, 225, 0.13)", primary: "#ef8d69", brand: "#ef8d69", "terminal-bg": "#0f0b0a", "terminal-fg": "#f4e8e1", "diff-added": "#68cf90", "diff-removed": "#ff8090" },
  // Curated VS Code–inspired developer palette additions (color-themes-palettes-g.ts – j.ts).
  "tokyo-ink-light": { background: "#ebedf5", foreground: "#1d243e", "foreground-subtle": "#485174", sidebar: "#dde1ee", card: "#fbfcff", border: "rgba(29, 36, 62, 0.13)", primary: "#2e5cb8", brand: "#2e5cb8", "terminal-bg": "#f2f4fa", "terminal-fg": "#1d243e", "diff-added": "#1c6e44", "diff-removed": "#b82344" },
  "tokyo-ink-dark": { background: "#161822", foreground: "#c8d3f5", "foreground-subtle": "#9aa5ce", sidebar: "#0f1118", card: "#1f2335", border: "rgba(192, 202, 245, 0.13)", primary: "#7aa2f7", brand: "#7aa2f7", "terminal-bg": "#0f1118", "terminal-fg": "#c8d3f5", "diff-added": "#73daca", "diff-removed": "#f7768e" },
  "nordic-frost-light": { background: "#eef1f6", foreground: "#232934", "foreground-subtle": "#485263", sidebar: "#e1e6ef", card: "#fbfcfe", border: "rgba(46, 52, 64, 0.13)", primary: "#2a6778", brand: "#2a6778", "terminal-bg": "#f4f6fa", "terminal-fg": "#232934", "diff-added": "#2e6b3f", "diff-removed": "#b0323e" },
  "nordic-frost-dark": { background: "#1c2028", foreground: "#eceff4", "foreground-subtle": "#b4bfd1", sidebar: "#15181e", card: "#242934", border: "rgba(229, 233, 240, 0.13)", primary: "#88c0d0", brand: "#88c0d0", "terminal-bg": "#15181e", "terminal-fg": "#eceff4", "diff-added": "#a3be8c", "diff-removed": "#ec8792" },
  "retro-groove-light": { background: "#f6eedb", foreground: "#2e2a28", "foreground-subtle": "#5c534a", sidebar: "#e9dec3", card: "#fdf8ec", border: "rgba(60, 56, 54, 0.13)", primary: "#8c4e04", brand: "#945404", "terminal-bg": "#faf3e3", "terminal-fg": "#2e2a28", "diff-added": "#476911", "diff-removed": "#ad221c" },
  "retro-groove-dark": { background: "#1c1e1e", foreground: "#ebdbb2", "foreground-subtle": "#c2b395", sidebar: "#141616", card: "#272624", border: "rgba(235, 219, 178, 0.13)", primary: "#fabd2f", brand: "#fabd2f", "terminal-bg": "#141616", "terminal-fg": "#ebdbb2", "diff-added": "#b8bb26", "diff-removed": "#fb7c72" },
  "velvet-rose-light": { background: "#faf4ed", foreground: "#342f4d", "foreground-subtle": "#4e4869", sidebar: "#efe5dc", card: "#fffdf9", border: "rgba(87, 82, 121, 0.13)", primary: "#9e3e4a", brand: "#9e3e4a", "terminal-bg": "#fcf7f1", "terminal-fg": "#342f4d", "diff-added": "#286966", "diff-removed": "#ad2b4c" },
  "velvet-rose-dark": { background: "#161420", foreground: "#e4e2f6", "foreground-subtle": "#b2aec9", sidebar: "#100e18", card: "#211f30", border: "rgba(224, 222, 244, 0.13)", primary: "#ebbcba", brand: "#ebbcba", "terminal-bg": "#100e18", "terminal-fg": "#e4e2f6", "diff-added": "#9ccfd8", "diff-removed": "#f2859f" },
  "pastel-mocha-light": { background: "#eff1f5", foreground: "#2b2e42", "foreground-subtle": "#484c66", sidebar: "#e0e4ec", card: "#fcfdff", border: "rgba(76, 79, 105, 0.13)", primary: "#7239c9", brand: "#7239c9", "terminal-bg": "#f5f7fa", "terminal-fg": "#2b2e42", "diff-added": "#266e2c", "diff-removed": "#b82038" },
  "pastel-mocha-dark": { background: "#181825", foreground: "#cdd6f4", "foreground-subtle": "#a6adc8", sidebar: "#11111b", card: "#232334", border: "rgba(205, 214, 244, 0.13)", primary: "#cba6f7", brand: "#cba6f7", "terminal-bg": "#11111b", "terminal-fg": "#cdd6f4", "diff-added": "#a6e3a1", "diff-removed": "#f38ba8" },
  "moss-paper-light": { background: "#f5efde", foreground: "#2d3830", "foreground-subtle": "#424e44", sidebar: "#e8dfc6", card: "#fdfaf0", border: "rgba(65, 76, 66, 0.13)", primary: "#476c2a", brand: "#476c2a", "terminal-bg": "#f9f4e6", "terminal-fg": "#2d3830", "diff-added": "#2d6e44", "diff-removed": "#b33436" },
  "moss-paper-dark": { background: "#1c2225", foreground: "#dcd3bd", "foreground-subtle": "#b8b19f", sidebar: "#14191b", card: "#262e32", border: "rgba(211, 198, 170, 0.13)", primary: "#a7c080", brand: "#a7c080", "terminal-bg": "#14191b", "terminal-fg": "#dcd3bd", "diff-added": "#83c092", "diff-removed": "#f28c8e" },
  "mirage-gold-light": { background: "#f4f6f8", foreground: "#222730", "foreground-subtle": "#4e5663", sidebar: "#e4e8ee", card: "#ffffff", border: "rgba(42, 48, 59, 0.13)", primary: "#9c4f00", brand: "#9c4f00", "terminal-bg": "#f8fafb", "terminal-fg": "#222730", "diff-added": "#3d6e10", "diff-removed": "#b82c2c" },
  "mirage-gold-dark": { background: "#0d1017", foreground: "#dcdde0", "foreground-subtle": "#a6aebd", sidebar: "#080a0f", card: "#161b26", border: "rgba(203, 204, 198, 0.13)", primary: "#ffb454", brand: "#ffb454", "terminal-bg": "#080a0f", "terminal-fg": "#dcdde0", "diff-added": "#aad94c", "diff-removed": "#f07178" },
  "vampire-plum-light": { background: "#f4f3fa", foreground: "#232533", "foreground-subtle": "#4f526b", sidebar: "#e3e0f0", card: "#fefeff", border: "rgba(40, 42, 54, 0.13)", primary: "#6b34c9", brand: "#6b34c9", "terminal-bg": "#f8f7fc", "terminal-fg": "#232533", "diff-added": "#176e3c", "diff-removed": "#b8224a" },
  "vampire-plum-dark": { background: "#191a24", foreground: "#f4f4ee", "foreground-subtle": "#babcd0", sidebar: "#12131b", card: "#232533", border: "rgba(248, 248, 242, 0.13)", primary: "#bd93f9", brand: "#bd93f9", "terminal-bg": "#12131b", "terminal-fg": "#f4f4ee", "diff-added": "#50fa7b", "diff-removed": "#ff7988" },
  "solstice-teal-light": { background: "#faf4e2", foreground: "#22363c", "foreground-subtle": "#3e5359", sidebar: "#ede5cc", card: "#fffdf5", border: "rgba(42, 62, 68, 0.13)", primary: "#1a6196", brand: "#0e6b66", "terminal-bg": "#fdf8ea", "terminal-fg": "#22363c", "diff-added": "#4d6b00", "diff-removed": "#b82b28" },
  "solstice-teal-dark": { background: "#04212a", foreground: "#d4e6e8", "foreground-subtle": "#9ab9be", sidebar: "#02181f", card: "#0c2e39", border: "rgba(195, 214, 216, 0.13)", primary: "#3bc4ba", brand: "#3bc4ba", "terminal-bg": "#02181f", "terminal-fg": "#d4e6e8", "diff-added": "#9ec43b", "diff-removed": "#f57673" },
  "obsidian-citrus-light": { background: "#f5f4ef", foreground: "#272428", "foreground-subtle": "#544f57", sidebar: "#e6e3da", card: "#fefdfb", border: "rgba(45, 42, 46, 0.13)", primary: "#3e6e14", brand: "#3e6e14", "terminal-bg": "#faf9f5", "terminal-fg": "#272428", "diff-added": "#2a7026", "diff-removed": "#b81f4d" },
  "obsidian-citrus-dark": { background: "#1c1a1e", foreground: "#f7f6f2", "foreground-subtle": "#c2bdc7", sidebar: "#141216", card: "#27242a", border: "rgba(252, 252, 250, 0.13)", primary: "#a9dc76", brand: "#a9dc76", "terminal-bg": "#141216", "terminal-fg": "#f7f6f2", "diff-added": "#86dc80", "diff-removed": "#ff7294" },
  "neon-twilight-light": { background: "#f5f1fc", foreground: "#271c3a", "foreground-subtle": "#574870", sidebar: "#e6ddf5", card: "#fefdff", border: "rgba(42, 31, 61, 0.13)", primary: "#a31b7d", brand: "#a31b7d", "terminal-bg": "#f9f6fd", "terminal-fg": "#271c3a", "diff-added": "#176e4a", "diff-removed": "#bf1e42" },
  "neon-twilight-dark": { background: "#181526", foreground: "#f2ecfc", "foreground-subtle": "#bfb4d4", sidebar: "#110e1c", card: "#231e36", border: "rgba(244, 236, 255, 0.13)", primary: "#ff7edb", brand: "#ff7edb", "terminal-bg": "#110e1c", "terminal-fg": "#f2ecfc", "diff-added": "#6ee8a8", "diff-removed": "#fe6e7e" },
  "studio-graphite-light": { background: "#f5f6f8", foreground: "#23272e", "foreground-subtle": "#505663", sidebar: "#e6e8ed", card: "#ffffff", border: "rgba(46, 52, 64, 0.13)", primary: "#1b5ec2", brand: "#1b5ec2", "terminal-bg": "#fafafa", "terminal-fg": "#23272e", "diff-added": "#2c6e2f", "diff-removed": "#b82e36" },
  "studio-graphite-dark": { background: "#1a1d24", foreground: "#dcdfe4", "foreground-subtle": "#abb2bf", sidebar: "#13151a", card: "#232731", border: "rgba(188, 196, 210, 0.13)", primary: "#61afef", brand: "#61afef", "terminal-bg": "#13151a", "terminal-fg": "#dcdfe4", "diff-added": "#98c379", "diff-removed": "#f0848e" },
  "mint-obsidian-light": { background: "#f1f6f5", foreground: "#1c262c", "foreground-subtle": "#445761", sidebar: "#dfebe9", card: "#fcfefe", border: "rgba(28, 38, 44, 0.13)", primary: "#0a6c5a", brand: "#0a6c5a", "terminal-bg": "#f6faf9", "terminal-fg": "#1c262c", "diff-added": "#176e4b", "diff-removed": "#b82648" },
  "mint-obsidian-dark": { background: "#131620", foreground: "#e4f0fb", "foreground-subtle": "#a6accd", sidebar: "#0d0f16", card: "#1c202e", border: "rgba(228, 240, 251, 0.13)", primary: "#5de4c7", brand: "#5de4c7", "terminal-bg": "#0d0f16", "terminal-fg": "#e4f0fb", "diff-added": "#68e0b2", "diff-removed": "#f07c9e" },
  "charcoal-apricot-light": { background: "#f6f4f1", foreground: "#1c1c1c", "foreground-subtle": "#524f4b", sidebar: "#e8e4dd", card: "#fffefe", border: "rgba(28, 28, 28, 0.13)", primary: "#1c1c1c", brand: "#9c4709", "terminal-bg": "#faf8f5", "terminal-fg": "#1c1c1c", "diff-added": "#146e54", "diff-removed": "#b8282c" },
  "charcoal-apricot-dark": { background: "#101010", foreground: "#f0eee9", "foreground-subtle": "#b3afa9", sidebar: "#090909", card: "#1a1a1a", border: "rgba(242, 240, 237, 0.13)", primary: "#ffc799", brand: "#ffc799", "terminal-bg": "#090909", "terminal-fg": "#f0eee9", "diff-added": "#80f5d4", "diff-removed": "#ff8080" },
  "inky-paper-light": { background: "#fdfaf0", foreground: "#161515", "foreground-subtle": "#4f4d48", sidebar: "#f0ede0", card: "#fffffc", border: "rgba(16, 15, 15, 0.13)", primary: "#1e6e68", brand: "#1e6e68", "terminal-bg": "#fffdf5", "terminal-fg": "#161515", "diff-added": "#4e6b14", "diff-removed": "#af2a24" },
  "inky-paper-dark": { background: "#121110", foreground: "#e4e0d5", "foreground-subtle": "#b3afa4", sidebar: "#0c0b0a", card: "#1e1d1b", border: "rgba(222, 219, 209, 0.13)", primary: "#4cc2b7", brand: "#4cc2b7", "terminal-bg": "#0c0b0a", "terminal-fg": "#e4e0d5", "diff-added": "#9ec450", "diff-removed": "#e8786d" },
  "wave-indigo-light": { background: "#f4efdc", foreground: "#292738", "foreground-subtle": "#49465c", sidebar: "#e6dec3", card: "#fcf9ee", border: "rgba(44, 42, 58, 0.13)", primary: "#2c5096", brand: "#2c5096", "terminal-bg": "#f8f4e4", "terminal-fg": "#292738", "diff-added": "#3f6928", "diff-removed": "#b32a36" },
  "wave-indigo-dark": { background: "#16161d", foreground: "#e2ddc4", "foreground-subtle": "#b6b19c", sidebar: "#0f0f14", card: "#21212c", border: "rgba(220, 215, 186, 0.13)", primary: "#7e9cd8", brand: "#7e9cd8", "terminal-bg": "#0f0f14", "terminal-fg": "#e2ddc4", "diff-added": "#98bb6c", "diff-removed": "#e87882" },
};

test("every approved built-in still resolves to its matrix anchor tokens", () => {
  const squash = (value: string): string => value.trim().toLowerCase().replace(/\s+/gu, " ");
  assert.equal(Object.keys(MATRIX_ANCHORS).length, 70, "35 token-setting themes x light/dark");
  for (const id of BUILT_IN_COLOR_THEMES) {
    if (id === "default") continue;
    for (const appearance of ["light", "dark"] as const) {
      const anchors = MATRIX_ANCHORS[`${id}-${appearance}`]!;
      const tokens = resolveThemeTokens(id, undefined, appearance);
      for (const [name, expected] of Object.entries(anchors)) {
        assert.equal(squash(tokens[name as keyof typeof tokens] ?? ""), squash(expected), `${id} ${appearance} ${name}`);
      }
      // The approved terminal tokens stay paired inside the theme (specs/themes.md, owner approval).
      assert.equal(tokens["terminal-cursor-accent"], tokens["terminal-bg"], `${id} ${appearance} terminal cursor accent`);
    }
  }
});


test("selection is stronger than hover in every built-in theme (round 2, finding 2: one token pair)", () => {
  const alpha = (value: string): number => {
    const match = /rgba?\([^)]*,\s*([0-9.]+)\)/u.exec(value);
    return match ? Number(match[1]) : 1;
  };
  for (const [id, definition] of Object.entries(BUILT_IN_THEME_DEFINITIONS)) {
    for (const mode of ["light", "dim", "dark"] as const) {
      const tokens = definition[mode] as Record<string, string>;
      if (!tokens.hover || !tokens.selected || !tokens.hover.startsWith("rgba") || !tokens.selected.startsWith("rgba")) continue;
      assert.ok(alpha(tokens.selected) > alpha(tokens.hover), `${id} ${mode}: selected ${tokens.selected} must be stronger than hover ${tokens.hover}`);
    }
  }
});

test("the clean focus ring is strong enough to read on the sidebar and canvas (round 2 focus pass: 55% was about 2.4:1)", () => {
  const clean = BUILT_IN_THEME_DEFINITIONS.clean;
  for (const mode of ["light", "dim", "dark"] as const) {
    const match = /rgba\([^)]*,\s*([0-9.]+)\)/u.exec((clean[mode] as Record<string, string>).ring ?? "");
    assert.ok(match && Number(match[1]) >= 0.85, `clean ${mode} ring alpha`);
  }
});

test("Clean clears WCAG AA (>= 4.5:1) for ink and semantic accents on every resting surface and selected fill", () => {
  const blend = (fg: { r: number; g: number; b: number; a: number }, bg: { r: number; g: number; b: number; a: number }) => ({
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  });
  const clean = BUILT_IN_THEME_DEFINITIONS.clean;
  for (const mode of ["light", "dim", "dark"] as const) {
    const tokens = clean[mode] as Record<string, string>;
    const bg = parseThemeColor(tokens.background!)!;
    const sidebar = parseThemeColor(tokens.sidebar!)!;
    const selected = parseThemeColor(tokens.selected!)!;
    const surfaces: Array<[string, { r: number; g: number; b: number; a: number }]> = [
      ["background", bg],
      ["sidebar", sidebar],
      ["card", parseThemeColor(tokens.card!)!],
      ["popover", parseThemeColor(tokens.popover!)!],
      ["secondary", parseThemeColor(tokens.secondary!)!],
      ["selected-on-bg", blend(selected, bg)],
      ["selected-on-sidebar", blend(selected, sidebar)],
    ];
    for (const fgName of [
      "foreground",
      "foreground-subtle",
      "foreground-subtlest",
      "brand",
      "icon-blue",
      "warning",
      "destructive",
      "success",
    ] as const) {
      const fg = parseThemeColor(tokens[fgName]!)!;
      for (const [surfaceName, surfaceColor] of surfaces) {
        const ratio = contrastRatio(fg, surfaceColor, bg);
        assert.ok(
          ratio >= 4.5,
          `Clean ${mode}: ${fgName} (${tokens[fgName]}) on ${surfaceName} = ${ratio.toFixed(2)}:1 (needs >= 4.5:1)`,
        );
      }
    }
    const inputBorder = parseThemeColor(tokens["input-border"]!)!;
    const card = parseThemeColor(tokens.card!)!;
    const inputBorderOnBg = contrastRatio(inputBorder, bg, bg);
    const inputBorderOnCard = contrastRatio(inputBorder, card, card);
    assert.ok(
      inputBorderOnBg >= 3.0,
      `Clean ${mode}: input-border (${tokens["input-border"]}) on background = ${inputBorderOnBg.toFixed(2)}:1 (needs >= 3.0:1)`,
    );
    assert.ok(
      inputBorderOnCard >= 3.0,
      `Clean ${mode}: input-border (${tokens["input-border"]}) on card = ${inputBorderOnCard.toFixed(2)}:1 (needs >= 3.0:1)`,
    );
    const diffAdded = parseThemeColor(tokens["diff-added"]!)!;
    const secondarySurface = parseThemeColor(tokens.secondary!)!;
    const diffAddedOnSecondary = contrastRatio(diffAdded, secondarySurface, bg);
    assert.ok(
      diffAddedOnSecondary >= 4.5,
      `Clean ${mode}: diff-added (${tokens["diff-added"]}) on secondary = ${diffAddedOnSecondary.toFixed(2)}:1 (needs >= 4.5:1)`,
    );
    if (mode !== "light") {
      assert.notEqual(
        tokens.input?.toLowerCase(),
        tokens.card?.toLowerCase(),
        `Clean ${mode}: input surface must be distinct from card surface`,
      );
    }
    assert.notEqual(
      tokens.panel?.toLowerCase(),
      tokens.background?.toLowerCase(),
      `Clean ${mode}: panel rail surface must be distinct from canvas background`,
    );
    assert.notEqual(
      tokens.panel?.toLowerCase(),
      tokens.sidebar?.toLowerCase(),
      `Clean ${mode}: panel rail surface must be distinct from app sidebar`,
    );
  }
});
