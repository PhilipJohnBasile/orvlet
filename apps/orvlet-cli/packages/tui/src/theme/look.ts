// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// The TUI look (specs/tui-retro-look.md): colour-depth resolution, the retro/classic/plain chrome
// palettes per depth and mode, and the look's glyphs (frames, spinner, progress bar). Pure: no IO,
// no timers. All palettes and art are original.
import type { BorderCharacters, BorderStyle } from "@mbears/opentui-core";
import type { TuiLook, TuiSeasonalTheme, UiThemeMode } from "@orvlet/contracts";
import type { SeasonalThemeId } from "@orvlet/shared/seasonal-themes";
import { DARK_TUI_THEME, LIGHT_TUI_THEME, RETRO90_TUI_THEME } from "./defaults.js";
import {
  MONO_CHROME,
  MONO_DARK_TUI_THEME,
  MONO_LIGHT_TUI_THEME,
  RETRO_DARK_16_CHROME,
  RETRO_DARK_16_TUI_THEME,
  RETRO_DARK_256_CHROME,
  RETRO_DARK_CHROME,
  RETRO_LIGHT_16_CHROME,
  RETRO_LIGHT_16_TUI_THEME,
  RETRO_LIGHT_CHROME,
  RETRO_LIGHT_TUI_THEME,
  type TuiLookChrome,
} from "./look-palettes.js";
import { resolveSeasonalThemeId, seasonalTuiChrome, seasonalTuiTokens } from "./seasonal.js";
import type { TuiThemeTokens } from "./types.js";

export {
  MONO_DARK_TUI_THEME,
  MONO_LIGHT_TUI_THEME,
  RETRO_DARK_16_TUI_THEME,
  RETRO_LIGHT_16_TUI_THEME,
  RETRO_LIGHT_TUI_THEME,
  VGA,
  VGA_COLORS,
  type TuiLookChrome,
} from "./look-palettes.js";

export type TuiColorDepth = "truecolor" | "256" | "16" | "none";
export const TUI_COLOR_DEPTHS: readonly TuiColorDepth[] = ["truecolor", "256", "16", "none"];

/** The environment variables the look reads; the CLI forwards them in `terminalEnv`. */
export interface TuiLookEnv {
  TERM?: string;
  COLORTERM?: string;
  NO_COLOR?: string;
  ORVLET_TUI_COLORS?: string;
}

/** Colour depth, in the order of specs/tui-retro-look.md ("Colour depth"). */
export function resolveTuiColorDepth(env: TuiLookEnv | undefined, noColorFlag = false): TuiColorDepth {
  const term = env?.TERM?.trim().toLowerCase() ?? "";
  if (noColorFlag || (env?.NO_COLOR ?? "") !== "" || term === "dumb") return "none";
  const override = env?.ORVLET_TUI_COLORS?.trim().toLowerCase();
  if (override && (TUI_COLOR_DEPTHS as readonly string[]).includes(override)) return override as TuiColorDepth;
  const colorterm = env?.COLORTERM?.trim().toLowerCase();
  if (colorterm === "truecolor" || colorterm === "24bit") return "truecolor";
  if (term.includes("256color")) return "256";
  return "16";
}

/** The look as the renderer applies it: what each element should draw. */
export interface ResolvedTuiLook {
  /** The look actually drawn (classic with an explicit retro90 syntax theme draws retro). */
  look: TuiLook;
  depth: TuiColorDepth;
  mode: UiThemeMode;
  /** Colours are painted (false: terminal defaults only). */
  colored: boolean;
  ascii: boolean;
  /** Gradients and the CRT scanline tint (truecolor only). */
  scanlines: boolean;
  /** The seasonal or holiday palette drawn over the chrome (specs/tui-retro-look.md), when one is on. */
  seasonal?: SeasonalThemeId;
}

export function resolveTuiLook(input: {
  look: TuiLook;
  depth: TuiColorDepth;
  mode: UiThemeMode;
  retro90SyntaxTheme?: boolean;
  seasonalTheme?: TuiSeasonalTheme;
  /** The local date `auto` resolves against; defaults to now. */
  now?: Date;
}): ResolvedTuiLook {
  const look: TuiLook = input.look === "classic" && input.retro90SyntaxTheme ? "retro" : input.look;
  const colored = input.depth !== "none" && look !== "plain";
  // Only where full colour is drawn: never under NO_COLOR, plain or the 16-colour VGA palette.
  const seasonal =
    colored && input.depth !== "16" && input.seasonalTheme && input.seasonalTheme !== "off"
      ? resolveSeasonalThemeId(input.seasonalTheme, input.now ?? new Date())
      : undefined;
  return {
    ...(seasonal ? { seasonal } : {}),
    look,
    depth: input.depth,
    mode: input.mode,
    colored,
    ascii: look === "plain",
    scanlines: colored && look === "retro" && input.depth === "truecolor",
  };
}

/** Chrome tokens for a resolved look. Returns shared constant objects (stable identity). */
export function tuiLookTokens(resolved: ResolvedTuiLook): TuiThemeTokens {
  const base = baseLookTokens(resolved);
  return resolved.seasonal ? seasonalTuiTokens(base, resolved.seasonal) : base;
}

function baseLookTokens(resolved: ResolvedTuiLook): TuiThemeTokens {
  const light = resolved.mode === "light";
  if (!resolved.colored) return light ? MONO_LIGHT_TUI_THEME : MONO_DARK_TUI_THEME;
  if (resolved.look === "retro") {
    if (resolved.depth === "16") return light ? RETRO_LIGHT_16_TUI_THEME : RETRO_DARK_16_TUI_THEME;
    return light ? RETRO_LIGHT_TUI_THEME : RETRO90_TUI_THEME;
  }
  return light ? LIGHT_TUI_THEME : DARK_TUI_THEME;
}

export function tuiLookChrome(resolved: ResolvedTuiLook): TuiLookChrome {
  const base = baseLookChrome(resolved);
  return resolved.seasonal ? seasonalTuiChrome(base, resolved.seasonal, resolved.mode) : base;
}

function baseLookChrome(resolved: ResolvedTuiLook): TuiLookChrome {
  if (!resolved.colored) return MONO_CHROME;
  const light = resolved.mode === "light";
  if (resolved.depth === "16") return light ? RETRO_LIGHT_16_CHROME : RETRO_DARK_16_CHROME;
  if (light) return RETRO_LIGHT_CHROME;
  return resolved.depth === "256" ? RETRO_DARK_256_CHROME : RETRO_DARK_CHROME;
}

// ── Glyphs ────────────────────────────────────────────────────────────────────────────────────────

export const ASCII_BORDER_CHARS: BorderCharacters = {
  topLeft: "+",
  topRight: "+",
  bottomLeft: "+",
  bottomRight: "+",
  horizontal: "-",
  vertical: "|",
  topT: "+",
  bottomT: "+",
  leftT: "+",
  rightT: "+",
  cross: "+",
};

export interface TuiFrameStyle {
  borderStyle?: BorderStyle;
  customBorderChars?: BorderCharacters;
}

/**
 * Border props for a bordered panel. `fallback` is the style the panel used before looks existed,
 * which the classic look keeps unchanged.
 */
export function tuiFrameStyle(resolved: ResolvedTuiLook, fallback?: BorderStyle): TuiFrameStyle {
  if (resolved.ascii) return { borderStyle: "single", customBorderChars: ASCII_BORDER_CHARS };
  if (resolved.look === "retro") return { borderStyle: "double" };
  return fallback ? { borderStyle: fallback } : {};
}

/** A panel title in the look's border decoration: `╡ Build ╞` in retro. */
export function tuiFrameTitle(resolved: ResolvedTuiLook, title: string): string {
  const text = title.trim();
  if (!text) return title;
  if (resolved.look === "retro" && !resolved.ascii) return `╡ ${text} ╞`;
  if (resolved.ascii) return `[ ${text} ]`;
  return title;
}

const RETRO_SPINNER_TRACK = 6;
const RETRO_SPINNER_TRAIL = ["█", "▓", "▒", "░"] as const;

function retroSpinnerFrames(): string[] {
  const positions = [
    ...Array.from({ length: RETRO_SPINNER_TRACK }, (_, index) => ({ head: index, direction: 1 })),
    ...Array.from({ length: RETRO_SPINNER_TRACK - 2 }, (_, index) => ({ head: RETRO_SPINNER_TRACK - 2 - index, direction: -1 })),
  ];
  return positions.map(({ head, direction }) => {
    const cells = Array.from({ length: RETRO_SPINNER_TRACK }, () => " ");
    RETRO_SPINNER_TRAIL.forEach((glyph, offset) => {
      const position = head - offset * direction;
      if (position >= 0 && position < RETRO_SPINNER_TRACK) cells[position] = glyph;
    });
    return `▕${cells.join("")}▏`;
  });
}

export const RETRO_SPINNER_FRAMES: readonly string[] = retroSpinnerFrames();
export const ASCII_SPINNER_FRAMES: readonly string[] = ["|", "/", "-", "\\"];
export const CLASSIC_SPINNER_FRAMES: readonly string[] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function tuiSpinnerFrames(resolved: ResolvedTuiLook): readonly string[] {
  if (resolved.ascii) return ASCII_SPINNER_FRAMES;
  return resolved.look === "retro" ? RETRO_SPINNER_FRAMES : CLASSIC_SPINNER_FRAMES;
}

export const TUI_PROGRESS_CELLS = 10;

/** A context-usage bar, or undefined for the classic look (which keeps the bare percentage). */
export function tuiProgressBar(resolved: ResolvedTuiLook, fraction: number): string | undefined {
  if (resolved.look === "classic") return undefined;
  const clamped = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  const filled = Math.round(clamped * TUI_PROGRESS_CELLS);
  const percent = `${Math.round(clamped * 100)}%`;
  if (resolved.ascii) return `[${"#".repeat(filled)}${"-".repeat(TUI_PROGRESS_CELLS - filled)}] ${percent}`;
  return `▕${"█".repeat(filled)}${"░".repeat(TUI_PROGRESS_CELLS - filled)}▏ ${percent}`;
}

/** WCAG relative-luminance contrast ratio of two `#rrggbb` colours. */
export function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((offset) => {
      const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
      return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
  };
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
