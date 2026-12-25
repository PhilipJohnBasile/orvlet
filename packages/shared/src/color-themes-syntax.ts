// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Calibrated 13-slot syntax highlighting palettes and Mix-and-Match Code theme CSS variable
 * projection (specs/themes.md, "Syntax colors and App + Code theme Mix-and-Match").
 * Pure: no DOM access, no import cycles.
 */
import type { ThemeTokenName, ThemeTokens } from "./color-themes-tokens.js";

export type SyntaxTokenName = Extract<ThemeTokenName, `syntax-${string}`>;

export interface SyntaxPaletteSeed {
  keyword: string;
  string: string;
  stringSpecial?: string;
  value: string;
  constant?: string;
  type: string;
  function: string;
  property?: string;
  parameter?: string;
  tag?: string;
  comment: string;
  punctuation?: string;
  meta?: string;
}

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

const HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu;
const RGB_RE = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/iu;

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function parseColor(raw: string): Rgba | null {
  const s = raw.trim();
  if (HEX_RE.test(s)) {
    let h = s.slice(1);
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
    return {
      r: Number.parseInt(h.slice(0, 2), 16),
      g: Number.parseInt(h.slice(2, 4), 16),
      b: Number.parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? Number.parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }
  const m = RGB_RE.exec(s);
  if (!m) return null;
  return {
    r: clamp(Number(m[1]), 0, 255),
    g: clamp(Number(m[2]), 0, 255),
    b: clamp(Number(m[3]), 0, 255),
    a: m[4] === undefined ? 1 : clamp(Number(m[4]), 0, 1),
  };
}

function toHex(r: number, g: number, b: number): string {
  const h = (v: number) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top.a + bottom.a * (1 - top.a);
  if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / a,
    g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / a,
    b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / a,
    a,
  };
}

function relLuminance(c: Rgba): number {
  const lin = (v: number) => {
    const x = clamp(v, 0, 255) / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

function contrastRatio(fg: Rgba, bg: Rgba): number {
  const solid = over(fg, bg);
  const l1 = relLuminance(solid);
  const l2 = relLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function rgbToHsl(r0: number, g0: number, b0: number): [number, number, number] {
  const r = clamp(r0, 0, 255) / 255;
  const g = clamp(g0, 0, 255) / 255;
  const b = clamp(b0, 0, 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h * 60, s, l];
}

function hslToRgb(h: number, s: number, l: number): Rgba {
  const hue = (((h % 360) + 360) % 360) / 360;
  if (s === 0) {
    const v = clamp(l, 0, 1) * 255;
    return { r: v, g: v, b: v, a: 1 };
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const ch = (t0: number): number => {
    let t = t0;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return { r: ch(hue + 1 / 3) * 255, g: ch(hue) * 255, b: ch(hue - 1 / 3) * 255, a: 1 };
}

function blendHex(aRaw: string, bRaw: string, t: number): string {
  const a = parseColor(aRaw);
  const b = parseColor(bRaw);
  if (!a || !b) return aRaw;
  return toHex(a.r + (b.r - a.r) * t, a.g + (b.g - a.g) * t, a.b + (b.b - a.b) * t);
}

/**
 * Calibrates a syntax color against one or more solid code surfaces (`background`, `card`) so it
 * clears `minContrast` (default 4.6:1 AA, 7.1:1 AAA for High Contrast) while preserving its hue.
 */
export function calibrateSyntaxColor(
  raw: string,
  surfaces: readonly Rgba[],
  dark: boolean,
  minContrast = 4.6,
): string {
  const parsed = parseColor(raw);
  if (!parsed) return raw;
  const solid: Rgba = { r: parsed.r, g: parsed.g, b: parsed.b, a: 1 };
  if (surfaces.every((surface) => contrastRatio(solid, surface) >= minContrast)) {
    return toHex(solid.r, solid.g, solid.b);
  }
  const [h, s, l0] = rgbToHsl(solid.r, solid.g, solid.b);
  let low = dark ? l0 : 0.02;
  let high = dark ? 0.98 : l0;
  let best = dark ? hslToRgb(h, s * 0.7, 0.96) : hslToRgb(h, s * 0.85, 0.06);
  for (let step = 0; step < 18; step += 1) {
    const mid = (low + high) / 2;
    const sat = dark && mid > 0.84 ? s * (1 - (mid - 0.84) * 1.4) : s;
    const candidate = hslToRgb(h, clamp(sat, 0, 1), mid);
    const passes = surfaces.every((surface) => contrastRatio(candidate, surface) >= minContrast);
    if (dark) {
      if (passes) {
        best = candidate;
        high = mid;
      } else {
        low = mid;
      }
    } else if (passes) {
      best = candidate;
      low = mid;
    } else {
      high = mid;
    }
  }
  if (surfaces.every((surface) => contrastRatio(best, surface) >= minContrast)) {
    return toHex(best.r, best.g, best.b);
  }
  return dark ? "#f5f6fa" : "#111216";
}

export interface SyntaxResolutionInput {
  dark: boolean;
  foreground: string;
  foregroundSubtle: string;
  brand: string;
  iconBlue: string;
  success: string;
  warning: string;
  destructive: string;
  ansi: readonly string[];
  syntax?: Partial<SyntaxPaletteSeed>;
  minSyntaxContrast?: number;
}

/** Resolves all 13 `syntax-*` tokens, calibrating each against `background`, `card`, and active-line surfaces. */
export function resolveCalibratedSyntaxTokens(
  input: SyntaxResolutionInput,
  bgSolid: Rgba,
  cardSolid: Rgba,
): Record<SyntaxTokenName, string> {
  const minContrast = input.minSyntaxContrast ?? 4.7;
  const fgParsed = parseColor(input.foreground) ?? (input.dark ? { r: 244, g: 244, b: 245, a: 1 } : { r: 24, g: 24, b: 27, a: 1 });
  const activeLineOnBg = over({ r: fgParsed.r, g: fgParsed.g, b: fgParsed.b, a: input.dark ? 0.09 : 0.08 }, bgSolid);
  const surfaces: readonly Rgba[] = [bgSolid, cardSolid, activeLineOnBg];
  const [, red, green, yellow, blue, magenta, cyan, , , brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan] =
    input.ansi;
  const s = input.syntax;
  const cal = (raw: string) => calibrateSyntaxColor(raw, surfaces, input.dark, minContrast);

  const keyword = s?.keyword ?? magenta ?? input.brand;
  const stringColor = s?.string ?? green ?? input.success;
  const stringSpecial = s?.stringSpecial ?? cyan ?? brightCyan ?? input.warning;
  const value = s?.value ?? yellow ?? input.warning;
  const constant = s?.constant ?? brightRed ?? red ?? input.destructive;
  const type = s?.type ?? brightCyan ?? cyan ?? input.iconBlue;
  const fn = s?.function ?? blue ?? input.iconBlue;
  const property = s?.property ?? blendHex(brightGreen ?? stringColor, cyan ?? fn, 0.45);
  const parameter = s?.parameter ?? brightYellow ?? blendHex(input.foreground, value, 0.4);
  const tag = s?.tag ?? red ?? input.destructive;
  const comment = s?.comment ?? input.foregroundSubtle;
  const punctuation = s?.punctuation ?? blendHex(input.foreground, input.foregroundSubtle, 0.45);
  const meta = s?.meta ?? brightMagenta ?? brightBlue ?? input.brand;

  return {
    "syntax-keyword": cal(keyword),
    "syntax-string": cal(stringColor),
    "syntax-string-special": cal(stringSpecial),
    "syntax-value": cal(value),
    "syntax-constant": cal(constant),
    "syntax-type": cal(type),
    "syntax-function": cal(fn),
    "syntax-property": cal(property),
    "syntax-parameter": cal(parameter),
    "syntax-tag": cal(tag),
    "syntax-comment": cal(comment),
    "syntax-punctuation": cal(punctuation),
    "syntax-meta": cal(meta),
  };
}

/** WCAG AA–verified fallback code & syntax tokens for the `default` theme (styles.css baseline). */
export const DEFAULT_CODE_TOKENS: Record<"light" | "dim" | "dark", Record<string, string>> = {
  light: {
    background: "#f6f6f7",
    card: "#ffffff",
    sidebar: "#ececef",
    panel: "#f1f1f3",
    popover: "#ffffff",
    "popover-border": "rgba(24, 24, 27, 0.16)",
    border: "rgba(24, 24, 27, 0.14)",
    input: "#ffffff",
    "input-border": "rgba(24, 24, 27, 0.58)",
    foreground: "#18181b",
    "foreground-subtle": "#43434d",
    "foreground-subtlest": "#54545e",
    brand: "#2a4da6",
    "icon-blue": "#1b47bf",
    "diff-added": "#0e602d",
    "diff-removed": "#a81919",
    warning: "#854100",
    "find-highlight": "#fef3c7",
    "find-highlight-active": "#fcd34d",
    "syntax-keyword": "#7e22ce",
    "syntax-string": "#0e6637",
    "syntax-string-special": "#0b667a",
    "syntax-value": "#8a3f04",
    "syntax-constant": "#b42336",
    "syntax-type": "#0f6375",
    "syntax-function": "#1d4ed8",
    "syntax-property": "#13624a",
    "syntax-parameter": "#7c4212",
    "syntax-tag": "#b42336",
    "syntax-comment": "#52525b",
    "syntax-punctuation": "#3f3f46",
    "syntax-meta": "#6d28d9",
  },
  dim: {
    background: "#262a32",
    card: "#303540",
    sidebar: "#1d2128",
    panel: "#21252d",
    popover: "#363c49",
    "popover-border": "rgba(234, 236, 239, 0.24)",
    border: "rgba(234, 236, 239, 0.14)",
    input: "#1a1e25",
    "input-border": "rgba(234, 236, 239, 0.48)",
    foreground: "#eaecef",
    "foreground-subtle": "#c8d0dc",
    "foreground-subtlest": "#b0bac8",
    brand: "#94bbff",
    "icon-blue": "#84b8ff",
    "diff-added": "#68dc96",
    "diff-removed": "#ff8d99",
    warning: "#f6bd58",
    "find-highlight": "#5c3d0e",
    "find-highlight-active": "#c27c14",
    "syntax-keyword": "#d2a8ff",
    "syntax-string": "#7ee3a2",
    "syntax-string-special": "#6ee0f0",
    "syntax-value": "#f8c068",
    "syntax-constant": "#ff98a4",
    "syntax-type": "#6cd9e8",
    "syntax-function": "#90beff",
    "syntax-property": "#88e6b8",
    "syntax-parameter": "#f5cc84",
    "syntax-tag": "#ff98a4",
    "syntax-comment": "#b6c0cf",
    "syntax-punctuation": "#d0d7e2",
    "syntax-meta": "#c4b0ff",
  },
  dark: {
    background: "#15171f",
    card: "#1d202a",
    sidebar: "#090a0d",
    panel: "#0f1117",
    popover: "#222530",
    "popover-border": "rgba(255, 255, 255, 0.18)",
    border: "rgba(255, 255, 255, 0.14)",
    input: "#0c0d11",
    "input-border": "rgba(244, 244, 245, 0.44)",
    foreground: "#f4f4f5",
    "foreground-subtle": "#c2c2cc",
    "foreground-subtlest": "#a3a3af",
    brand: "#82b0ff",
    "icon-blue": "#74aeff",
    "diff-added": "#3fd07a",
    "diff-removed": "#ff8a94",
    warning: "#f5a524",
    "find-highlight": "#5c3409",
    "find-highlight-active": "#9e580c",
    "syntax-keyword": "#cca0ff",
    "syntax-string": "#6ad996",
    "syntax-string-special": "#56d6eb",
    "syntax-value": "#f5b85c",
    "syntax-constant": "#ff8e9c",
    "syntax-type": "#5ad0e6",
    "syntax-function": "#82b4ff",
    "syntax-property": "#7ce0ad",
    "syntax-parameter": "#f2c679",
    "syntax-tag": "#ff8e9c",
    "syntax-comment": "#a8a8b8",
    "syntax-punctuation": "#d4d4de",
    "syntax-meta": "#b8a2ff",
  },
};

function rgbaTint(colorStr: string, alpha: number, fallback: string): string {
  const c = parseColor(colorStr);
  if (!c) return fallback;
  return `rgba(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)}, ${alpha})`;
}

/**
 * Projects a resolved Code theme token map into the `--code-*` root CSS variables consumed by the
 * file editor (CodeMirror), code/diff viewers (`@pierre/diffs`), and fenced code blocks (Shiki).
 */
export function codeThemeCssVariables(
  tokens: ThemeTokens,
  appearance: "light" | "dim" | "dark",
  options: { independent: boolean },
): Record<string, string> {
  const defaults = DEFAULT_CODE_TOKENS[appearance];
  const get = (key: ThemeTokenName): string => {
    const raw = tokens[key];
    return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : (defaults[key] ?? "");
  };
  const bg = get("background");
  const card = get("card");
  const fg = get("foreground");
  const brand = get("brand");
  const diffAdded = get("diff-added") || get("success") || defaults["diff-added"]!;
  const diffRemoved = get("diff-removed") || get("destructive") || defaults["diff-removed"]!;
  const isDark = appearance !== "light";

  const out: Record<string, string> = {
    "--code-bg": bg,
    "--code-card-bg": options.independent ? bg : card,
    "--code-gutter-bg": options.independent ? get("sidebar") : bg,
    "--code-panel-bg": get("panel"),
    "--code-popover-bg": get("popover"),
    "--code-popover-border": get("popover-border"),
    "--code-border": get("border"),
    "--code-input-bg": get("input"),
    "--code-input-border": get("input-border"),
    "--code-fg": fg,
    "--code-fg-subtle": get("foreground-subtle"),
    "--code-fg-subtlest": get("foreground-subtlest"),
    "--code-brand": brand,
    "--code-selection": rgbaTint(brand, isDark ? 0.28 : 0.2, "rgba(58, 95, 192, 0.22)"),
    "--code-selection-focused": rgbaTint(brand, isDark ? 0.38 : 0.3, "rgba(58, 95, 192, 0.32)"),
    "--code-current-line": rgbaTint(fg, isDark ? 0.08 : 0.075, "rgba(128, 128, 128, 0.07)"),
    "--code-find-highlight": get("find-highlight"),
    "--code-find-highlight-active": get("find-highlight-active"),
    "--code-diff-added": diffAdded,
    "--code-diff-removed": diffRemoved,
    "--code-warning": get("warning"),
    "--code-icon-blue": get("icon-blue"),
  };

  for (const key of [
    "syntax-keyword",
    "syntax-string",
    "syntax-string-special",
    "syntax-value",
    "syntax-constant",
    "syntax-type",
    "syntax-function",
    "syntax-property",
    "syntax-parameter",
    "syntax-tag",
    "syntax-comment",
    "syntax-punctuation",
    "syntax-meta",
  ] as const) {
    const val = get(key);
    if (val) out[`--code-${key}`] = val;
  }

  return out;
}
