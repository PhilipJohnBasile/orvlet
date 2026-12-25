import {
  normalizeSettingsPreferDimForSystemDark,
  normalizeSettingsThemePreference,
  type Theme,
  type ThemePreferenceSetting,
} from "@/useTheme.js";

/**
 * Reconciles the theme kept in localStorage (read before first paint) with `themePreference` in
 * settings, the durable copy. Settings win when they hold a choice; an explicit local choice made
 * before settings stored themes is copied into settings once; with neither, the app follows the system.
 */
export function planThemePreferenceSync(input: {
  settingsValue: unknown;
  storeTheme: Theme;
  hasLocalChoice: boolean;
}): { apply?: ThemePreferenceSetting; persist?: ThemePreferenceSetting } {
  const fromSettings = normalizeSettingsThemePreference(input.settingsValue);
  if (fromSettings) {
    return fromSettings === input.storeTheme ? {} : { apply: fromSettings };
  }
  if (input.hasLocalChoice) {
    const local = normalizeSettingsThemePreference(input.storeTheme);
    return local ? { persist: local } : {};
  }
  return {};
}

/**
 * Reconciles the localStorage mirror (`orvlet-prefer-dim-for-system-dark`) with
 * `preferDimForSystemDark` in settings. Settings win when defined; an explicit local-only value
 * is copied once; with neither, the default (`false`) stays unsaved.
 */
export function planPreferDimForSystemDarkSync(input: {
  settingsValue: unknown;
  storeValue: boolean;
  hasLocalChoice: boolean;
}): { apply?: boolean; persist?: boolean } {
  const fromSettings = normalizeSettingsPreferDimForSystemDark(input.settingsValue);
  if (fromSettings !== null) {
    return fromSettings === input.storeValue ? {} : { apply: fromSettings };
  }
  if (input.hasLocalChoice) {
    return { persist: input.storeValue };
  }
  return {};
}
