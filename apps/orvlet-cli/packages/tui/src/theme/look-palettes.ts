// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// The look's palettes (specs/tui-retro-look.md): retro light, the VGA-only 16-colour variants, the
// terminal-default (mono) tokens and the retro status-bar/banner chrome. Pure constants.
import { RGBA, type ColorInput } from "@mbears/opentui-core";
import type { UiThemeMode } from "@orvlet/contracts";
import { DARK_TUI_THEME, LIGHT_TUI_THEME, RETRO90_TUI_THEME } from "./defaults.js";
import type { TuiThemeTokens } from "./types.js";

/** The sixteen classic VGA text-mode colours: the only colours the 16-colour palettes use. */
export const VGA = {
  black: "#000000",
  red: "#aa0000",
  green: "#00aa00",
  brown: "#aa5500",
  blue: "#0000aa",
  magenta: "#aa00aa",
  cyan: "#00aaaa",
  lightGray: "#aaaaaa",
  darkGray: "#555555",
  lightRed: "#ff5555",
  lightGreen: "#55ff55",
  yellow: "#ffff55",
  lightBlue: "#5555ff",
  lightMagenta: "#ff55ff",
  lightCyan: "#55ffff",
  white: "#ffffff",
} as const;
export const VGA_COLORS: readonly string[] = Object.values(VGA);

type ColorKey = Exclude<keyof TuiThemeTokens, "mode" | "thinkingOpacity">;

function tokens(mode: UiThemeMode, base: TuiThemeTokens, overrides: Partial<TuiThemeTokens>): TuiThemeTokens {
  return { ...base, ...overrides, mode };
}

/** Retro light: a 90's gray "desktop" with black text and navy/teal accents. */
export const RETRO_LIGHT_TUI_THEME: TuiThemeTokens = tokens("light", LIGHT_TUI_THEME, {
  primary: "#000080",
  secondary: "#800080",
  accent: "#800080",
  error: "#a00000",
  warning: "#6b3a00",
  success: "#005f00",
  info: "#000080",
  text: "#000000",
  textMuted: "#3a3a3a",
  selectedListItemText: "#000000",
  background: "#c0c0c0",
  backgroundPanel: "#d4d0c8",
  backgroundElement: "#b4b4b4",
  backgroundMenu: "#d4d0c8",
  backgroundMessageUser: "#a9b8d8",
  border: "#000080",
  borderActive: "#007070",
  borderSubtle: "#808080",
  diffAdded: "#004d00",
  diffRemoved: "#8b0000",
  diffContext: "#000000",
  diffHunkHeader: "#000080",
  diffHighlightAdded: "#003300",
  diffHighlightRemoved: "#5c0000",
  diffAddedBg: "#bfe3bf",
  diffRemovedBg: "#ebc4c4",
  diffContextBg: "#c0c0c0",
  diffLineNumber: "#3a3a3a",
  diffAddedLineNumberBg: "#a6d4a6",
  diffRemovedLineNumberBg: "#dba8a8",
  markdownText: "#000000",
  markdownHeading: "#000080",
  markdownLink: "#000080",
  markdownLinkText: "#005f00",
  markdownCode: "#5c005c",
  markdownBlockQuote: "#6b3a00",
  markdownEmph: "#5c005c",
  markdownStrong: "#000000",
  markdownHorizontalRule: "#000080",
  markdownListItem: "#000080",
  markdownListEnumeration: "#000080",
  markdownImage: "#800080",
  markdownImageText: "#005f00",
  markdownCodeBlock: "#5c005c",
  syntaxComment: "#3a3a3a",
  syntaxKeyword: "#000080",
  syntaxFunction: "#5c005c",
  syntaxVariable: "#000000",
  syntaxString: "#004d00",
  syntaxNumber: "#6b3a00",
  syntaxType: "#004d4d",
  syntaxOperator: "#000000",
  syntaxPunctuation: "#000000",
});

/** Retro dark, 16 colours: DOS text mode on black. */
export const RETRO_DARK_16_TUI_THEME: TuiThemeTokens = tokens("dark", RETRO90_TUI_THEME, {
  primary: VGA.lightCyan,
  secondary: VGA.lightMagenta,
  accent: VGA.lightMagenta,
  error: VGA.lightRed,
  warning: VGA.yellow,
  success: VGA.lightGreen,
  info: VGA.lightCyan,
  text: VGA.white,
  textMuted: VGA.lightGray,
  selectedListItemText: VGA.white,
  background: VGA.black,
  backgroundPanel: VGA.black,
  backgroundElement: VGA.blue,
  backgroundMenu: VGA.black,
  backgroundMessageUser: VGA.blue,
  border: VGA.lightMagenta,
  borderActive: VGA.lightCyan,
  borderSubtle: VGA.darkGray,
  diffAdded: VGA.lightGreen,
  diffRemoved: VGA.lightRed,
  diffContext: VGA.lightGray,
  diffHunkHeader: VGA.lightCyan,
  diffHighlightAdded: VGA.lightGreen,
  diffHighlightRemoved: VGA.lightRed,
  diffAddedBg: VGA.black,
  diffRemovedBg: VGA.black,
  diffContextBg: VGA.black,
  diffLineNumber: VGA.lightGray,
  diffAddedLineNumberBg: VGA.black,
  diffRemovedLineNumberBg: VGA.black,
  markdownText: VGA.white,
  markdownHeading: VGA.yellow,
  markdownLink: VGA.lightCyan,
  markdownLinkText: VGA.lightGreen,
  markdownCode: VGA.lightGreen,
  markdownBlockQuote: VGA.yellow,
  markdownEmph: VGA.lightMagenta,
  markdownStrong: VGA.white,
  markdownHorizontalRule: VGA.lightMagenta,
  markdownListItem: VGA.lightCyan,
  markdownListEnumeration: VGA.lightCyan,
  markdownImage: VGA.lightMagenta,
  markdownImageText: VGA.lightGreen,
  markdownCodeBlock: VGA.lightGreen,
  syntaxComment: VGA.lightGray,
  syntaxKeyword: VGA.lightMagenta,
  syntaxFunction: VGA.lightCyan,
  syntaxVariable: VGA.white,
  syntaxString: VGA.yellow,
  syntaxNumber: VGA.brown,
  syntaxType: VGA.lightGreen,
  syntaxOperator: VGA.white,
  syntaxPunctuation: VGA.lightGray,
});

/** Retro light, 16 colours: black on VGA light gray, white panels. */
export const RETRO_LIGHT_16_TUI_THEME: TuiThemeTokens = tokens("light", RETRO_LIGHT_TUI_THEME, {
  primary: VGA.blue,
  secondary: VGA.magenta,
  accent: VGA.magenta,
  error: VGA.red,
  warning: VGA.brown,
  success: VGA.green,
  info: VGA.blue,
  text: VGA.black,
  textMuted: VGA.blue,
  selectedListItemText: VGA.black,
  background: VGA.lightGray,
  backgroundPanel: VGA.white,
  backgroundElement: VGA.lightGray,
  backgroundMenu: VGA.white,
  backgroundMessageUser: VGA.white,
  border: VGA.blue,
  borderActive: VGA.cyan,
  borderSubtle: VGA.darkGray,
  diffAdded: VGA.green,
  diffRemoved: VGA.red,
  diffContext: VGA.black,
  diffHunkHeader: VGA.blue,
  diffHighlightAdded: VGA.green,
  diffHighlightRemoved: VGA.red,
  diffAddedBg: VGA.white,
  diffRemovedBg: VGA.white,
  diffContextBg: VGA.white,
  diffLineNumber: VGA.blue,
  diffAddedLineNumberBg: VGA.white,
  diffRemovedLineNumberBg: VGA.white,
  markdownText: VGA.black,
  markdownHeading: VGA.blue,
  markdownLink: VGA.blue,
  markdownLinkText: VGA.green,
  markdownCode: VGA.magenta,
  markdownBlockQuote: VGA.brown,
  markdownEmph: VGA.magenta,
  markdownStrong: VGA.black,
  markdownHorizontalRule: VGA.blue,
  markdownListItem: VGA.blue,
  markdownListEnumeration: VGA.blue,
  markdownImage: VGA.magenta,
  markdownImageText: VGA.green,
  markdownCodeBlock: VGA.magenta,
  syntaxComment: VGA.darkGray,
  syntaxKeyword: VGA.blue,
  syntaxFunction: VGA.magenta,
  syntaxVariable: VGA.black,
  syntaxString: VGA.green,
  syntaxNumber: VGA.brown,
  syntaxType: VGA.cyan,
  syntaxOperator: VGA.black,
  syntaxPunctuation: VGA.black,
});

const BACKGROUND_KEYS = new Set<ColorKey>([
  "background",
  "backgroundPanel",
  "backgroundElement",
  "backgroundMenu",
  "backgroundMessageUser",
  "diffAddedBg",
  "diffRemovedBg",
  "diffContextBg",
  "diffAddedLineNumberBg",
  "diffRemovedLineNumberBg",
]);

/** Terminal default colours only (SGR 39/49): `none` depth and the plain look. */
function monoTheme(mode: UiThemeMode): TuiThemeTokens {
  const fg = RGBA.defaultForeground();
  const bg = RGBA.defaultBackground();
  const base = mode === "light" ? LIGHT_TUI_THEME : DARK_TUI_THEME;
  const result: Record<string, unknown> = { mode, thinkingOpacity: base.thinkingOpacity };
  for (const key of Object.keys(base) as (keyof TuiThemeTokens)[]) {
    if (key === "mode" || key === "thinkingOpacity") continue;
    result[key] = BACKGROUND_KEYS.has(key) ? bg : fg;
  }
  return result as TuiThemeTokens;
}

export const MONO_DARK_TUI_THEME: TuiThemeTokens = monoTheme("dark");
export const MONO_LIGHT_TUI_THEME: TuiThemeTokens = monoTheme("light");

/** Extra chrome colours the retro look uses: the status bar and banner. */
export interface TuiLookChrome {
  statusBarBackground: ColorInput;
  statusBarText: ColorInput;
  statusBarAccent: ColorInput;
  statusBarWarning: ColorInput;
  statusBarMuted: ColorInput;
  /** Banner row colours, top to bottom (one per logo row). */
  bannerRows: readonly ColorInput[];
  bannerFrame: ColorInput;
  bannerShadow: ColorInput;
  bannerTagline: ColorInput;
  /** Block-shade rule colours, one per glyph of `░▒▓█▓▒░`. */
  bannerRule: readonly ColorInput[];
}

function hexGradient(from: string, to: string, steps: number): string[] {
  const parse = (hex: string) => [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
  const a = parse(from);
  const b = parse(to);
  return Array.from({ length: steps }, (_, index) => {
    const t = steps === 1 ? 0 : index / (steps - 1);
    return `#${a.map((channel, i) => Math.round(channel + ((b[i] ?? 0) - channel) * t).toString(16).padStart(2, "0")).join("")}`;
  });
}

const BANNER_ROWS = 6;
export const RETRO_DARK_CHROME: TuiLookChrome = {
  statusBarBackground: "#0000aa",
  statusBarText: "#ffffff",
  statusBarAccent: "#55ffff",
  statusBarWarning: "#ffff55",
  statusBarMuted: "#c8c8ff",
  bannerRows: hexGradient("#ff2fb3", "#00e5ff", BANNER_ROWS),
  bannerFrame: "#8f6bff",
  bannerShadow: "#3b1a7a",
  bannerTagline: "#ffe600",
  bannerRule: ["#3b1a7a", "#6a2fa8", "#c02fc0", "#ff2fb3", "#c02fc0", "#6a2fa8", "#3b1a7a"],
};
// 256 colours: stops are exact xterm-256 cube colours, so the gradient steps cleanly.
export const RETRO_DARK_256_CHROME: TuiLookChrome = {
  ...RETRO_DARK_CHROME,
  statusBarBackground: "#0000af",
  bannerRows: ["#ff00af", "#d700d7", "#af00ff", "#5f87ff", "#00afff", "#00d7ff"],
  bannerFrame: "#875fff",
  bannerShadow: "#5f0087",
  bannerTagline: "#ffd700",
  bannerRule: ["#5f0087", "#8700af", "#af00d7", "#ff00af", "#af00d7", "#8700af", "#5f0087"],
};
export const RETRO_DARK_16_CHROME: TuiLookChrome = {
  statusBarBackground: VGA.blue,
  statusBarText: VGA.white,
  statusBarAccent: VGA.lightCyan,
  statusBarWarning: VGA.yellow,
  statusBarMuted: VGA.lightGray,
  bannerRows: [VGA.lightMagenta, VGA.lightCyan, VGA.lightMagenta, VGA.lightCyan, VGA.lightMagenta, VGA.lightCyan],
  bannerFrame: VGA.magenta,
  bannerShadow: VGA.darkGray,
  bannerTagline: VGA.yellow,
  bannerRule: [VGA.darkGray, VGA.magenta, VGA.lightMagenta, VGA.white, VGA.lightMagenta, VGA.magenta, VGA.darkGray],
};
export const RETRO_LIGHT_CHROME: TuiLookChrome = {
  statusBarBackground: "#0000aa",
  statusBarText: "#ffffff",
  statusBarAccent: "#55ffff",
  statusBarWarning: "#ffff55",
  statusBarMuted: "#c8c8ff",
  bannerRows: hexGradient("#000080", "#007070", BANNER_ROWS),
  bannerFrame: "#000080",
  bannerShadow: "#808080",
  bannerTagline: "#800080",
  bannerRule: ["#808080", "#606080", "#404090", "#000080", "#404090", "#606080", "#808080"],
};
export const RETRO_LIGHT_16_CHROME: TuiLookChrome = {
  statusBarBackground: VGA.blue,
  statusBarText: VGA.white,
  statusBarAccent: VGA.lightCyan,
  statusBarWarning: VGA.yellow,
  statusBarMuted: VGA.lightGray,
  bannerRows: [VGA.blue, VGA.magenta, VGA.blue, VGA.magenta, VGA.blue, VGA.magenta],
  bannerFrame: VGA.blue,
  bannerShadow: VGA.darkGray,
  bannerTagline: VGA.magenta,
  bannerRule: [VGA.darkGray, VGA.blue, VGA.blue, VGA.black, VGA.blue, VGA.blue, VGA.darkGray],
};
function monoChrome(): TuiLookChrome {
  const fg = RGBA.defaultForeground();
  const bg = RGBA.defaultBackground();
  return {
    statusBarBackground: bg,
    statusBarText: fg,
    statusBarAccent: fg,
    statusBarWarning: fg,
    statusBarMuted: fg,
    bannerRows: Array.from({ length: BANNER_ROWS }, () => fg),
    bannerFrame: fg,
    bannerShadow: fg,
    bannerTagline: fg,
    bannerRule: Array.from({ length: 7 }, () => fg),
  };
}
export const MONO_CHROME = monoChrome();

