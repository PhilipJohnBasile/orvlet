// Turns presentation mode (specs/app-ui-refresh-2026-10.md §1) on or off through the stored
// appearance preferences, applying it at once like Settings → Appearance does.
import { useCallback } from "react";
import { normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { useSettings } from "@/hooks/useSettingService.js";
import { applyAppearancePreferences, storeAppearancePreferences } from "@/lib/appearancePreferences.js";
import { usePresentationMode } from "@/lib/presentationMode.js";
import { logger } from "@/logger.js";

export function usePresentationModeSetting(): { active: boolean; set: (active: boolean) => void; toggle: () => void } {
  const { settings, update } = useSettings();
  const active = usePresentationMode();
  const set = useCallback(
    (next: boolean) => {
      const preferences = normalizeAppearancePreferences({
        ...normalizeAppearancePreferences(settings?.appearancePreferences),
        presentationMode: next ? "on" : "off",
      });
      storeAppearancePreferences(preferences);
      applyAppearancePreferences(preferences);
      void update({ appearancePreferences: preferences }).catch((error: unknown) =>
        logger.warn("[presentation-mode] could not save the setting", error),
      );
    },
    [settings?.appearancePreferences, update],
  );
  const toggle = useCallback(() => set(!active), [active, set]);
  return { active, set, toggle };
}
