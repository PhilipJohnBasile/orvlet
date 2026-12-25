// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Seasonal and holiday chrome (specs/tui-retro-look.md, "Seasonal and holiday themes"): resolve
// the preference to a theme id and recolour the chrome tokens of the retro and classic looks
// with the shared palette. Pure: no IO, no timers — the caller passes the render-time local
// date. Applied only where full colour is drawn (never under NO_COLOR, the plain look or a
// 16-colour terminal, see look.ts); behaviour, layout, glyphs and animation are untouched, so
// reduced motion and NO_COLOR keep working exactly as before.
import type { TuiSeasonalTheme, UiThemeMode } from "@orvlet/contracts";
import { SEASONAL_TUI_PALETTES } from "@orvlet/shared/seasonal-palettes";
import { seasonalThemeForDate, type SeasonalThemeId } from "@orvlet/shared/seasonal-themes";
import type { TuiLookChrome } from "./look-palettes.js";
import type { TuiThemeTokens } from "./types.js";

/** The banner's logo rows (see look-palettes.ts, which draws six). */
const BANNER_ROWS = 6;

/** `auto` follows the local date; any other value (never `off`) is the manual choice. */
export function resolveSeasonalThemeId(
  preference: Exclude<TuiSeasonalTheme, "off">,
  now: Date,
): SeasonalThemeId {
  return preference === "auto" ? seasonalThemeForDate(now) : preference;
}

/** The palette for a theme id in the terminal's light or dark mode. */
function palette(id: SeasonalThemeId, mode: UiThemeMode) {
  return SEASONAL_TUI_PALETTES[id][mode === "light" ? "light" : "dark"];
}

/**
 * The base look's chrome tokens recoloured with the seasonal palette: backgrounds, text and the
 * accent/status colours. Content tokens (diffs, markdown, syntax) stay with the look, and
 * `mode` and `thinkingOpacity` are never changed.
 */
export function seasonalTuiTokens(base: TuiThemeTokens, id: SeasonalThemeId): TuiThemeTokens {
  const colors = palette(id, base.mode);
  return {
    ...base,
    background: colors.background,
    backgroundPanel: colors.backgroundPanel,
    backgroundElement: colors.backgroundElement,
    backgroundMenu: colors.backgroundPanel,
    backgroundMessageUser: colors.backgroundMessageUser,
    text: colors.text,
    textMuted: colors.textMuted,
    selectedListItemText: colors.text,
    primary: colors.primary,
    secondary: colors.accent,
    accent: colors.accent,
    info: colors.primary,
    error: colors.error,
    warning: colors.warning,
    success: colors.success,
    border: colors.border,
    borderActive: colors.accent,
    borderSubtle: colors.border,
  };
}

/** A `#rrggbb` linear gradient of `steps` colours from `from` to `to` (both hex). */
function gradient(from: string, to: string, steps: number): string[] {
  const channels = (hex: string) => [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
  const start = channels(from);
  const end = channels(to);
  return Array.from({ length: steps }, (_, index) => {
    const t = steps === 1 ? 0 : index / (steps - 1);
    return `#${start
      .map((channel, i) => Math.round(channel + ((end[i] ?? 0) - channel) * t).toString(16).padStart(2, "0"))
      .join("")}`;
  });
}

/** The rule strip `░▒▓█▓▒░`: `shadow` rising to `bright` in the middle and back. */
function symmetricGradient(shadow: string, bright: string): string[] {
  const half = gradient(shadow, bright, 4);
  return [half[0]!, half[1]!, half[2]!, half[3]!, half[2]!, half[1]!, half[0]!];
}

/**
 * The status bar and splash banner recoloured with the seasonal palette for `mode` (the
 * built-in looks recolour the same two areas); the rest of the base chrome stays as it is.
 */
export function seasonalTuiChrome(
  base: TuiLookChrome,
  id: SeasonalThemeId,
  mode: UiThemeMode,
): TuiLookChrome {
  const theme = SEASONAL_TUI_PALETTES[id];
  const banner = mode === "light" ? theme.bannerLight : theme.bannerDark;
  return {
    ...base,
    statusBarBackground: theme.status.background,
    statusBarText: theme.status.text,
    statusBarAccent: theme.status.accent,
    statusBarWarning: theme.status.warning,
    statusBarMuted: theme.status.muted,
    bannerRows: gradient(banner.bannerA, banner.bannerB, BANNER_ROWS),
    bannerFrame: banner.frame,
    bannerShadow: banner.shadow,
    bannerTagline: banner.tagline,
    bannerRule: symmetricGradient(banner.shadow, banner.bannerB),
  };
}
