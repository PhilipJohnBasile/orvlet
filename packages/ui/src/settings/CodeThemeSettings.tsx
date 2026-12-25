// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * App + Code Theme Mix-and-Match controls for Settings -> Appearance (specs/themes.md).
 * Allows pairing any App theme with any independent Code theme and polarity (`match-app`,
 * `light`, `dim`, `dark`) across the file editor, code/diff viewers, and fenced code blocks,
 * with a live split workspace miniature preview.
 */
import { useCallback, useSyncExternalStore } from "react";
import { RotateCcw } from "lucide-react";
import {
  BUILT_IN_COLOR_THEMES,
  DEFAULT_CODE_TOKENS,
  resolveThemeTokens,
  type ColorThemeId,
  type ThemeAppearance,
  type UserColorTheme,
} from "@orvlet/shared/color-themes";
import { SEASONAL_THEME_IDS } from "@orvlet/shared/seasonal-themes";
import {
  CODE_THEME_MATCH_APP,
  effectiveCodeTheme,
  effectiveColorTheme,
  normalizeAppearancePreferences,
  resolveThemeSlot,
  type AppearancePreferences,
  type CodeThemeAppearance,
  type CodeThemeId,
} from "@orvlet/shared/appearance-preferences";
import { Button } from "@/components/ui/button.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { applyAppearancePreferences, storeAppearancePreferences } from "@/lib/appearancePreferences.js";
import { currentThemeAppearance } from "@/lib/colorThemes.js";
import { logger } from "@/logger.js";
import { writeAppearancePatch } from "@/settings/appearanceWrites.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { themeLabel } from "@/settings/ThemeSlotRows.js";
import { ThemeWorkspaceMiniature } from "@/settings/ThemeWorkspaceMiniature.js";

const APPEARANCE_LABELS: Record<ThemeAppearance, string> = {
  light: "Light",
  dim: "Dim",
  dark: "Dark",
};

const CODE_APPEARANCE_OPTIONS: readonly { value: CodeThemeAppearance; label: string }[] = [
  { value: "match-app", label: "Match app" },
  { value: "light", label: "Light" },
  { value: "dim", label: "Dim" },
  { value: "dark", label: "Dark" },
];

function subscribeRootAppearance(onChange: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {};
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme-appearance"] });
  return () => observer.disconnect();
}

function readRootAppearance(): ThemeAppearance {
  return typeof document === "undefined" ? "light" : currentThemeAppearance(document.documentElement);
}

function resolveCodeSwatch(
  id: ColorThemeId,
  customTheme: UserColorTheme | undefined,
  appearance: ThemeAppearance,
): { bg: string; keyword: string; string: string; fn: string } {
  const tokens = resolveThemeTokens(id, customTheme, appearance);
  const fallback = DEFAULT_CODE_TOKENS[appearance];
  return {
    bg: tokens.background ?? fallback.background!,
    keyword: tokens["syntax-keyword"] ?? fallback["syntax-keyword"]!,
    string: tokens["syntax-string"] ?? fallback["syntax-string"]!,
    fn: tokens["syntax-function"] ?? fallback["syntax-function"]!,
  };
}

function CodePaletteSwatch({ swatch }: { swatch: { bg: string; keyword: string; string: string; fn: string } }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-4 w-7 shrink-0 items-center justify-center gap-0.5 overflow-hidden rounded-sm border border-input-border px-1"
      style={{ backgroundColor: swatch.bg }}
    >
      <span className="h-2 w-1 rounded-[1px]" style={{ backgroundColor: swatch.keyword }} />
      <span className="h-2 w-1 rounded-[1px]" style={{ backgroundColor: swatch.string }} />
      <span className="h-2 w-1 rounded-[1px]" style={{ backgroundColor: swatch.fn }} />
    </span>
  );
}

export function CodeThemeSettings({ embedded = false }: { embedded?: boolean }) {
  const { settings, update } = useSettings();
  const preferences = normalizeAppearancePreferences(settings?.appearancePreferences);
  const appearance = useSyncExternalStore(subscribeRootAppearance, readRootAppearance, () => "light" as const);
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
        onError: (saveError) => logger.warn("[appearance] could not save the code theme", saveError),
      });
    },
    [preferences, update],
  );

  const now = new Date();
  const activeAppTheme = effectiveColorTheme(preferences, currentSlot, now);
  const activeCode = effectiveCodeTheme(preferences, currentSlot, now);
  const selectedCodeValue: CodeThemeId = preferences.codeTheme ?? CODE_THEME_MATCH_APP;
  const selectedCodeAppearance: CodeThemeAppearance = preferences.codeThemeAppearance ?? "match-app";

  const themeOptions: ColorThemeId[] = [
    ...BUILT_IN_COLOR_THEMES,
    ...SEASONAL_THEME_IDS,
    ...(preferences.customTheme ? (["custom"] as const) : []),
  ];

  const appTokens = resolveThemeTokens(activeAppTheme, preferences.customTheme, currentSlot.appearance);
  const codeTokens = resolveThemeTokens(activeCode.themeId, preferences.customTheme, activeCode.appearance);
  const selectedSwatch = resolveCodeSwatch(activeCode.themeId, preferences.customTheme, activeCode.appearance);

  const appLabel = `${themeLabel(activeAppTheme, preferences.customTheme)} (${APPEARANCE_LABELS[currentSlot.appearance]})`;
  const codeLabel = `${themeLabel(activeCode.themeId, preferences.customTheme)} (${APPEARANCE_LABELS[activeCode.appearance]})`;

  const rows = (
    <>
      <SettingsRow
        label="Syntax palette"
        description="Mix and match any coding palette for the editor, diff viewer, and code blocks independently from your Color theme."
        control={
          <Select
            value={selectedCodeValue}
            onValueChange={(value) =>
              save({ codeTheme: value === CODE_THEME_MATCH_APP ? undefined : (value as CodeThemeId) })
            }
          >
            <SelectTrigger
              size="default"
              aria-label="Code theme"
              className="w-60 min-w-0 justify-between"
              data-testid="settings-code-theme"
            >
              <SelectValue>
                <span className="inline-flex min-w-0 items-center gap-2">
                  <CodePaletteSwatch swatch={selectedSwatch} />
                  <span className="truncate">
                    {selectedCodeValue === CODE_THEME_MATCH_APP
                      ? `Match app (${themeLabel(activeAppTheme, preferences.customTheme)})`
                      : themeLabel(selectedCodeValue, preferences.customTheme)}
                  </span>
                </span>
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={CODE_THEME_MATCH_APP}>
                <span className="inline-flex min-w-0 items-center gap-2">
                  <CodePaletteSwatch
                    swatch={resolveCodeSwatch(activeAppTheme, preferences.customTheme, activeCode.appearance)}
                  />
                  <span className="truncate">Match app theme</span>
                </span>
              </SelectItem>
              {themeOptions.map((id) => (
                <SelectItem key={id} value={id}>
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <CodePaletteSwatch swatch={resolveCodeSwatch(id, preferences.customTheme, activeCode.appearance)} />
                    <span className="truncate">{themeLabel(id, preferences.customTheme)}</span>
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        label="Code appearance"
        description="Pair Light, Dim, or Dark code surfaces with any App appearance — for example, Clean Light app chrome with a Dark editor."
        control={
          <SegmentedControl
            value={selectedCodeAppearance}
            onValueChange={(value) =>
              save({
                codeThemeAppearance: value === "match-app" ? undefined : (value as CodeThemeAppearance),
              })
            }
            label="Code appearance"
            options={CODE_APPEARANCE_OPTIONS.map((option) => ({
              value: option.value,
              label: option.label,
            }))}
          />
        }
        detail={
          <div
            className="overflow-hidden rounded-xl border border-card-border bg-card"
            data-testid="settings-code-theme-preview"
          >
            <ThemeWorkspaceMiniature
              appearance={currentSlot.appearance}
              tokens={appTokens}
              codeAppearance={activeCode.appearance}
              codeTokens={codeTokens}
            />
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-card-border px-3 py-2">
              <span className="text-ui-xs text-foreground-subtle" data-testid="settings-code-theme-summary">
                {`App: ${appLabel} · Code: ${codeLabel}`}
              </span>
              {activeCode.isIndependent ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="settings-code-theme-reset"
                  onClick={() => save({ codeTheme: undefined, codeThemeAppearance: undefined })}
                >
                  <RotateCcw className="size-3.5" aria-hidden="true" />
                  Match app
                </Button>
              ) : null}
            </div>
          </div>
        }
      />
    </>
  );

  if (embedded) return rows;

  return (
    <SettingsSubsection
      title="Code palette & appearance"
      description="Pair any built-in, seasonal, or custom palette independently for code editing, diffs, and fenced code blocks."
    >
      {rows}
    </SettingsSubsection>
  );
}
