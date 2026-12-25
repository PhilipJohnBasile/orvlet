// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings > Appearance > Color theme: the optional automatic seasonal switch
// (specs/themes.md, "Seasonal and holiday themes"). Absent or off means the saved theme always
// applies; turning it on only lets the local date decide at apply time — it never rewrites
// `colorTheme` or `slotThemes`.
import type { AppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { SwitchRow } from "@/settings/SettingsFormRows.js";

export function SeasonalThemeRow({
  preferences,
  onSave,
}: {
  preferences: AppearancePreferences;
  onSave: (patch: Partial<AppearancePreferences>) => void;
}) {
  return (
    <SwitchRow
      label="Switch themes with the season"
      description="On: the seasonal or holiday theme for today's date replaces the theme you chose. Off: your chosen theme always applies."
      checked={preferences.autoSeasonalThemes === true}
      testId="settings-auto-seasonal-themes"
      onChange={(checked) => {
        // Explicit `undefined` clears the flag through writeAppearancePatch's shallow merge.
        onSave({ autoSeasonalThemes: checked ? true : undefined });
      }}
    />
  );
}
