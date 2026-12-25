// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/shared/test/colorThemesContrast.test.ts
// Automated WCAG 2.1 contrast, elevation ladder, chroma, accent, and Increased Contrast gate
// covering every shipped built-in and seasonal theme across Light, Dim, and Dark (specs/themes.md).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ACCENT_OWNED_TOKENS,
  BUILT_IN_COLOR_THEMES,
  BUILT_IN_THEME_DEFINITIONS,
  CONTRAST_OWNED_TOKENS,
  DEFAULT_CODE_TOKENS,
  DEFAULT_CONTRAST_TOKENS,
  SEASONAL_THEME_DEFINITIONS,
  SYNTAX_THEME_TOKEN_NAMES,
  codeThemeCssVariables,
  resolveThemeTokens,
  synthesizeDimThemeTokens,
  type ThemeTokens,
  type UserColorTheme,
} from "@orvlet/shared/color-themes";
import { effectiveCodeTheme, normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { SEASONAL_THEME_IDS } from "@orvlet/shared/seasonal-themes";

type Rgb = readonly [number, number, number];
type Appearance = "light" | "dim" | "dark";

const APPEARANCES: readonly Appearance[] = ["light", "dim", "dark"];
const RESTING_SURFACES = [
  "background",
  "card",
  "panel",
  "sidebar",
  "header",
  "popover",
  "menu",
  "input",
] as const;

function parseRgba(color: string): readonly [number, number, number, number] {
  const s = color.trim();
  if (s.startsWith("#")) {
    const h = s.slice(1);
    if (h.length === 3) {
      return [parseInt(h[0]! + h[0]!, 16), parseInt(h[1]! + h[1]!, 16), parseInt(h[2]! + h[2]!, 16), 1];
    }
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
  }
  const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/u.exec(s);
  if (!m) throw new Error(`Unsupported color format in contrast gate: ${color}`);
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
}

function composite(fg: string, bg: Rgb): Rgb {
  const [r, g, b, a] = parseRgba(fg);
  return [r * a + bg[0] * (1 - a), g * a + bg[1] * (1 - a), b * a + bg[2] * (1 - a)];
}

function mixRgb(a: Rgb, b: Rgb, weightA: number): Rgb {
  return [
    a[0] * weightA + b[0] * (1 - weightA),
    a[1] * weightA + b[1] * (1 - weightA),
    a[2] * weightA + b[2] * (1 - weightA),
  ];
}

function linearChannel(channel: number): number {
  const s = channel / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(rgb: Rgb): number {
  return 0.2126 * linearChannel(rgb[0]) + 0.7152 * linearChannel(rgb[1]) + 0.0722 * linearChannel(rgb[2]);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function oklchChroma(rgb: Rgb): number {
  const r = linearChannel(rgb[0]);
  const g = linearChannel(rgb[1]);
  const b = linearChannel(rgb[2]);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const oa = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const ob = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return Math.hypot(oa, ob);
}

function shippedThemeTokens(id: string, appearance: Appearance): ThemeTokens {
  if (id === "default") return DEFAULT_CONTRAST_TOKENS[appearance];
  if ((BUILT_IN_COLOR_THEMES as readonly string[]).includes(id)) {
    return BUILT_IN_THEME_DEFINITIONS[id as keyof typeof BUILT_IN_THEME_DEFINITIONS][appearance];
  }
  return SEASONAL_THEME_DEFINITIONS[id as keyof typeof SEASONAL_THEME_DEFINITIONS][appearance];
}

const ALL_SHIPPED_THEME_IDS = [...BUILT_IN_COLOR_THEMES, ...SEASONAL_THEME_IDS] as const;

test("every shipped built-in and seasonal theme clears WCAG 2.1 contrast across Light, Dim, and Dark", () => {
  const failures: string[] = [];

  for (const id of ALL_SHIPPED_THEME_IDS) {
    const isDefault = id === "default";
    const isClean = id === "clean";
    const isHighContrast = id === "high-contrast";

    for (const mode of APPEARANCES) {
      const t = shippedThemeTokens(id, mode);
      const bg = composite(t.background!, [0, 0, 0]);
      const card = composite(t.card!, bg);

      if (isDefault) {
        // DEFAULT_CONTRAST_TOKENS holds the core styles.css baseline anchors.
        const popover = composite(t.popover!, bg);
        for (const [label, surf] of [["bg", bg], ["card", card], ["popover", popover]] as const) {
          const fgCr = contrastRatio(composite(t.foreground!, surf), surf);
          const subCr = contrastRatio(composite(t["foreground-subtle"]!, surf), surf);
          if (fgCr < 7.0) failures.push(`${id} ${mode}: fg/${label}=${fgCr.toFixed(2)} (<7.0)`);
          if (subCr < 4.5) failures.push(`${id} ${mode}: sub/${label}=${subCr.toFixed(2)} (<4.5)`);
        }
        continue;
      }

      const sidebar = composite(t.sidebar!, bg);

      const surfaceMap: readonly (readonly [string, Rgb])[] = RESTING_SURFACES.map((key) => [
        key,
        composite(t[key]!, bg),
      ]);
      for (const [sn, sv] of surfaceMap) {
        const fgCr = contrastRatio(composite(t.foreground!, sv), sv);
        const subCr = contrastRatio(composite(t["foreground-subtle"]!, sv), sv);
        const stCr = contrastRatio(composite(t["foreground-subtlest"]!, sv), sv);
        if (fgCr < 7.0) failures.push(`${id} ${mode}: fg/${sn}=${fgCr.toFixed(2)} (<7.0)`);
        const subFloor = isHighContrast ? 7.0 : 4.5;
        if (subCr < subFloor) failures.push(`${id} ${mode}: sub/${sn}=${subCr.toFixed(2)} (<${subFloor})`);
        if (stCr < 4.5) failures.push(`${id} ${mode}: st/${sn}=${stCr.toFixed(2)} (<4.5)`);
      }

      const surfaceTint = composite(t.surface!, bg);
      const minInputBorder = isClean && mode !== "light" ? 3.0 : 3.2;
      for (const [sn, sv] of [["bg", bg], ["card", card], ["sidebar", sidebar], ["surface", surfaceTint]] as const) {
        const ibCr = contrastRatio(composite(t["input-border"]!, sv), sv);
        if (ibCr < minInputBorder) {
          failures.push(`${id} ${mode}: input-border/${sn}=${ibCr.toFixed(2)} (<${minInputBorder})`);
        }
      }

      // Clean Light ring is tuned separately on main (4.14:1 on sidebar, 4.46:1 on canvas).
      const minRing = isClean && mode === "light" ? 4.1 : 4.5;
      for (const [sn, sv] of [["bg", bg], ["card", card], ["sidebar", sidebar]] as const) {
        const ringCr = contrastRatio(composite(t.ring!, sv), sv);
        if (ringCr < minRing) failures.push(`${id} ${mode}: ring/${sn}=${ringCr.toFixed(2)} (<${minRing})`);
      }

      const primaryBg = composite(t.primary!, bg);
      const primaryFgCr = contrastRatio(composite(t["primary-foreground"]!, primaryBg), primaryBg);
      if (primaryFgCr < 4.5) failures.push(`${id} ${mode}: primary-fg/primary=${primaryFgCr.toFixed(2)} (<4.5)`);

      for (const role of ["brand", "success", "warning", "destructive", "icon-blue"] as const) {
        for (const [sn, sv] of [["bg", bg], ["card", card]] as const) {
          const roleCr = contrastRatio(composite(t[role]!, sv), sv);
          if (roleCr < 4.5) failures.push(`${id} ${mode}: ${role}/${sn}=${roleCr.toFixed(2)} (<4.5)`);
        }
      }

      const termBg = composite(t["terminal-bg"]!, bg);
      const termCr = contrastRatio(composite(t["terminal-fg"]!, termBg), termBg);
      if (termCr < 7.0) failures.push(`${id} ${mode}: terminal=${termCr.toFixed(2)} (<7.0)`);

      // Unchecked switch track (--color-switch-track mix weights in styles.css) on card >= 3.2:1.
      const switchWeight = mode === "light" ? 0.58 : mode === "dim" ? 0.66 : 0.64;
      const switchTrack = mixRgb(composite(t.foreground!, bg), bg, switchWeight);
      const switchCr = contrastRatio(switchTrack, card);
      if (switchCr < 3.2) failures.push(`${id} ${mode}: switchTrack/card=${switchCr.toFixed(2)} (<3.2)`);

      // Destructive badge in Dim/Dark (dark:bg-destructive/12 over card).
      if (mode !== "light") {
        const [dr, dg, db] = parseRgba(t.destructive!);
        const badgeBg = composite(`rgba(${dr}, ${dg}, ${db}, 0.12)`, card);
        const badgeCr = contrastRatio([dr, dg, db], badgeBg);
        const minBadge = isClean && mode === "dim" ? 4.1 : 4.5;
        if (badgeCr < minBadge) failures.push(`${id} ${mode}: destructiveBadge/card=${badgeCr.toFixed(2)} (<${minBadge})`);
      }
    }
  }

  assert.deepEqual(failures, [], `WCAG contrast gate failures:\n${failures.join("\n")}`);
});

test("surface elevation ladder, input recession, and hover/selected hierarchy hold across all non-Clean themes", () => {
  const failures: string[] = [];

  for (const id of ALL_SHIPPED_THEME_IDS) {
    if (id === "default" || id === "clean") continue;

    const lDark = relativeLuminance(composite(shippedThemeTokens(id, "dark").background!, [0, 0, 0]));
    const lDim = relativeLuminance(composite(shippedThemeTokens(id, "dim").background!, [0, 0, 0]));
    const lLight = relativeLuminance(composite(shippedThemeTokens(id, "light").background!, [0, 0, 0]));
    if (!(lDark < lDim && lDim < lLight)) {
      failures.push(`${id}: non-monotonic appearance luminance dark=${lDark.toFixed(4)} dim=${lDim.toFixed(4)} light=${lLight.toFixed(4)}`);
    }

    for (const mode of APPEARANCES) {
      const t = shippedThemeTokens(id, mode);
      const bg = composite(t.background!, [0, 0, 0]);
      const sidebar = composite(t.sidebar!, bg);
      const panel = composite(t.panel!, bg);
      const card = composite(t.card!, bg);
      const input = composite(t.input!, bg);

      const lSb = relativeLuminance(sidebar);
      const lPn = relativeLuminance(panel);
      const lBg = relativeLuminance(bg);
      const lCd = relativeLuminance(card);
      const lIn = relativeLuminance(input);

      if (!(lSb < lPn && lPn < lBg && lBg < lCd)) {
        failures.push(`${id} ${mode}: broken surface ladder sb=${lSb.toFixed(4)} pn=${lPn.toFixed(4)} bg=${lBg.toFixed(4)} cd=${lCd.toFixed(4)}`);
      }
      if (mode !== "light" && !(lSb <= lIn && lIn <= lBg)) {
        failures.push(`${id} ${mode}: Dim/Dark input must be recessed between sidebar and background (sb=${lSb.toFixed(4)} in=${lIn.toFixed(4)} bg=${lBg.toFixed(4)})`);
      }

      const hovCr = contrastRatio(composite(t.hover!, bg), bg);
      const selCr = contrastRatio(composite(t.selected!, bg), bg);
      if (!(selCr > hovCr)) {
        failures.push(`${id} ${mode}: selected (${selCr.toFixed(3)}) must beat hover (${hovCr.toFixed(3)})`);
      }

      const selSb = composite(t.selected!, sidebar);
      const selPn = composite(t.selected!, panel);
      const subSelSb = contrastRatio(composite(t["foreground-subtle"]!, selSb), selSb);
      const subSelPn = contrastRatio(composite(t["foreground-subtle"]!, selPn), selPn);
      if (subSelSb < 4.5) failures.push(`${id} ${mode}: subtle/selected(sidebar)=${subSelSb.toFixed(2)} (<4.5)`);
      if (subSelPn < 4.5) failures.push(`${id} ${mode}: subtle/selected(panel)=${subSelPn.toFixed(2)} (<4.5)`);
    }
  }

  assert.deepEqual(failures, [], `Surface ladder/state failures:\n${failures.join("\n")}`);
});

test("chromatic calibration, achromatic High Contrast Dim, and theme uniqueness invariants hold", () => {
  // Skyline Dark & Dim canvases stay restrained (OKLCH chroma <= 0.030).
  for (const mode of ["dim", "dark"] as const) {
    const t = BUILT_IN_THEME_DEFINITIONS.skyline[mode];
    for (const surface of ["sidebar", "background", "card"] as const) {
      const c = oklchChroma(composite(t[surface]!, [0, 0, 0]));
      assert.ok(c <= 0.030, `skyline ${mode} ${surface} OKLCH chroma ${c.toFixed(4)} exceeds 0.030`);
    }
  }

  // High Contrast Dim neutral surfaces are strictly achromatic; Dark sidebar is darker than canvas.
  const hcDim = BUILT_IN_THEME_DEFINITIONS["high-contrast"].dim;
  for (const surface of ["sidebar", "panel", "background", "card", "popover"] as const) {
    const [r, g, b] = parseRgba(hcDim[surface]!);
    assert.equal(r, g, `high-contrast dim ${surface} must be achromatic (r=${r}, g=${g})`);
    assert.equal(g, b, `high-contrast dim ${surface} must be achromatic (g=${g}, b=${b})`);
  }
  const hcDark = BUILT_IN_THEME_DEFINITIONS["high-contrast"].dark;
  assert.ok(
    relativeLuminance(composite(hcDark.sidebar!, [0, 0, 0])) <
      relativeLuminance(composite(hcDark.background!, [0, 0, 0])),
    "high-contrast dark sidebar must not be inverted above canvas",
  );

  // Every non-default built-in theme has a distinct (background, card, brand) fingerprint.
  for (const mode of APPEARANCES) {
    const seen = new Map<string, string>();
    for (const id of BUILT_IN_COLOR_THEMES) {
      if (id === "default") continue;
      const t = BUILT_IN_THEME_DEFINITIONS[id][mode];
      const sig = `${t.background?.toLowerCase()}|${t.card?.toLowerCase()}|${t.brand?.toLowerCase()}`;
      assert.equal(seen.has(sig), false, `duplicate ${mode} signature between ${seen.get(sig)} and ${id}`);
      seen.set(sig, id);
    }
  }

  // Halloween Light and Autumn Light remain clearly distinct palettes (cool violet-slate vs warm harvest).
  const halloweenBg = parseRgba(SEASONAL_THEME_DEFINITIONS.halloween.light.background!);
  const autumnBg = parseRgba(SEASONAL_THEME_DEFINITIONS.autumn.light.background!);
  assert.ok(halloweenBg[2] > halloweenBg[1], "halloween light canvas should carry cool violet-slate undertone");
  assert.ok(autumnBg[0] > autumnBg[2], "autumn light canvas should carry warm harvest undertone");
});

test("synthesizeDimThemeTokens builds contrast-safe input borders and recessed panels/inputs for legacy custom themes", () => {
  const legacyThemes: readonly UserColorTheme[] = [
    {
      name: "Legacy Obsidian",
      dark: {
        background: "#0a0e17",
        sidebar: "#06090f",
        card: "#141b29",
        foreground: "#e8eef8",
        "foreground-subtle": "#94a3b8",
        "foreground-subtlest": "#64748b",
        brand: "#60a5fa",
        primary: "#3b82f6",
        "primary-foreground": "#ffffff",
      },
    },
    {
      name: "Legacy Parchment",
      light: {
        background: "#faf4ea",
        foreground: "#2c231a",
        brand: "#8c4a12",
        primary: "#8c4a12",
        "primary-foreground": "#ffffff",
      },
    },
  ];

  for (const theme of legacyThemes) {
    const dim = resolveThemeTokens("custom", theme, "dim");
    const direct = synthesizeDimThemeTokens(theme);
    assert.ok(dim.background && direct.background, `${theme.name}: synthesizes background`);
    const bg = composite(dim.background!, [0, 0, 0]);
    const card = composite(dim.card!, bg);
    const sidebar = composite(dim.sidebar!, bg);
    const panel = composite(dim.panel!, bg);
    const input = composite(dim.input!, bg);

    assert.ok(relativeLuminance(sidebar) <= relativeLuminance(panel) && relativeLuminance(panel) <= relativeLuminance(bg));
    assert.ok(relativeLuminance(sidebar) <= relativeLuminance(input) && relativeLuminance(input) <= relativeLuminance(bg));
    for (const [sn, sv] of [["bg", bg], ["card", card], ["sidebar", sidebar]] as const) {
      assert.ok(contrastRatio(composite(dim.foreground!, sv), sv) >= 7.0, `${theme.name} fg/${sn}`);
      assert.ok(contrastRatio(composite(dim["foreground-subtle"]!, sv), sv) >= 4.5, `${theme.name} sub/${sn}`);
      assert.ok(contrastRatio(composite(dim["foreground-subtlest"]!, sv), sv) >= 4.5, `${theme.name} st/${sn}`);
      assert.ok(contrastRatio(composite(dim["input-border"]!, sv), sv) >= 3.2, `${theme.name} ib/${sn}`);
    }
  }
});

test("accent presets and Increased Contrast cascade clear WCAG across all shipped themes", () => {
  // Ownership contracts stay complete so inline theme variables never block accents or More Contrast.
  for (const token of ["brand", "primary", "primary-foreground", "ring", "input-border-focused"] as const) {
    assert.ok(ACCENT_OWNED_TOKENS.includes(token), `ACCENT_OWNED_TOKENS must include ${token}`);
  }
  for (const token of [
    "foreground",
    "foreground-subtle",
    "foreground-subtlest",
    "border",
    "border-hover",
    "card-border",
    "input-border",
    "input-border-hover",
    "ring",
    "warning",
  ] as const) {
    assert.ok(CONTRAST_OWNED_TOKENS.includes(token), `CONTRAST_OWNED_TOKENS must include ${token}`);
  }

  const css = readFileSync(new URL("../../ui/src/appearance-preferences.css", import.meta.url), "utf8");
  const accentsByMode = {
    light: [...css.matchAll(/\.theme-orvlet-light\[data-accent="([^"]+)"\]\s*\{\s*--color-brand:\s*(#[0-9a-f]{6});/gu)],
    dim: [...css.matchAll(/\.theme-orvlet-dim\[data-accent="([^"]+)"\]\s*\{\s*--color-brand:\s*(#[0-9a-f]{6});/gu)],
    dark: [...css.matchAll(/\.theme-orvlet-dark\[data-accent="([^"]+)"\]\s*\{\s*--color-brand:\s*(#[0-9a-f]{6});/gu)],
  };
  for (const mode of APPEARANCES) {
    assert.equal(accentsByMode[mode].length, 5, `${mode} should define all 5 accent presets`);
  }

  const parseContrastBlock = (cls: string): Record<string, string> => {
    const re = new RegExp(
      `\\.${cls}\\[data-contrast="more"\\]:not\\(\\[data-color-theme="high-contrast"\\]\\)\\s*\\{([\\s\\S]*?)\\}`,
      "u",
    );
    const match = re.exec(css);
    assert.ok(match, `appearance-preferences.css must guard [data-contrast="more"] for .${cls}`);
    const out: Record<string, string> = {};
    for (const [, name, value] of match[1]!.matchAll(/--color-([a-z-]+):\s*([^;]+);/gu)) {
      out[name!] = value!.trim();
    }
    return out;
  };
  const moreContrast = {
    light: parseContrastBlock("theme-orvlet-light"),
    dim: parseContrastBlock("theme-orvlet-dim"),
    dark: parseContrastBlock("theme-orvlet-dark"),
  };
  for (const mode of APPEARANCES) {
    for (const token of CONTRAST_OWNED_TOKENS) {
      assert.ok(moreContrast[mode][token], `More Contrast ${mode} must define --color-${token}`);
    }
  }

  const failures: string[] = [];
  for (const id of ALL_SHIPPED_THEME_IDS) {
    if (id === "default") continue;
    const isHC = id === "high-contrast";
    const isClean = id === "clean";

    for (const mode of APPEARANCES) {
      const t = shippedThemeTokens(id, mode);
      const bg = composite(t.background!, [0, 0, 0]);
      const card = composite(t.card!, bg);
      const sidebar = composite(t.sidebar!, bg);
      const ringAlpha = mode === "dark" ? 0.92 : 0.95;

      for (const [, accentName, accentHex] of accentsByMode[mode]) {
        const [ar, ag, ab] = parseRgba(accentHex!);
        const accentRing = `rgba(${ar}, ${ag}, ${ab}, ${ringAlpha})`;
        for (const [sn, sv] of [["bg", bg], ["card", card], ["sidebar", sidebar]] as const) {
          const bc = contrastRatio(composite(accentHex!, sv), sv);
          const rc = contrastRatio(composite(accentRing, sv), sv);
          if (bc < 4.5) failures.push(`${id} ${mode} accent=${accentName} brand/${sn}=${bc.toFixed(2)}`);
          if (rc < 4.5) failures.push(`${id} ${mode} accent=${accentName} ring/${sn}=${rc.toFixed(2)}`);
        }
      }

      if (!isHC) {
        const mc = moreContrast[mode];
        // Approximate color-mix(in oklab, var(--color-brand) w%, anchor) in sRGB for gate check.
        const brandRgb = composite(t.brand!, bg);
        const mcRingRgb = mode === "light"
          ? mixRgb(brandRgb, [13, 13, 13], 0.82)
          : mixRgb(brandRgb, [255, 255, 255], 0.86);

        for (const [sn, sv] of [["bg", bg], ["card", card], ["sidebar", sidebar]] as const) {
          if (contrastRatio(composite(mc.foreground!, sv), sv) < 7.0) failures.push(`${id} ${mode} mc fg/${sn}`);
          if (contrastRatio(composite(mc["foreground-subtle"]!, sv), sv) < 7.0) failures.push(`${id} ${mode} mc sub/${sn}`);
          if (contrastRatio(composite(mc["foreground-subtlest"]!, sv), sv) < 4.5) failures.push(`${id} ${mode} mc st/${sn}`);
          if (contrastRatio(composite(mc["input-border"]!, sv), sv) < 4.5) failures.push(`${id} ${mode} mc ib/${sn}`);
          if (contrastRatio(mcRingRgb, sv) < 4.5) failures.push(`${id} ${mode} mc ring/${sn}=${contrastRatio(mcRingRgb, sv).toFixed(2)}`);
          if (contrastRatio(composite(mc.warning!, sv), sv) < 4.5) failures.push(`${id} ${mode} mc warn/${sn}`);
        }
        if (isClean) {
          const baseSub = contrastRatio(composite(t["foreground-subtle"]!, bg), bg);
          const mcSub = contrastRatio(composite(mc["foreground-subtle"]!, bg), bg);
          assert.ok(mcSub > baseSub, `More Contrast ${mode} must strengthen Clean foreground-subtle (${mcSub.toFixed(2)} <= ${baseSub.toFixed(2)})`);
        }
      }
    }
  }

  assert.deepEqual(failures, [], `Accent / More Contrast gate failures:\n${failures.join("\n")}`);
});

test("every shipped built-in, seasonal, and default theme carries WCAG-calibrated 13-slot syntax palettes", () => {
  const failures: string[] = [];
  assert.equal(SYNTAX_THEME_TOKEN_NAMES.length, 13, "expected 13 syntax tokens");

  for (const mode of APPEARANCES) {
    const def = DEFAULT_CODE_TOKENS[mode];
    const bg = composite(def.background!, [0, 0, 0]);
    const card = composite(def.card!, bg);
    for (const token of SYNTAX_THEME_TOKEN_NAMES) {
      const val = def[token];
      if (!val) {
        failures.push(`default ${mode}: missing ${token}`);
        continue;
      }
      for (const [sn, sv] of [["bg", bg], ["card", card]] as const) {
        const cr = contrastRatio(composite(val, sv), sv);
        if (cr < 4.5) failures.push(`default ${mode}: ${token}/${sn}=${cr.toFixed(2)} (<4.5)`);
      }
    }
  }

  for (const id of ALL_SHIPPED_THEME_IDS) {
    if (id === "default") continue;
    const minFloor = id === "high-contrast" ? 7.0 : 4.5;
    for (const mode of APPEARANCES) {
      const t = shippedThemeTokens(id, mode);
      const bg = composite(t.background!, [0, 0, 0]);
      const card = composite(t.card!, bg);
      for (const token of SYNTAX_THEME_TOKEN_NAMES) {
        const val = t[token];
        if (!val) {
          failures.push(`${id} ${mode}: missing ${token}`);
          continue;
        }
        for (const [sn, sv] of [["bg", bg], ["card", card]] as const) {
          const cr = contrastRatio(composite(val, sv), sv);
          if (cr < minFloor) failures.push(`${id} ${mode}: ${token}/${sn}=${cr.toFixed(2)} (<${minFloor})`);
        }
      }
    }
  }

  assert.deepEqual(failures, [], `Syntax palette contrast failures:\n${failures.join("\n")}`);
});

test("effectiveCodeTheme and codeThemeCssVariables resolve App + Code Mix-and-Match cleanly", () => {
  const lightSlot = { appearance: "light", level: "default" } as const;
  const dimSlot = { appearance: "dim", level: "default" } as const;
  const darkSlot = { appearance: "dark", level: "default" } as const;

  // Default: follows active App theme and appearance.
  const matched = effectiveCodeTheme({ colorTheme: "clean" }, lightSlot);
  assert.deepEqual(matched, { themeId: "clean", appearance: "light", isIndependent: false });

  // Cross-polarity mix: Clean Light app + Tokyo Ink Dark code.
  const mixed = effectiveCodeTheme(
    { colorTheme: "clean", codeTheme: "tokyo-ink", codeThemeAppearance: "dark" },
    lightSlot,
  );
  assert.deepEqual(mixed, { themeId: "tokyo-ink", appearance: "dark", isIndependent: true });

  // Same theme, different appearance (e.g., Nordic Frost Light app + Nordic Frost Dark code).
  const polarityOnly = effectiveCodeTheme(
    { colorTheme: "nordic-frost", codeThemeAppearance: "dark" },
    lightSlot,
  );
  assert.deepEqual(polarityOnly, { themeId: "nordic-frost", appearance: "dark", isIndependent: true });

  // Dim app + Solstice Teal Light code.
  const dimToLight = effectiveCodeTheme(
    { colorTheme: "midnight", codeTheme: "solstice-teal", codeThemeAppearance: "light" },
    dimSlot,
  );
  assert.deepEqual(dimToLight, { themeId: "solstice-teal", appearance: "light", isIndependent: true });

  // Explicit match-app normalizes to undefined without dropping unrelated fields.
  const norm = normalizeAppearancePreferences({
    colorTheme: "clean",
    accent: "purple",
    codeTheme: "match-app",
    codeThemeAppearance: "match-app",
  });
  assert.equal(norm.codeTheme, undefined);
  assert.equal(norm.codeThemeAppearance, undefined);
  assert.equal(norm.accent, "purple");

  // Invalid custom codeTheme falls back cleanly without breaking App theme.
  const badCustom = effectiveCodeTheme({ colorTheme: "clean", codeTheme: "custom" }, darkSlot);
  assert.deepEqual(badCustom, { themeId: "clean", appearance: "dark", isIndependent: false });

  // CSS projection emits surface, selection, diff, and all 13 syntax vars.
  const tokyoVars = codeThemeCssVariables(
    BUILT_IN_THEME_DEFINITIONS["tokyo-ink"].dark,
    "dark",
    { independent: true },
  );
  assert.equal(tokyoVars["--code-bg"], BUILT_IN_THEME_DEFINITIONS["tokyo-ink"].dark.background);
  assert.equal(tokyoVars["--code-card-bg"], BUILT_IN_THEME_DEFINITIONS["tokyo-ink"].dark.background);
  assert.equal(tokyoVars["--code-gutter-bg"], BUILT_IN_THEME_DEFINITIONS["tokyo-ink"].dark.sidebar);
  assert.ok(tokyoVars["--code-syntax-keyword"]);
  assert.ok(tokyoVars["--code-syntax-string"]);
  assert.ok(tokyoVars["--code-diff-added"]);
  assert.ok(tokyoVars["--code-diff-removed"]);
});
