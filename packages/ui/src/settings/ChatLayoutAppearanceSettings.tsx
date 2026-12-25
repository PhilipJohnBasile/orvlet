// Settings → Appearance → Chat and sidebar (specs/t3-community-requests.md).
import { useCallback } from "react";
import {
  type AppearancePreferences,
} from "@orvlet/shared/appearance-preferences";
import { Button } from "@/components/ui/button.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { writeAppearancePatch } from "@/settings/appearanceWrites.js";
import { applyAppearancePreferences, storeAppearancePreferences } from "@/lib/appearancePreferences.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

export function ChatLayoutAppearanceSettings({
  preferences,
}: {
  preferences: AppearancePreferences;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  const { update } = useSettings();

  // Apply now so the change is visible before the settings round trip completes, like the other
  // appearance controls.
  const setValues = useCallback(
    (patch: Partial<AppearancePreferences>) => {
      void writeAppearancePatch(preferences, patch, {
        apply: (stored) => {
          storeAppearancePreferences(stored);
          applyAppearancePreferences(stored);
        },
        persist: (stored) => update({ appearancePreferences: stored }),
        onError: (error) => logger.warn("[appearance] could not save appearance preferences", error),
      });
    },
    [preferences, update],
  );

  return (
    <SettingsSubsection
      title={t("settings.appearance.chatLayoutTitle")}
      description={t("settings.appearance.chatLayoutDescription")}
    >
      <SettingsRow
        label={t("settings.appearance.assistantFontSize")}
        description={t("settings.appearance.assistantFontSize.description")}
        control={
          <div className="flex items-center gap-2">
            <input
              type="range"
              min={12}
              max={20}
              step={1}
              value={preferences.assistantFontSize ?? 14}
              aria-label={t("settings.appearance.assistantFontSize")}
              data-testid="settings-appearance-assistant-font-size"
              className="h-1.5 w-40 cursor-pointer accent-[var(--color-primary)]"
              onChange={(event) =>
                setValues({ assistantFontSize: Number(event.currentTarget.value) })
              }
            />
            <span className="w-16 text-right text-ui-base tabular-nums text-foreground">
              {preferences.assistantFontSize === undefined
                ? t("settings.appearance.assistantFontSize.interface")
                : `${preferences.assistantFontSize} px`}
            </span>
            <Button
              variant="ghost"
              size="sm"
              disabled={preferences.assistantFontSize === undefined}
              data-testid="settings-appearance-assistant-font-size-reset"
              onClick={() => setValues({ assistantFontSize: undefined })}
            >
              {t("settings.appearance.assistantFontSize.reset")}
            </Button>
          </div>
        }
      />
      <SwitchRow
        label={t("settings.appearance.fullWidthComposer")}
        description={t("settings.appearance.fullWidthComposer.description")}
        checked={preferences.fullWidthComposer === true}
        testId="settings-appearance-full-width-composer"
        onChange={(checked) => setValues({ fullWidthComposer: checked })}
      />
      <SwitchRow
        label={t("settings.appearance.compactSidebarRows")}
        description={t("settings.appearance.compactSidebarRows.description")}
        checked={preferences.compactSidebarRows === true}
        testId="settings-appearance-compact-sidebar-rows"
        onChange={(checked) => setValues({ compactSidebarRows: checked })}
      />
      <SwitchRow
        label={t("settings.appearance.showIgnoredFiles")}
        description={t("settings.appearance.showIgnoredFiles.description")}
        checked={preferences.showIgnoredFiles === true}
        testId="settings-appearance-show-ignored-files"
        onChange={(checked) => setValues({ showIgnoredFiles: checked })}
      />
      <SwitchRow
        label={t("settings.appearance.composerContext")}
        description={t("settings.appearance.composerContext.description")}
        checked={preferences.composerContext === true}
        testId="settings-appearance-composer-context"
        onChange={(checked) => setValues({ composerContext: checked })}
      />
    </SettingsSubsection>
  );
}
