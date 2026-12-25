// specs/settings-structure.md, "Essentials": a short first page with the settings most people change.
// Every row is the same control, stored value and setter as on its full page (passed in by
// SettingsPage), so no setting gains a second owner; the links open the full pages.
import { ChevronRightIcon } from "lucide-react";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { SettingsSectionId } from "@/lib/settingsNavigation.js";
import { MAX_UI_FONT_SIZE_PX, MIN_UI_FONT_SIZE_PX } from "@/lib/uiFontSize.js";
import { FontSizeInput } from "@/settingsCodePreview.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { THEME_MODES } from "@/settings/settingsPageConfig.js";
import type { Theme } from "@/useTheme.js";
import { ComposerSendShortcutRow } from "@/v4/composer/ComposerSendShortcutRow.js";

/** The full pages Essentials links to, in order. */
export const ESSENTIALS_LINKED_SECTIONS = ["modelProvider", "privacy", "shortcuts", "dataStorage"] as const satisfies readonly SettingsSectionId[];

export function SettingsEssentials({
  theme,
  onThemeChange,
  uiFontSizePx,
  onUiFontSizeChange,
  notificationEnabled,
  onNotificationEnabledChange,
  availableSections,
  onOpenSection,
  onOpenIndex,
}: {
  theme: Theme;
  onThemeChange: (theme: Theme) => void;
  uiFontSizePx: number;
  onUiFontSizeChange: (fontSizePx: number) => void;
  notificationEnabled: boolean;
  onNotificationEnabledChange: (enabled: boolean) => void;
  /** Section ids visible on this platform; a link to any other section is not shown. */
  availableSections: ReadonlySet<SettingsSectionId>;
  onOpenSection: (sectionId: SettingsSectionId) => void;
  onOpenIndex: () => void;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  const links = [
    ...ESSENTIALS_LINKED_SECTIONS.filter((id) => availableSections.has(id)).map((id) => ({
      key: id,
      label: t(`settingsTrust.essentials.link.${id}`),
      description: t(`settingsTrust.essentials.link.${id}.description`),
      open: () => onOpenSection(id),
    })),
    {
      key: "index",
      label: t("settingsTrust.essentials.link.index"),
      description: t("settingsTrust.essentials.link.index.description"),
      open: onOpenIndex,
    },
  ];
  return (
    <div className="min-w-0 space-y-8" data-testid="settings-essentials">
      <p className="max-w-[38rem] text-ui-base text-foreground-subtle">{t("settingsTrust.essentials.intro")}</p>
      <SettingsSubsection title={t("settingsTrust.essentials.basicsTitle")}>
        <SettingsRow
          label={t("settings.themeMode")}
          description={t("settings.themeModeDescription")}
          control={
            <SegmentedControl
              value={theme}
              onValueChange={(value) => onThemeChange(value as Theme)}
              label={t("settings.themeMode")}
              options={THEME_MODES.map(({ mode }) => ({ value: mode, label: t(`settings.themeMode.${mode}`) }))}
            />
          }
        />
        <SettingsRow
          label={t("settings.uiFontSize")}
          description={t("settings.uiFontSizeDescription")}
          control={
            <FontSizeInput
              min={MIN_UI_FONT_SIZE_PX}
              max={MAX_UI_FONT_SIZE_PX}
              value={uiFontSizePx}
              onChange={onUiFontSizeChange}
              ariaLabel={t("settings.uiFontSize")}
            />
          }
        />
        <SwitchRow
          label={t("settings.notification")}
          description={t("settings.notificationDescription")}
          checked={notificationEnabled}
          testId="settings-essentials-notifications"
          onChange={onNotificationEnabledChange}
        />
        <ComposerSendShortcutRow />
      </SettingsSubsection>
      <SettingsSubsection title={t("settingsTrust.essentials.moreTitle")}>
        {links.map((link) => (
          <SettingsRow
            key={link.key}
            label={link.label}
            description={link.description}
            controlLayout="compact"
            control={
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid={`settings-essentials-link-${link.key}`}
                aria-label={`${t("settingsTrust.essentials.open")} ${link.label}`}
                onClick={link.open}
                className="gap-1 text-foreground-subtle hover:text-foreground"
              >
                {t("settingsTrust.essentials.open")}
                <ChevronRightIcon className="size-4" aria-hidden="true" />
              </Button>
            }
          />
        ))}
      </SettingsSubsection>
    </div>
  );
}
