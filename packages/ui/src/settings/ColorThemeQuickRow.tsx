// Compact Color theme row surfaced inside Appearance -> Theme and text size so users can switch
// built-in palettes without scrolling to the full theme gallery and custom JSON editor below.
import { useCallback, useSyncExternalStore } from "react";
import {
  BUILT_IN_COLOR_THEMES,
  DEFAULT_CONTRAST_TOKENS,
  resolveThemeTokens,
  type ColorThemeId,
  type ThemeAppearance,
  type UserColorTheme,
} from "@orvlet/shared/color-themes";
import { SEASONAL_THEME_IDS } from "@orvlet/shared/seasonal-themes";
import {
  normalizeAppearancePreferences,
  resolveThemeSlot,
  type AppearancePreferences,
} from "@orvlet/shared/appearance-preferences";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { applyAppearancePreferences, storeAppearancePreferences } from "@/lib/appearancePreferences.js";
import { currentThemeAppearance } from "@/lib/colorThemes.js";
import { logger } from "@/logger.js";
import { writeAppearancePatch } from "@/settings/appearanceWrites.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { themeLabel } from "@/settings/ThemeSlotRows.js";

const DEFAULT_SIDEBAR_SWATCH: Record<ThemeAppearance, string> = {
  light: "#ececef",
  dim: "#21252c",
  dark: "#111114",
};

const DEFAULT_BORDER_SWATCH: Record<ThemeAppearance, string> = {
  light: "rgba(24, 24, 27, 0.16)",
  dim: "rgba(234, 236, 239, 0.2)",
  dark: "rgba(255, 255, 255, 0.16)",
};

/** Resolves the sidebar, canvas, card, accent, and hairline border swatch colors for a theme. */
export function resolveQuickThemeSwatchColors(
  id: ColorThemeId,
  customTheme: UserColorTheme | undefined,
  appearance: ThemeAppearance,
): { sidebar: string; background: string; card: string; accent: string; border: string } {
  const tokens = resolveThemeTokens(id, customTheme, appearance);
  const fallback = DEFAULT_CONTRAST_TOKENS[appearance];
  return {
    sidebar: tokens.sidebar ?? DEFAULT_SIDEBAR_SWATCH[appearance],
    background: tokens.background ?? fallback.background,
    card: tokens.card ?? fallback.card,
    accent: tokens.brand ?? tokens.primary ?? fallback.brand,
    border: tokens.border ?? DEFAULT_BORDER_SWATCH[appearance],
  };
}

function subscribeRootClass(onChange: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {};
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme-appearance"] });
  return () => observer.disconnect();
}

function readRootAppearance(): ThemeAppearance {
  return typeof document === "undefined" ? "light" : currentThemeAppearance(document.documentElement);
}

export function ColorThemeQuickRow() {
  const { settings, update } = useSettings();
  const preferences = normalizeAppearancePreferences(settings?.appearancePreferences);
  const appearance = useSyncExternalStore(subscribeRootClass, readRootAppearance, () => "light" as const);
  const currentSlot = resolveThemeSlot(appearance, preferences.contrast, {
    prefersDark: appearance === "dark",
    prefersMoreContrast: false,
  });

  const save = useCallback(
    (patch: Partial<AppearancePreferences>) => {
      void writeAppearancePatch(preferences, patch, {
        apply: (stored) => {
          storeAppearancePreferences(stored);
          applyAppearancePreferences(stored);
        },
        persist: (stored) => update({ appearancePreferences: stored }),
        onError: (saveError) => logger.warn("[appearance] could not save the color theme", saveError),
      });
    },
    [preferences, update],
  );

  const options: ColorThemeId[] = [
    ...BUILT_IN_COLOR_THEMES,
    ...SEASONAL_THEME_IDS,
    ...(preferences.customTheme ? (["custom"] as const) : []),
  ];
  const selectedSwatch = resolveQuickThemeSwatchColors(
    preferences.colorTheme,
    preferences.customTheme,
    currentSlot.appearance,
  );

  return (
    <SettingsRow
      label="Color theme"
      description="Palette and subtle backdrop for light, dim, and dark modes."
      control={
        <Select
          value={preferences.colorTheme}
          onValueChange={(value) => save({ colorTheme: value as ColorThemeId, publishedThemeId: undefined })}
        >
          <SelectTrigger
            size="default"
            aria-label="Color theme"
            className="w-56 min-w-0 justify-between"
            data-testid="settings-color-theme"
          >
            <SelectValue>
              <span className="inline-flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className="inline-flex h-4 w-7 shrink-0 divide-x divide-foreground/25 overflow-hidden rounded-sm border border-input-border"
                >
                  <span className="h-full flex-[5]" style={{ backgroundColor: selectedSwatch.background }} />
                  <span className="h-full flex-[3]" style={{ backgroundColor: selectedSwatch.card }} />
                  <span className="h-full flex-[2]" style={{ backgroundColor: selectedSwatch.accent }} />
                </span>
                <span>{themeLabel(preferences.colorTheme, preferences.customTheme)}</span>
              </span>
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {options.map((id) => {
              const swatch = resolveQuickThemeSwatchColors(id, preferences.customTheme, currentSlot.appearance);
              return (
                <SelectItem key={id} value={id}>
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="inline-flex h-4 w-8 shrink-0 overflow-hidden rounded-sm border border-input-border"
                      style={{ backgroundColor: swatch.background }}
                    >
                      <span
                        className="h-full w-2.5 shrink-0 border-r"
                        style={{ backgroundColor: swatch.sidebar, borderColor: swatch.border }}
                      />
                      <span className="flex min-w-0 flex-1 items-center gap-0.5 px-1 py-0.5">
                        <span
                          className="h-2.5 flex-1 rounded-[2px] border"
                          style={{ backgroundColor: swatch.card, borderColor: swatch.border }}
                        />
                        <span
                          className="h-2.5 w-1.5 shrink-0 rounded-[2px]"
                          style={{ backgroundColor: swatch.accent }}
                        />
                      </span>
                    </span>
                    <span className="min-w-0 truncate">{themeLabel(id, preferences.customTheme)}</span>
                  </span>
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
      }
    />
  );
}
