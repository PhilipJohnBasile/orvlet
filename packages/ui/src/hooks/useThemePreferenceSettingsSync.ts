import { useEffect, useRef } from "react";
import { readSafeLocalStorage } from "@/lib/browserEnvironment.js";
import {
  planPreferDimForSystemDarkSync,
  planThemePreferenceSync,
} from "@/lib/themePreferenceSync.js";
import { logger } from "@/logger.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletStore } from "@/store/StoreProvider.js";
import {
  hasStoredPreferDimForSystemDark,
  normalizeSettingsPreferDimForSystemDark,
  normalizeSettingsThemePreference,
  type ThemePreferenceSetting,
} from "@/useTheme.js";

/** Keeps the appearance choice (`themePreference` and `preferDimForSystemDark`) in settings as well as localStorage. */
export function useThemePreferenceSettingsSync() {
  const { settings, update } = useSettings();
  const theme = useOrvletStore((state) => state.theme);
  const setTheme = useOrvletStore((state) => state.setTheme);
  const preferDimForSystemDark = useOrvletStore((state) => state.preferDimForSystemDark);
  const setPreferDimForSystemDark = useOrvletStore((state) => state.setPreferDimForSystemDark);

  const hasLocalChoiceRef = useRef(readSafeLocalStorage("orvlet-theme") !== null);
  const hasLocalPreferDimChoiceRef = useRef(hasStoredPreferDimForSystemDark());
  const reconciledRef = useRef(false);
  // Theme value the settings copy already reflects (or deliberately does not, when following the system).
  const syncedThemeRef = useRef<string | null>(null);
  const syncedPreferDimRef = useRef<boolean | null>(null);
  const lastSettingsPreferDimRef = useRef<boolean | null>(null);
  // The boot value the first snapshot replaced, until the applied value renders. Until then `theme`
  // below still holds it, and it is not a choice to save: the stored theme wins and nothing else is
  // written (specs/settings-structure.md, Theme).
  const replacedBootThemeRef = useRef<string | null>(null);
  const replacedBootPreferDimRef = useRef<boolean | null>(null);
  const settingsTheme = settings?.themePreference;
  const settingsPreferDim = settings?.preferDimForSystemDark;

  // First settings snapshot: settings win; an older explicit local choice is copied once.
  useEffect(() => {
    if (!settings || reconciledRef.current) return;
    reconciledRef.current = true;
    const plan = planThemePreferenceSync({
      settingsValue: settingsTheme,
      storeTheme: theme,
      hasLocalChoice: hasLocalChoiceRef.current,
    });
    const preferDimPlan = planPreferDimForSystemDarkSync({
      settingsValue: settingsPreferDim,
      storeValue: preferDimForSystemDark,
      hasLocalChoice: hasLocalPreferDimChoiceRef.current,
    });
    syncedThemeRef.current = plan.apply ?? theme;
    syncedPreferDimRef.current = preferDimPlan.apply ?? preferDimForSystemDark;
    lastSettingsPreferDimRef.current = normalizeSettingsPreferDimForSystemDark(settingsPreferDim);
    if (plan.apply) {
      replacedBootThemeRef.current = theme;
      setTheme(plan.apply);
    }
    if (preferDimPlan.apply !== undefined) {
      replacedBootPreferDimRef.current = preferDimForSystemDark;
      setPreferDimForSystemDark(preferDimPlan.apply);
    }
    const patch: {
      themePreference?: ThemePreferenceSetting;
      preferDimForSystemDark?: boolean;
    } = {};
    if (plan.persist) patch.themePreference = plan.persist;
    if (preferDimPlan.persist !== undefined) patch.preferDimForSystemDark = preferDimPlan.persist;
    if (Object.keys(patch).length > 0) {
      void update(patch).catch((error: unknown) =>
        logger.warn("[theme] could not save the appearance choice", error),
      );
    }
  }, [
    preferDimForSystemDark,
    setPreferDimForSystemDark,
    setTheme,
    settings,
    settingsPreferDim,
    settingsTheme,
    theme,
    update,
  ]);

  // Reflect external settings changes to `preferDimForSystemDark` (e.g. Command Center settings search).
  useEffect(() => {
    if (!reconciledRef.current || !settings) return;
    const nextFromSettings = normalizeSettingsPreferDimForSystemDark(settingsPreferDim);
    if (nextFromSettings === lastSettingsPreferDimRef.current) return;
    lastSettingsPreferDimRef.current = nextFromSettings;
    if (nextFromSettings !== null && nextFromSettings !== preferDimForSystemDark) {
      syncedPreferDimRef.current = nextFromSettings;
      replacedBootPreferDimRef.current = preferDimForSystemDark;
      setPreferDimForSystemDark(nextFromSettings);
    }
  }, [preferDimForSystemDark, setPreferDimForSystemDark, settings, settingsPreferDim]);

  // Later changes (Appearance, theme shortcut, another window) are saved to settings.
  useEffect(() => {
    if (!reconciledRef.current || !settings) return;
    if (replacedBootThemeRef.current !== null) {
      // Same commit as the first snapshot (or a repeated effect run): the applied value has not rendered.
      if (theme === replacedBootThemeRef.current) return;
      replacedBootThemeRef.current = null;
    }
    // Only a change after reconciliation is a choice to save; the untouched default stays unsaved.
    if (theme === syncedThemeRef.current) return;
    syncedThemeRef.current = theme;
    const next = normalizeSettingsThemePreference(theme);
    if (!next || next === settingsTheme) return;
    void update({ themePreference: next }).catch((error: unknown) =>
      logger.warn("[theme] could not save the appearance choice", error),
    );
  }, [settings, settingsTheme, theme, update]);

  useEffect(() => {
    if (!reconciledRef.current || !settings) return;
    if (replacedBootPreferDimRef.current !== null) {
      if (preferDimForSystemDark === replacedBootPreferDimRef.current) return;
      replacedBootPreferDimRef.current = null;
    }
    if (preferDimForSystemDark === syncedPreferDimRef.current) return;
    syncedPreferDimRef.current = preferDimForSystemDark;
    lastSettingsPreferDimRef.current = preferDimForSystemDark;
    if (preferDimForSystemDark === settingsPreferDim) return;
    void update({ preferDimForSystemDark }).catch((error: unknown) =>
      logger.warn("[theme] could not save the system dark dim preference", error),
    );
  }, [preferDimForSystemDark, settings, settingsPreferDim, update]);
}
