// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings > Appearance > Color theme: an optional theme for each slot, appearance (light, dark) x
// contrast level (default, high) (specs/themes.md, "Theme slots").
import { TriangleAlert } from "lucide-react";
import {
  THEME_SLOT_KEYS,
  type AppearancePreferences,
  type ThemeSlotKey,
} from "@orvlet/shared/appearance-preferences";
import { colorThemeName, type ColorThemeId, type UserColorTheme } from "@orvlet/shared/color-themes";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export const SLOT_SAME = "__same__";
export const SLOT_LABELS: Record<ThemeSlotKey, string> = {
  "light-default": "light, default contrast",
  "light-high": "light, high contrast",
  "dim-default": "dim, default contrast",
  "dim-high": "dim, high contrast",
  "dark-default": "dark, default contrast",
  "dark-high": "dark, high contrast",
};

export function themeLabel(id: ColorThemeId, custom: UserColorTheme | undefined): string {
  if (id === "custom") return custom ? `Custom: ${custom.name}` : "Custom";
  return colorThemeName(id);
}

export function ThemeSlotRows({
  themes,
  preferences,
  onSave,
}: {
  themes: readonly ColorThemeId[];
  preferences: AppearancePreferences;
  onSave: (patch: Partial<AppearancePreferences>) => void;
}) {
  const { customTheme, slotThemes } = preferences;
  const change = (key: ThemeSlotKey, value: string) => {
    const next = { ...slotThemes };
    if (value === SLOT_SAME) delete next[key];
    else next[key] = value as ColorThemeId;
    // Explicit `undefined` clears the last slot entry through writeAppearancePatch's shallow merge.
    onSave({ slotThemes: Object.keys(next).length > 0 ? next : undefined });
  };
  return (
    <>
      {THEME_SLOT_KEYS.filter((key) => preferences.unavailableSlotThemes?.[key]).map((key) => (
        <p key={key} className="flex items-center gap-1.5 text-ui-sm text-warning" role="alert" data-testid={`settings-theme-unavailable-${key}`}>
          <TriangleAlert className="size-3.5 shrink-0" />
          {`The saved ${SLOT_LABELS[key]} theme "${preferences.unavailableSlotThemes?.[key]}" is not available in this version, so ${themeLabel(preferences.colorTheme, customTheme)} is used there. Choose a theme to replace it.`}
        </p>
      ))}
      {THEME_SLOT_KEYS.map((key) => (
        <SettingsRow
          key={key}
          label={`Theme for ${SLOT_LABELS[key]}`}
          description={
            key === "light-default"
              ? "Optional. Use a different theme when the appearance and contrast level match this slot; otherwise the theme above is used."
              : undefined
          }
          control={
            <Select value={slotThemes?.[key] ?? SLOT_SAME} onValueChange={(value) => change(key, value)}>
              <SelectTrigger
                size="lg"
                aria-label={`Theme for ${SLOT_LABELS[key]}`}
                className="w-64 min-w-0 justify-between"
                data-testid={`settings-slot-theme-${key}`}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={SLOT_SAME}>Same as the theme above</SelectItem>
                {themes.map((id) => (
                  <SelectItem key={id} value={id}>
                    {themeLabel(id, customTheme)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
      ))}
    </>
  );
}
