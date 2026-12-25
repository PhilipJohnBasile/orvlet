// The window's answers to `theme.*` (specs/project-theme-cli.md): pure transitions over the saved
// appearance preferences. The caller applies and saves them, and rolls back when the save fails.
import { COLOR_THEME_IDS } from "@orvlet/shared/color-themes";
import {
  DEFAULT_APPEARANCE_PREFERENCES,
  normalizeAppearancePreferences,
  type AppearancePreferences,
} from "@orvlet/shared/appearance-preferences";
import type { McpBridgeParams } from "@orvlet/shared";

export function themeState(preferences: AppearancePreferences) {
  return {
    colorTheme: preferences.colorTheme,
    ...(preferences.customTheme ? { customThemeName: preferences.customTheme.name } : {}),
    slotOverrides: Object.keys(preferences.slotThemes ?? {}).length > 0,
  };
}

export function themeRead(preferences: AppearancePreferences) {
  return {
    ...themeState(preferences),
    available: COLOR_THEME_IDS.filter((id) => id !== "custom" || preferences.customTheme !== undefined),
  };
}

export function themeAfterSet(saved: unknown, params: McpBridgeParams<"theme.set">): AppearancePreferences {
  const preferences = normalizeAppearancePreferences(saved);
  if (params.custom) return { ...preferences, colorTheme: "custom", customTheme: params.custom };
  return { ...preferences, colorTheme: params.builtIn as AppearancePreferences["colorTheme"] };
}

/** Back to the default theme; an installed custom theme stays installed, only unselected. */
export function themeAfterClear(saved: unknown): AppearancePreferences {
  return { ...normalizeAppearancePreferences(saved), colorTheme: DEFAULT_APPEARANCE_PREFERENCES.colorTheme };
}
