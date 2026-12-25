// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Applies, mirrors and saves a change to this device's appearance preferences, the same way every appearance
// control does: normalize, show it now, then store it with the settings.
import {
  normalizeAppearancePreferences,
  stripThemeNotices,
  type AppearancePreferences,
} from "@orvlet/shared/appearance-preferences";
import { applyAppearancePreferences, storeAppearancePreferences } from "@/lib/appearancePreferences.js";
import { logger } from "@/logger.js";

export function patchAppearancePreferences(
  current: AppearancePreferences,
  patch: Partial<AppearancePreferences>,
  update: (settings: { appearancePreferences: AppearancePreferences }) => Promise<unknown>,
): AppearancePreferences {
  const stored = stripThemeNotices(normalizeAppearancePreferences({ ...current, ...patch }));
  storeAppearancePreferences(stored);
  applyAppearancePreferences(stored);
  void update({ appearancePreferences: stored }).catch((error: unknown) =>
    logger.warn("[appearance] could not save appearance preferences", error),
  );
  return stored;
}
