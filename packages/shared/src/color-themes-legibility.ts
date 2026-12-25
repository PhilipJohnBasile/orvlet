// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Theme legibility gate (specs/themes.md, "Legibility gate"). Pure: WCAG 2.1 ratios only.
 * A theme's resting surfaces must give primary and secondary text at least AA (4.5:1), the
 * high-contrast variant must reach AAA (7:1), and the hover fill must be told apart from every
 * resting surface by at least 1.15:1. The gate reports; callers decide to warn or refuse.
 */
import {
  DEFAULT_CONTRAST_TOKENS,
  contrastRatio,
  parseThemeColor,
  type ContrastWarning,
  type Rgba,
  type ThemeAppearance,
  type ThemeTokens,
} from "./color-themes.js";

export const LEGIBILITY_AA = 4.5;
export const LEGIBILITY_AAA = 7;
export const HOVER_DISTINCTION_MINIMUM = 1.15;

/** Surfaces a user looks at while nothing is hovered or selected. */
export const RESTING_SURFACE_TOKENS = [
  "background",
  "card",
  "popover",
  "sidebar",
  "panel",
  "header",
  "menu",
  "input",
] as const;
export type RestingSurfaceToken = (typeof RESTING_SURFACE_TOKENS)[number];

const TEXT_TOKENS = ["foreground", "foreground-subtle"] as const;

export type LegibilityLevel = "aa" | "aaa";
export type LegibilityKind = "text" | "hover";

export interface LegibilityWarning {
  appearance: ThemeAppearance;
  kind: LegibilityKind;
  surface: RestingSurfaceToken;
  /** The text token or `hover`. */
  token: string;
  ratio: number;
  minimum: number;
  message: string;
}

const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
const DIM_BASE: Rgba = { r: 38, g: 42, b: 50, a: 1 };
const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };

function colorFor(tokens: ThemeTokens, name: string, appearance: ThemeAppearance): Rgba | undefined {
  const own = (tokens as Record<string, string | undefined>)[name];
  const parsed = own ? parseThemeColor(own) : undefined;
  if (parsed) return parsed;
  const fallback = (DEFAULT_CONTRAST_TOKENS[appearance] as Record<string, string | undefined>)[name];
  return fallback ? parseThemeColor(fallback) : undefined;
}

function floor1(value: number): string {
  return (Math.floor(value * 10) / 10).toFixed(1);
}

/**
 * Warnings for one appearance. `level` "aaa" is for the high-contrast variant. A surface or text
 * token the theme leaves unset and the built-in contrast table does not define is skipped, so the
 * gate never invents a color; hover is skipped when the theme sets none.
 */
export function checkThemeLegibility(
  tokens: ThemeTokens,
  appearance: ThemeAppearance,
  level: LegibilityLevel = "aa",
): LegibilityWarning[] {
  const base = appearance === "light" ? WHITE : appearance === "dim" ? DIM_BASE : BLACK;
  const textMinimum = level === "aaa" ? LEGIBILITY_AAA : LEGIBILITY_AA;
  const hover = colorFor(tokens, "hover", appearance);
  const warnings: LegibilityWarning[] = [];
  for (const surface of RESTING_SURFACE_TOKENS) {
    const surfaceColor = colorFor(tokens, surface, appearance);
    if (!surfaceColor) continue;
    for (const textToken of TEXT_TOKENS) {
      const text = colorFor(tokens, textToken, appearance);
      if (!text) continue;
      const ratio = contrastRatio(text, surfaceColor, base);
      if (ratio + 1e-9 < textMinimum) {
        warnings.push({
          appearance,
          kind: "text",
          surface,
          token: textToken,
          ratio,
          minimum: textMinimum,
          message: `${textToken} on ${surface} (${appearance}): ${floor1(ratio)}:1, needs ${textMinimum}:1 (${level === "aaa" ? "AAA" : "AA"})`,
        });
      }
    }
    if (hover) {
      const ratio = contrastRatio(hover, surfaceColor, base);
      if (ratio + 1e-9 < HOVER_DISTINCTION_MINIMUM) {
        warnings.push({
          appearance,
          kind: "hover",
          surface,
          token: "hover",
          ratio,
          minimum: HOVER_DISTINCTION_MINIMUM,
          message: `Hover fill on ${surface} (${appearance}): ${(Math.floor(ratio * 100) / 100).toFixed(2)}:1, needs ${HOVER_DISTINCTION_MINIMUM}:1`,
        });
      }
    }
  }
  return warnings;
}

export type LegibilityVerdict = "ok" | "warn" | "refuse";

/**
 * Imported and custom themes warn; the user decides. `refuse` is reserved for callers that gate
 * a built-in registration (tests) and for text below 3:1, which no reader can use.
 */
export function legibilityVerdict(warnings: readonly LegibilityWarning[]): LegibilityVerdict {
  if (warnings.length === 0) return "ok";
  return warnings.some((warning) => warning.kind === "text" && warning.ratio < 3) ? "refuse" : "warn";
}

// The appearance classes supply these input values when the applied theme leaves them unset.
const INPUT_DEFAULTS = {
  light: { canvas: "#f6f6f7", fill: "#ffffff", border: "rgba(24, 24, 27, 0.47)" },
  dim: { canvas: "#262a32", fill: "#303540", border: "rgba(234, 236, 239, 0.42)" },
  dark: { canvas: "#0a0a0b", fill: "#151518", border: "rgba(244, 244, 245, 0.37)" },
};

export function checkThemeInputBorder(tokens: ThemeTokens, appearance: ThemeAppearance): ContrastWarning | undefined {
  const base = appearance === "light" ? WHITE : appearance === "dim" ? DIM_BASE : BLACK;
  const defaults = INPUT_DEFAULTS[appearance];
  const defaultCanvas = parseThemeColor(defaults.canvas) ?? base;
  const canvas = parseThemeColor(tokens.background ?? defaults.canvas) ?? defaultCanvas;
  const fill = parseThemeColor(tokens.input ?? defaults.fill) ?? canvas;
  const border = parseThemeColor(tokens["input-border"] ?? defaults.border);
  if (!border) return undefined;
  const onFill = contrastRatio(border, fill, canvas);
  const onCanvas = contrastRatio(border, canvas, base);
  const ratio = Math.min(onFill, onCanvas);
  if (ratio >= 3) return undefined;
  const label = tokens["input-border"] === undefined ? "Missing input-border uses the appearance fallback" : "Input border";
  const adjacent = onFill <= onCanvas ? "input fill" : "canvas";
  return { appearance, label, minimum: 3, ratio,
    message: `${label} (${appearance}): ${floor1(ratio)}:1 against the ${adjacent}, needs 3.0:1.` };
}
