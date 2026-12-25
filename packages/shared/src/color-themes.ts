/**
 * Color themes (specs/themes.md, DESIGN.md "Theme Modes"). Pure: no DOM access. A theme sets
 * semantic color tokens (DESIGN.md "Color Palette", without the `--color-` prefix) for the light
 * and the dark appearance; the renderer applies them as root CSS variables.
 */
import { z } from "zod";
import { BUILT_IN_THEME_DEFINITIONS } from "./color-themes-builtin.js";
import { synthesizeDimThemeTokens } from "./color-themes-dim.js";
import { SEASONAL_THEME_DEFINITIONS } from "./color-themes-seasonal.js";
import { SEASONAL_THEME_IDS, type SeasonalThemeId } from "./seasonal-themes.js";
import { THEME_TOKEN_NAMES, type ThemeTokenName, type ThemeTokens } from "./color-themes-tokens.js";

export { BUILT_IN_THEME_DEFINITIONS, SEASONAL_THEME_DEFINITIONS, synthesizeDimThemeTokens };
export { SYNTAX_THEME_TOKEN_NAMES, THEME_TOKEN_NAMES, type ThemeTokenName, type ThemeTokens } from "./color-themes-tokens.js";
export { DEFAULT_CODE_TOKENS, codeThemeCssVariables, type SyntaxPaletteSeed, type SyntaxTokenName } from "./color-themes-syntax.js";

const TOKEN_SET: ReadonlySet<string> = new Set(THEME_TOKEN_NAMES);

/** Tokens an accent other than Default owns (DESIGN.md "Appearance preferences"). */
export const ACCENT_OWNED_TOKENS: readonly ThemeTokenName[] = [
  "brand",
  "primary",
  "primary-foreground",
  "ring",
  "input-border-focused",
  "accent",
  "switch-track-checked",
];
/** Tokens increased contrast owns (specs/themes.md). */
export const CONTRAST_OWNED_TOKENS: readonly ThemeTokenName[] = [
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
];

export type ThemeAppearance = "light" | "dim" | "dark";
export const THEME_APPEARANCES: readonly ThemeAppearance[] = ["light", "dim", "dark"] as const;

export const BUILT_IN_COLOR_THEMES = [
  "clean", "odyssey", "default", "slate", "paper", "forest", "midnight", "dusk", "ocean", "high-contrast",
  "blueberry", "cappuccino", "moonlight", "skyline", "catalog", "water-bearer",
  "graphite", "sage", "amber", "terracotta",
  "tokyo-ink", "nordic-frost", "retro-groove", "velvet-rose", "pastel-mocha", "moss-paper", "mirage-gold", "vampire-plum",
  "solstice-teal", "obsidian-citrus", "neon-twilight", "studio-graphite", "mint-obsidian", "charcoal-apricot", "inky-paper", "wave-indigo",
] as const;
export type BuiltInColorTheme = (typeof BUILT_IN_COLOR_THEMES)[number];
export type ColorThemeId = BuiltInColorTheme | SeasonalThemeId | "custom";
export const COLOR_THEME_IDS: readonly ColorThemeId[] = [...BUILT_IN_COLOR_THEMES, ...SEASONAL_THEME_IDS, "custom"];

/** Display name of a built-in or seasonal theme. */
export function colorThemeName(id: Exclude<ColorThemeId, "custom">): string {
  return (id in SEASONAL_THEME_DEFINITIONS ? SEASONAL_THEME_DEFINITIONS[id as SeasonalThemeId] : BUILT_IN_THEME_DEFINITIONS[id as BuiltInColorTheme]).name;
}

export const USER_THEME_MAX_BYTES = 64 * 1024;
const MAX_TOKENS_PER_APPEARANCE = 120;

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu;
const NUMBER = "\\s*[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:%|deg)?\\s*";
const FUNCTIONAL = new RegExp(`^(rgba?|hsla?)\\((${NUMBER})(?:,|\\s)(${NUMBER})(?:,|\\s)(${NUMBER})(?:(?:,|/)(${NUMBER}))?\\)$`, "iu");

/** True for the only color forms a theme may use (no names, `var()`, `url()` or expressions). */
export function isThemeColorValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return false;
  return HEX.test(trimmed) || FUNCTIONAL.test(trimmed.replace(/\s+/gu, " "));
}

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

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

/** Parses a theme color value; undefined when it is not one of the allowed forms. */
export function parseThemeColor(value: string): Rgba | undefined {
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

/**
 * WCAG 2.1 contrast ratio of `foreground` on `background`. Semi-transparent colors are composited:
 * the background over the appearance's base (white or black), the foreground over the background.
 */
export function contrastRatio(foreground: Rgba, background: Rgba, base: Rgba): number {
  const solidBackground = over(background, base);
  const solidForeground = over(foreground, solidBackground);
  const l1 = luminance(solidForeground);
  const l2 = luminance(solidBackground);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** Built-in values of the tokens the contrast check reads (synced to `.theme-orvlet-*` in packages/ui/src/styles.css). */
export const DEFAULT_CONTRAST_TOKENS: Record<ThemeAppearance, Record<ContrastTokenName, string>> = {
  light: {
    background: "#f6f6f7",
    card: "#ffffff",
    popover: "#ffffff",
    foreground: "#18181b",
    "foreground-subtle": "#52525b",
    "foreground-subtlest": "#60606a",
    primary: "#3a5fc0",
    "primary-foreground": "#ffffff",
    brand: "#3a5fc0",
    "icon-blue": "#2563eb",
    success: "#116932",
    warning: "#9c4e00",
    destructive: "#c92a2a",
    "terminal-bg": "#f6f6f7",
    "terminal-fg": "#18181b",
  },
  dim: {
    background: "#262a32",
    card: "#303540",
    popover: "#363c49",
    foreground: "#eaecef",
    "foreground-subtle": "#c2cad5",
    "foreground-subtlest": "#b2bcc9",
    primary: "#8bb4ff",
    "primary-foreground": "#0d0d0d",
    brand: "#8bb4ff",
    "icon-blue": "#84b8ff",
    success: "#5cd68c",
    warning: "#f6b24c",
    destructive: "#ff7e8a",
    "terminal-bg": "#23272f",
    "terminal-fg": "#eaecef",
  },
  dark: {
    background: "#0a0a0b",
    card: "#151518",
    popover: "#151518",
    foreground: "#f4f4f5",
    "foreground-subtle": "#a1a1aa",
    "foreground-subtlest": "#8e8e98",
    primary: "#4263eb",
    "primary-foreground": "#ffffff",
    brand: "#7aa8ff",
    "icon-blue": "#6ca8ff",
    success: "#3fd07a",
    warning: "#f5a524",
    destructive: "#ff6b78",
    "terminal-bg": "#0a0a0b",
    "terminal-fg": "#f4f4f5",
  },
};

type ContrastTokenName =
  | "background"
  | "card"
  | "popover"
  | "foreground"
  | "foreground-subtle"
  | "foreground-subtlest"
  | "primary"
  | "primary-foreground"
  | "brand"
  | "icon-blue"
  | "success"
  | "warning"
  | "destructive"
  | "terminal-bg"
  | "terminal-fg";

export interface ContrastPair {
  label: string;
  foreground: ContrastTokenName;
  background: ContrastTokenName;
  minimum: number;
}

export const THEME_CONTRAST_PAIRS: readonly ContrastPair[] = [
  { label: "Text on background", foreground: "foreground", background: "background", minimum: 4.5 },
  { label: "Text on cards", foreground: "foreground", background: "card", minimum: 4.5 },
  { label: "Text in popovers", foreground: "foreground", background: "popover", minimum: 4.5 },
  { label: "Secondary text on background", foreground: "foreground-subtle", background: "background", minimum: 3 },
  { label: "Hints on background", foreground: "foreground-subtlest", background: "background", minimum: 2 },
  { label: "Primary button text", foreground: "primary-foreground", background: "primary", minimum: 4.5 },
  { label: "Brand color on background", foreground: "brand", background: "background", minimum: 3 },
  { label: "Terminal text", foreground: "terminal-fg", background: "terminal-bg", minimum: 4.5 },
  { label: "Editor blue on background", foreground: "icon-blue", background: "background", minimum: 3 },
  { label: "Success color on background", foreground: "success", background: "background", minimum: 3 },
  { label: "Warning color on background", foreground: "warning", background: "background", minimum: 3 },
  { label: "Destructive color on background", foreground: "destructive", background: "background", minimum: 3 },
];

export interface ContrastWarning {
  appearance: ThemeAppearance;
  label: string;
  ratio: number;
  minimum: number;
  message: string;
}

const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
const DIM_BASE: Rgba = { r: 38, g: 42, b: 50, a: 1 };
const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };

/** Contrast warnings of `tokens` for one appearance; tokens a theme leaves out use the built-ins. */
export function checkThemeContrast(tokens: ThemeTokens, appearance: ThemeAppearance): ContrastWarning[] {
  const defaults = DEFAULT_CONTRAST_TOKENS[appearance];
  const base = appearance === "light" ? WHITE : appearance === "dim" ? DIM_BASE : BLACK;
  const colorOf = (name: ContrastTokenName): Rgba =>
    parseThemeColor(tokens[name] ?? defaults[name]) ?? parseThemeColor(defaults[name])!;
  const warnings: ContrastWarning[] = [];
  for (const pair of THEME_CONTRAST_PAIRS) {
    const ratio = contrastRatio(colorOf(pair.foreground), colorOf(pair.background), base);
    if (ratio + 1e-9 < pair.minimum) {
      const rounded = Math.floor(ratio * 10) / 10;
      warnings.push({
        appearance,
        label: pair.label,
        ratio,
        minimum: pair.minimum,
        message: `${pair.label} (${appearance}): ${rounded.toFixed(1)}:1, needs ${pair.minimum}:1`,
      });
    }
  }
  return warnings;
}

export interface ColorThemeDefinition {
  id: BuiltInColorTheme | SeasonalThemeId | "custom";
  name: string;
  light: ThemeTokens;
  dim: ThemeTokens;
  dark: ThemeTokens;
}

// ---------------------------------------------------------------- user theme file

const tokenMapSchema = z
  .record(z.string(), z.string())
  .superRefine((map, context) => {
    const entries = Object.entries(map);
    if (entries.length > MAX_TOKENS_PER_APPEARANCE) {
      context.addIssue({ code: "custom", message: `at most ${MAX_TOKENS_PER_APPEARANCE} tokens` });
    }
    for (const [key, value] of entries) {
      if (!TOKEN_SET.has(key)) {
        context.addIssue({ code: "custom", path: [key], message: "not a DESIGN.md color token" });
      } else if (!isThemeColorValue(value)) {
        context.addIssue({ code: "custom", path: [key], message: "not a CSS color (#hex, rgb(), rgba(), hsl() or hsla())" });
      }
    }
  });

export const userColorThemeSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(60),
    light: tokenMapSchema.optional(),
    dim: tokenMapSchema.optional(),
    dark: tokenMapSchema.optional(),
  })
  .refine((theme) => theme.light !== undefined || theme.dim !== undefined || theme.dark !== undefined, {
    message: "a theme needs light, dim or dark tokens",
  });

export interface UserColorTheme {
  name: string;
  light?: ThemeTokens;
  dim?: ThemeTokens;
  dark?: ThemeTokens;
}

export type UserThemeParseResult = { ok: true; theme: UserColorTheme } | { ok: false; error: string };

/** Validates a theme value (from a file, the editor or the settings file). */
export function validateUserColorTheme(value: unknown): UserThemeParseResult {
  const parsed = userColorThemeSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue && issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ` : "";
    return { ok: false, error: `${path}${issue?.message ?? "not a valid theme"}` };
  }
  const normalize = (map: Record<string, string> | undefined): ThemeTokens | undefined =>
    map
      ? (Object.fromEntries(Object.entries(map).map(([key, value]) => [key, value.trim()])) as ThemeTokens)
      : undefined;
  const light = normalize(parsed.data.light);
  const dim = normalize(parsed.data.dim);
  const dark = normalize(parsed.data.dark);
  return {
    ok: true,
    theme: {
      name: parsed.data.name,
      ...(light ? { light } : {}),
      ...(dim ? { dim } : {}),
      ...(dark ? { dark } : {}),
    },
  };
}

/** Parses the text of a user theme file. */
export function parseUserThemeFile(text: string): UserThemeParseResult {
  if (new TextEncoder().encode(text).byteLength > USER_THEME_MAX_BYTES) {
    return { ok: false, error: "The theme file is larger than 64 KiB." };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: "The theme file is not valid JSON." };
  }
  return validateUserColorTheme(value);
}

/** The tokens of the chosen theme for one appearance. */
export function resolveThemeTokens(
  themeId: ColorThemeId,
  customTheme: UserColorTheme | undefined,
  appearance: ThemeAppearance,
): ThemeTokens {
  if (themeId === "custom") {
    if (appearance === "dim") {
      return customTheme?.dim ? { ...customTheme.dim } : synthesizeDimThemeTokens(customTheme);
    }
    return { ...customTheme?.[appearance] };
  }
  if (themeId in SEASONAL_THEME_DEFINITIONS) return { ...SEASONAL_THEME_DEFINITIONS[themeId as SeasonalThemeId][appearance] };
  return { ...BUILT_IN_THEME_DEFINITIONS[themeId as BuiltInColorTheme][appearance] };
}

/**
 * The inline variables to set for the resolved tokens, leaving out the tokens an active accent or
 * increased contrast owns (specs/themes.md, "Live preview and contrast").
 */
export function themeCssVariables(
  tokens: ThemeTokens,
  options: { accentActive: boolean; increasedContrast: boolean },
): Record<string, string> {
  const skip = new Set<string>([
    ...(options.accentActive ? ACCENT_OWNED_TOKENS : []),
    ...(options.increasedContrast ? CONTRAST_OWNED_TOKENS : []),
  ]);
  const variables: Record<string, string> = {};
  for (const [name, value] of Object.entries(tokens)) {
    if (!TOKEN_SET.has(name) || skip.has(name) || typeof value !== "string" || !isThemeColorValue(value)) continue;
    variables[`--color-${name}`] = value.trim();
  }
  return variables;
}
