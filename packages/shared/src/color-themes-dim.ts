// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Deterministic Dim palette synthesis for custom and imported themes that only specify `light`
 * and/or `dark` tokens (specs/themes.md, "User theme file"). Pure: no DOM access, no cycle with
 * `color-themes.ts`.
 */
import type { ThemeTokens } from "./color-themes-tokens.js";

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

interface Hsl {
  h: number;
  s: number;
  l: number;
}

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu;
const NUMBER = "\\s*[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:%|deg)?\\s*";
const FUNCTIONAL = new RegExp(`^(rgba?|hsla?)\\((${NUMBER})(?:,|\\s)(${NUMBER})(?:,|\\s)(${NUMBER})(?:(?:,|/)(${NUMBER}))?\\)$`, "iu");

const DIM_BASE: Rgba = { r: 38, g: 42, b: 50, a: 1 };

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function numberOf(raw: string, scale: number): number {
  const trimmed = raw.trim();
  const value = Number.parseFloat(trimmed);
  return trimmed.endsWith("%") ? (value / 100) * scale : value;
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hue = (((h % 360) + 360) % 360) / 360;
  if (s === 0) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channel = (t0: number): number => {
    let t = t0;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [channel(hue + 1 / 3) * 255, channel(hue) * 255, channel(hue - 1 / 3) * 255];
}

function rgbToHsl(r0: number, g0: number, b0: number): Hsl {
  const r = clamp(r0, 0, 255) / 255;
  const g = clamp(g0, 0, 255) / 255;
  const b = clamp(b0, 0, 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return { h: h * 60, s, l };
}

function parseColor(value: string | undefined): Rgba | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (HEX.test(trimmed)) {
    let hex = trimmed.slice(1);
    if (hex.length <= 4) hex = [...hex].map((char) => char + char).join("");
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return { r, g, b, a };
  }
  const match = FUNCTIONAL.exec(trimmed.replace(/\s+/gu, " "));
  if (!match) return undefined;
  const kind = match[1]!.toLowerCase();
  const alpha = match[5] === undefined ? 1 : clamp(numberOf(match[5], 1), 0, 1);
  if (kind.startsWith("rgb")) {
    return {
      r: clamp(numberOf(match[2]!, 255), 0, 255),
      g: clamp(numberOf(match[3]!, 255), 0, 255),
      b: clamp(numberOf(match[4]!, 255), 0, 255),
      a: alpha,
    };
  }
  const [r, g, b] = hslToRgb(
    Number.parseFloat(match[2]!),
    clamp(numberOf(match[3]!, 1), 0, 1),
    clamp(numberOf(match[4]!, 1), 0, 1),
  );
  return { r, g, b, a: alpha };
}

function formatHex(r: number, g: number, b: number): string {
  const hex = (channel: number): string => Math.round(clamp(channel, 0, 255)).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function formatColor(color: Rgba): string {
  if (color.a >= 0.999) return formatHex(color.r, color.g, color.b);
  const alpha = Math.round(clamp(color.a, 0, 1) * 1000) / 1000;
  return `rgba(${Math.round(clamp(color.r, 0, 255))}, ${Math.round(clamp(color.g, 0, 255))}, ${Math.round(clamp(color.b, 0, 255))}, ${alpha})`;
}

function fromHsl(h: number, s: number, l: number, a = 1): Rgba {
  const [r, g, b] = hslToRgb(h, clamp(s, 0, 1), clamp(l, 0, 1));
  return { r, g, b, a };
}

function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top.a + bottom.a * (1 - top.a);
  if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / a,
    g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / a,
    b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / a,
    a,
  };
}

function luminance(color: Rgba): number {
  const channel = (value: number): number => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
}

function contrast(fg: Rgba, bg: Rgba): number {
  const solidBg = over(bg, DIM_BASE);
  const solidFg = over(fg, solidBg);
  const l1 = luminance(solidFg);
  const l2 = luminance(solidBg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** Lightens an opaque color in HSL until it clears `minimum` contrast against every surface in `surfaces`. */
function ensureContrastOnDarkSurfaces(color: Rgba, surfaces: readonly Rgba[], minimum: number): Rgba {
  if (surfaces.every((surface) => contrast(color, surface) >= minimum)) return color;
  const hsl = rgbToHsl(color.r, color.g, color.b);
  let low = hsl.l;
  let high = 0.98;
  let best = fromHsl(hsl.h, hsl.s, high, color.a);
  for (let step = 0; step < 16; step += 1) {
    const mid = (low + high) / 2;
    const candidate = fromHsl(hsl.h, hsl.s * (mid > 0.85 ? 0.85 : 1), mid, color.a);
    if (surfaces.every((surface) => contrast(candidate, surface) >= minimum)) {
      best = candidate;
      high = mid;
    } else {
      low = mid;
    }
  }
  if (surfaces.every((surface) => contrast(best, surface) >= minimum)) return best;
  return { r: 244, g: 246, b: 250, a: color.a };
}

/** Ensures button foreground (`primary-foreground`) has >= `minimum` contrast against `primary`. */
function ensureButtonContrast(fg: Rgba, bg: Rgba, minimum: number): Rgba {
  if (contrast(fg, bg) >= minimum) return fg;
  const darkInk: Rgba = { r: 20, g: 24, b: 32, a: 1 };
  const lightInk: Rgba = { r: 246, g: 248, b: 252, a: 1 };
  const darkRatio = contrast(darkInk, bg);
  const lightRatio = contrast(lightInk, bg);
  return darkRatio >= lightRatio ? darkInk : lightInk;
}

const RECESSED_SURFACE_TOKENS = new Set([
  "sidebar",
  "background-alt",
  "background-win-alt",
  "terminal-bg",
  "terminal-cursor-accent",
]);
const CANVAS_SURFACE_TOKENS = new Set(["background", "header", "panel"]);
const ELEVATED_SURFACE_TOKENS = new Set([
  "card",
  "card-selected",
  "popover",
  "menu",
  "menu-hover",
  "input",
  "input-focused",
  "secondary",
  "toast",
  "tooltip",
  "accent",
  "tag",
  "idle-task-surface",
  "interaction-ask-surface",
  "interaction-confirmation-surface",
]);
const RESTING_SURFACES = [
  "background",
  "card",
  "popover",
  "sidebar",
  "panel",
  "header",
  "menu",
  "input",
] as const;

function liftDarkSurface(color: Rgba, role: "recessed" | "canvas" | "elevated"): Rgba {
  const hsl = rgbToHsl(color.r, color.g, color.b);
  const targetL =
    role === "recessed"
      ? clamp(0.155 + Math.max(0, hsl.l - 0.04) * 0.35, 0.15, 0.195)
      : role === "canvas"
        ? clamp(0.18 + Math.max(0, hsl.l - 0.05) * 0.4, 0.175, 0.225)
        : clamp(0.22 + Math.max(0, hsl.l - 0.08) * 0.42, 0.215, 0.27);
  const targetS = hsl.s > 0.02 ? clamp(hsl.s * 0.85, 0.04, 0.42) : hsl.s;
  return fromHsl(hsl.h, targetS, targetL, color.a);
}

function synthesizeFromDark(dark: ThemeTokens): ThemeTokens {
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(dark)) {
    if (typeof raw !== "string") continue;
    const parsed = parseColor(raw);
    if (!parsed) {
      out[key] = raw;
      continue;
    }
    if (RECESSED_SURFACE_TOKENS.has(key)) {
      out[key] = formatColor(liftDarkSurface(parsed, "recessed"));
    } else if (CANVAS_SURFACE_TOKENS.has(key)) {
      out[key] = formatColor(liftDarkSurface(parsed, "canvas"));
    } else if (ELEVATED_SURFACE_TOKENS.has(key)) {
      out[key] = formatColor(liftDarkSurface(parsed, "elevated"));
    } else if (key === "foreground" && parsed.a >= 0.99 && luminance(parsed) > 0.94) {
      // Gently soften pure-white text so Dim stays calm and low-glare.
      out[key] = formatColor({ r: 238, g: 241, b: 246, a: 1 });
    } else {
      out[key] = raw;
    }
  }

  // Ensure panel and input sit cleanly between sidebar and canvas when omitted.
  const bg = parseColor(out.background) ?? DIM_BASE;
  const sb = parseColor(out.sidebar);
  if (sb && !out.panel) {
    out.panel = formatColor({
      r: Math.round((sb.r + bg.r) / 2),
      g: Math.round((sb.g + bg.g) / 2),
      b: Math.round((sb.b + bg.b) / 2),
      a: 1,
    });
  }
  const fallbackInput = out.panel ?? out.background;
  if (!out.input && fallbackInput) {
    out.input = fallbackInput;
  }

  const resting: Rgba[] = [bg];
  for (const surface of RESTING_SURFACES) {
    const parsed = parseColor(out[surface]);
    if (parsed) resting.push(parsed);
  }

  if (out.foreground) {
    const fg = parseColor(out.foreground);
    if (fg) out.foreground = formatColor(ensureContrastOnDarkSurfaces(fg, resting, 7.0));
  }
  if (out["foreground-subtle"]) {
    const subtle = parseColor(out["foreground-subtle"]);
    if (subtle) out["foreground-subtle"] = formatColor(ensureContrastOnDarkSurfaces(subtle, resting, 4.7));
  }
  if (out["foreground-subtlest"]) {
    const subtlest = parseColor(out["foreground-subtlest"]);
    if (subtlest) {
      const solid = over(subtlest, bg);
      out["foreground-subtlest"] = formatColor(ensureContrastOnDarkSurfaces({ ...solid, a: 1 }, resting, 4.55));
    }
  }

  for (const accentKey of ["brand", "icon-blue", "success", "warning", "destructive"] as const) {
    const parsed = parseColor(out[accentKey]);
    if (parsed) out[accentKey] = formatColor(ensureContrastOnDarkSurfaces(parsed, [bg], 3.4));
  }

  if (out.primary || out["primary-foreground"]) {
    const primary = parseColor(out.primary) ?? { r: 74, g: 108, b: 232, a: 1 };
    const primaryFg = parseColor(out["primary-foreground"]) ?? { r: 255, g: 255, b: 255, a: 1 };
    if (contrast(primaryFg, primary) < 4.6) {
      out["primary-foreground"] = formatColor(ensureButtonContrast(primaryFg, primary, 4.6));
    }
  }

  if (out["terminal-bg"] && out["terminal-fg"]) {
    const tBg = parseColor(out["terminal-bg"])!;
    const tFg = parseColor(out["terminal-fg"])!;
    out["terminal-fg"] = formatColor(ensureContrastOnDarkSurfaces(tFg, [tBg], 4.7));
  }

  if (out.hover) {
    const hover = parseColor(out.hover);
    if (hover && !resting.every((surface) => contrast(hover, surface) >= 1.16)) {
      const fg = parseColor(out.foreground) ?? { r: 234, g: 236, b: 239, a: 1 };
      out.hover = formatColor({ r: fg.r, g: fg.g, b: fg.b, a: 0.12 });
    }
  }

  {
    const parsedIb = parseColor(out["input-border"]);
    const fg = parseColor(out.foreground) ?? { r: 234, g: 236, b: 239, a: 1 };
    const cardColor = parseColor(out.card) ?? bg;
    const sbColor = parseColor(out.sidebar) ?? bg;
    const checkSurfaces = [bg, cardColor, sbColor];
    if (!parsedIb || !checkSurfaces.every((s) => contrast(parsedIb, s) >= 3.2)) {
      let resolvedAlpha = 0.5;
      for (let a = 0.48; a <= 0.86; a = Math.round((a + 0.02) * 100) / 100) {
        if (checkSurfaces.every((s) => contrast({ r: fg.r, g: fg.g, b: fg.b, a }, s) >= 3.25)) {
          resolvedAlpha = a;
          break;
        }
      }
      out["input-border"] = formatColor({ r: fg.r, g: fg.g, b: fg.b, a: resolvedAlpha });
      out["input-border-hover"] = formatColor({
        r: fg.r,
        g: fg.g,
        b: fg.b,
        a: Math.min(0.9, Math.round((resolvedAlpha + 0.12) * 100) / 100),
      });
    }
  }

  return out as ThemeTokens;
}

function synthesizeFromLight(light: ThemeTokens): ThemeTokens {
  const lightBg = parseColor(light.background);
  const bgHsl = lightBg ? rgbToHsl(lightBg.r, lightBg.g, lightBg.b) : { h: 220, s: 0.1, l: 0.96 };
  const surfaceHue = bgHsl.s > 0.03 ? bgHsl.h : 220;
  const surfaceSat = bgHsl.s > 0.03 ? clamp(bgHsl.s * 0.32, 0.08, 0.2) : 0.1;

  const canvas = fromHsl(surfaceHue, surfaceSat, 0.185);
  const sidebar = fromHsl(surfaceHue, surfaceSat, 0.155);
  const panel = fromHsl(surfaceHue, surfaceSat, 0.17);
  const card = fromHsl(surfaceHue, surfaceSat, 0.225);
  const popover = fromHsl(surfaceHue, surfaceSat, 0.255);
  const header = fromHsl(surfaceHue, surfaceSat, 0.185);
  const resting = [canvas, sidebar, panel, card, popover, header];

  const fg = ensureContrastOnDarkSurfaces(fromHsl(surfaceHue, Math.min(surfaceSat, 0.12), 0.92), resting, 7.0);
  const fgSubtle = ensureContrastOnDarkSurfaces(fromHsl(surfaceHue, Math.min(surfaceSat, 0.14), 0.76), resting, 4.7);
  const fgSubtlest = ensureContrastOnDarkSurfaces(fromHsl(surfaceHue, Math.min(surfaceSat, 0.12), 0.7), resting, 4.55);

  const lightBrand = parseColor(light.brand ?? light.primary);
  const brandHsl = lightBrand ? rgbToHsl(lightBrand.r, lightBrand.g, lightBrand.b) : { h: 222, s: 0.72, l: 0.68 };
  const brand = ensureContrastOnDarkSurfaces(
    fromHsl(brandHsl.h, clamp(Math.max(brandHsl.s, 0.45), 0.45, 0.85), Math.max(brandHsl.l, 0.68)),
    resting,
    4.6,
  );
  const primary = brand;
  const primaryForeground = ensureButtonContrast({ r: 20, g: 24, b: 32, a: 1 }, primary, 4.7);
  const accent = fromHsl(brandHsl.h, clamp(brandHsl.s * 0.45, 0.15, 0.35), 0.25);

  const surfaceOverlay = over({ r: fg.r, g: fg.g, b: fg.b, a: 0.05 }, canvas);
  let inputBorderAlpha = 0.5;
  for (let a = 0.48; a <= 0.86; a = Math.round((a + 0.02) * 100) / 100) {
    if ([canvas, card, sidebar, surfaceOverlay].every((s) => contrast({ r: fg.r, g: fg.g, b: fg.b, a }, s) >= 3.25)) {
      inputBorderAlpha = a;
      break;
    }
  }

  const out: ThemeTokens = {
    background: formatColor(canvas),
    "background-alt": formatColor({ ...sidebar, a: 0.76 }),
    "background-win-alt": formatColor(sidebar),
    header: formatColor(header),
    panel: formatColor(panel),
    sidebar: formatColor(sidebar),
    card: formatColor(card),
    "card-selected": formatColor(fromHsl(surfaceHue, surfaceSat, 0.29)),
    popover: formatColor(popover),
    menu: formatColor(popover),
    "menu-hover": formatColor(fromHsl(surfaceHue, surfaceSat, 0.29)),
    input: formatColor(panel),
    "input-focused": formatColor(panel),
    secondary: formatColor(fromHsl(surfaceHue, surfaceSat, 0.25)),
    foreground: formatColor(fg),
    "foreground-subtle": formatColor(fgSubtle),
    "foreground-subtlest": formatColor(fgSubtlest),
    "foreground-inverse": formatColor(sidebar),
    brand: formatColor(brand),
    primary: formatColor(primary),
    "primary-foreground": formatColor(primaryForeground),
    ring: formatColor({ ...brand, a: 0.92 }),
    accent: formatColor(accent),
    border: formatColor({ ...fg, a: 0.15 }),
    "border-hover": formatColor({ ...fg, a: 0.3 }),
    "card-border": formatColor({ ...fg, a: 0.15 }),
    "popover-border": formatColor({ ...fg, a: 0.28 }),
    "input-border": formatColor({ ...fg, a: inputBorderAlpha }),
    "input-border-hover": formatColor({ ...fg, a: Math.min(0.9, Math.round((inputBorderAlpha + 0.12) * 100) / 100) }),
    "input-border-focused": formatColor(brand),
    hover: formatColor({ ...fg, a: 0.11 }),
    selected: formatColor({ ...brand, a: 0.22 }),
    "terminal-bg": formatColor(sidebar),
    "terminal-fg": formatColor(fg),
    "terminal-cursor": formatColor(brand),
    "terminal-cursor-accent": formatColor(sidebar),
  };

  return out;
}

/**
 * Returns explicit `dim` tokens when present; otherwise deterministically derives a legible,
 * contrast-safe Dim token set from `dark` (preferred) or `light`.
 */
export function synthesizeDimThemeTokens(theme: { light?: ThemeTokens; dim?: ThemeTokens; dark?: ThemeTokens } | undefined): ThemeTokens {
  if (!theme) return {};
  if (theme.dim) return { ...theme.dim };
  if (theme.dark && Object.keys(theme.dark).length > 0) return synthesizeFromDark(theme.dark);
  if (theme.light && Object.keys(theme.light).length > 0) return synthesizeFromLight(theme.light);
  return {};
}
