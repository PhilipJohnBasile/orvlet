// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3148: the theme editor's area picker. Given an element the user clicked, find which DESIGN.md color tokens
// paint it: its background (from the nearest ancestor that has one), its text and its border. The match compares
// the computed colors with the value each token has right now. Pure apart from reading computed styles.
import { THEME_TOKEN_NAMES, parseThemeColor, type Rgba, type ThemeAppearance } from "@orvlet/shared/color-themes";

export interface InspectedColor {
  /** What the color paints in the clicked area. */
  role: "background" | "text" | "border";
  /** The computed color of the area. */
  value: string;
  /** Tokens whose current value is the same color (most specific first). */
  tokens: string[];
}

function sameColor(left: Rgba | undefined, right: Rgba | undefined): boolean {
  return Boolean(left && right && Math.abs(left.r - right.r) < 1 && Math.abs(left.g - right.g) < 1 && Math.abs(left.b - right.b) < 1 && Math.abs(left.a - right.a) < 0.02);
}

/** The token values in force on `root`, read from its custom properties. */
export function readTokenValues(root: HTMLElement = document.documentElement): Record<string, string> {
  const style = getComputedStyle(root);
  const values: Record<string, string> = {};
  for (const name of THEME_TOKEN_NAMES) {
    const raw = style.getPropertyValue(`--color-${name}`).trim();
    if (raw) values[name] = raw;
  }
  return values;
}

function resolveToRgb(value: string, probe: HTMLElement): string {
  probe.style.color = "";
  probe.style.color = value;
  return getComputedStyle(probe).color;
}

function tokensFor(color: string, tokenValues: Record<string, string>, probe: HTMLElement): string[] {
  const target = parseThemeColor(color);
  if (!target) return [];
  return Object.entries(tokenValues)
    .filter(([, value]) => sameColor(parseThemeColor(resolveToRgb(value, probe)), target))
    .map(([name]) => name);
}

export function inspectElementColors(element: Element, doc: Document = document): InspectedColor[] {
  const probe = doc.createElement("span");
  probe.style.cssText = "position:fixed;left:-9999px;visibility:hidden";
  doc.body.appendChild(probe);
  try {
    const tokenValues = readTokenValues(doc.documentElement);
    const result: InspectedColor[] = [];
    let backgroundHost: Element | null = element;
    let background = "";
    while (backgroundHost) {
      const value = getComputedStyle(backgroundHost).backgroundColor;
      const parsed = parseThemeColor(value);
      if (parsed && parsed.a > 0.05) {
        background = value;
        break;
      }
      backgroundHost = backgroundHost.parentElement;
    }
    if (background) result.push({ role: "background", value: background, tokens: tokensFor(background, tokenValues, probe) });
    const style = getComputedStyle(element);
    result.push({ role: "text", value: style.color, tokens: tokensFor(style.color, tokenValues, probe) });
    if (parseFloat(style.borderTopWidth) > 0 || parseFloat(style.borderLeftWidth) > 0) {
      result.push({ role: "border", value: style.borderTopColor, tokens: tokensFor(style.borderTopColor, tokenValues, probe) });
    }
    return result;
  } finally {
    doc.body.removeChild(probe);
  }
}

/** The theme JSON with `tokenName` set to `value` for `appearance`, ready for the editor to edit. */
export function themeJsonWithToken(draftText: string, appearance: ThemeAppearance, tokenName: string, value: string): string {
  let theme: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(draftText);
    theme = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    theme = {};
  }
  const existing = typeof theme[appearance] === "object" && theme[appearance] !== null ? (theme[appearance] as Record<string, unknown>) : {};
  return JSON.stringify({ name: typeof theme.name === "string" && theme.name.trim() ? theme.name : "My theme", ...theme, [appearance]: { ...existing, [tokenName]: value } }, null, 2);
}

/** The editor draft as an exportable file body. */
export function exportThemeJson(draftText: string): string | null {
  try {
    return `${JSON.stringify(JSON.parse(draftText), null, 2)}\n`;
  } catch {
    return null;
  }
}
