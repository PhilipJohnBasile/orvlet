import { useEffect, useRef, useState } from "react";
import {
  DEFAULT_APPEARANCE_PREFERENCES,
  normalizeAppearancePreferences,
} from "@orvlet/shared/appearance-preferences";
import { useSettings } from "@/hooks/useSettingService.js";
import {
  applyAppearancePreferences,
  readStoredAppearancePreferences,
  storeAppearancePreferences,
  watchSystemAppearance,
} from "@/lib/appearancePreferences.js";
import { captureStartupProjectKeys } from "@/lib/folderTrustMigration.js";
import { planNotificationPreferencesSeed } from "@/lib/notificationPreferencesSeed.js";
import { readLegacyTaskNotificationSoundPreference } from "@/lib/taskNotificationPreferences.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { localFonts } from "@/lib/localFonts.js";
import { logger } from "@/logger.js";

/**
 * Applies the appearance preferences to this window, seeds the notification preferences once from
 * the former sound switch (specs/settings-structure.md) and records the projects known at startup
 * for the folder trust migration. Settings are the source of truth;
 * localStorage only paints the first frame.
 */
export function usePersonalPreferencesSync(): void {
  const { settings, update } = useSettings();
  const fontLibrary = useOptionalPlatform()?.localFonts;
  useEffect(() => fontLibrary?.list ? localFonts.connect(fontLibrary, () => {
    logger.warn("[appearance] could not read the local font library");
  }) : undefined, [fontLibrary]);
  // First frame: apply the mirrored value before settings arrive.
  useState(() => {
    const stored = readStoredAppearancePreferences();
    if (stored && typeof document !== "undefined") applyAppearancePreferences(stored);
    return null;
  });

  const storedAppearance = settings?.appearancePreferences;
  useEffect(() => {
    if (!settings) return;
    const preferences =
      storedAppearance === undefined
        ? DEFAULT_APPEARANCE_PREFERENCES
        : normalizeAppearancePreferences(storedAppearance);
    storeAppearancePreferences(preferences);
    applyAppearancePreferences(preferences);
    return watchSystemAppearance(() => applyAppearancePreferences(preferences));
  }, [settings, storedAppearance]);

  const seededRef = useRef(false);
  const storedNotifications = settings?.notificationPreferences;
  useEffect(() => {
    if (!settings || seededRef.current) return;
    seededRef.current = true;
    // Existing projects for the one-time folder trust migration (specs/tool-approvals.md).
    captureStartupProjectKeys(settings);
    const seed = planNotificationPreferencesSeed({
      stored: storedNotifications,
      legacySoundEnabled: readLegacyTaskNotificationSoundPreference(),
    });
    if (seed) {
      void update({ notificationPreferences: seed }).catch((error: unknown) =>
        logger.warn("[notifications] could not seed notification preferences", error),
      );
    }
  }, [settings, storedNotifications, update]);
}
