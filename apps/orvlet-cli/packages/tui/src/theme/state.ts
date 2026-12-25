import { DEFAULT_TUI_LOOK, DEFAULT_TUI_SEASONAL_THEME, type TuiLook, type TuiSeasonalTheme, type UiThemeMode, type UiThemePreference } from "@orvlet/contracts";
import { DEFAULT_TUI_THEME_MODE } from "./defaults.js";
import {
  resolveTuiLook,
  tuiFrameStyle,
  tuiLookChrome,
  tuiLookTokens,
  type ResolvedTuiLook,
  type TuiFrameStyle,
  type TuiColorDepth,
  type TuiLookChrome,
} from "./look.js";
import type { TuiThemeTokens } from "./types.js";

let activeThemeMode: UiThemeMode = DEFAULT_TUI_THEME_MODE;
/** Chrome variant owned by the syntax-theme selection (specs/tui.md): retro90 dresses classic chrome. */
let activeChromeTheme: "terminal" | "retro90" = "terminal";
/**
 * The running look (specs/tui-retro-look.md). The preferences controller owns the preference; this
 * is the render-time copy it writes, like the theme mode above.
 */
let activeLook: TuiLook = DEFAULT_TUI_LOOK;
/** The seasonal-theme preference's render-time copy (specs/tui-retro-look.md). Default off. */
let activeSeasonalTheme: TuiSeasonalTheme = DEFAULT_TUI_SEASONAL_THEME;
/** Resolved once per screen from the environment (specs/tui-retro-look.md, "Colour depth"). */
let activeColorDepth: TuiColorDepth = "truecolor";

export function activeTuiLook(mode: UiThemeMode = activeThemeMode): ResolvedTuiLook {
  return resolveTuiLook({
    look: activeLook,
    depth: activeColorDepth,
    mode,
    retro90SyntaxTheme: activeChromeTheme === "retro90",
    seasonalTheme: activeSeasonalTheme,
  });
}

export function activeTuiTheme(mode: UiThemeMode = activeThemeMode): TuiThemeTokens {
  return tuiLookTokens(activeTuiLook(mode));
}

export function activeTuiLookChrome(mode: UiThemeMode = activeThemeMode): TuiLookChrome {
  return tuiLookChrome(activeTuiLook(mode));
}

export function setActiveTuiLook(look: TuiLook): void {
  activeLook = look;
}

export function setActiveTuiSeasonalTheme(theme: TuiSeasonalTheme): void {
  activeSeasonalTheme = theme;
}

export function setActiveTuiColorDepth(depth: TuiColorDepth): void {
  activeColorDepth = depth;
}

export function setActiveTuiChromeTheme(theme: "terminal" | "retro90"): void {
  activeChromeTheme = theme;
}

/** The retro chrome (palette, framed banner) is drawn: the retro look, or classic with retro90. */
export function isRetro90ChromeActive(): boolean {
  return activeTuiLook().look === "retro";
}

export function getActiveTuiThemeMode(): UiThemeMode {
  return activeThemeMode;
}

export function setActiveTuiThemeMode(mode: UiThemeMode): void {
  activeThemeMode = mode;
}

export function resolveTuiThemeMode(
  preference: UiThemePreference | undefined,
  terminalThemeMode: UiThemeMode | null | undefined,
): UiThemeMode {
  if (preference === "dark" || preference === "light") return preference;
  return terminalThemeMode ?? DEFAULT_TUI_THEME_MODE;
}

export function isTuiThemeMode(value: unknown): value is UiThemeMode {
  return value === "dark" || value === "light";
}

/** Border props for a bordered panel in the running look (specs/tui-retro-look.md, "Frames"). */
export function activeTuiFrameStyle(fallback?: import("@mbears/opentui-core").BorderStyle): TuiFrameStyle {
  return tuiFrameStyle(activeTuiLook(), fallback);
}
