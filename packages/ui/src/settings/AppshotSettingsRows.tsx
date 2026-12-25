// Settings → Computer Use → Appshots (specs/appshots.md): an optional global shortcut, off by
// default, that captures the front window of another app into the composer. macOS desktop only.
import { normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { patchAppearancePreferences } from "@/lib/patchAppearancePreferences.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { useMemo } from "react";
import { defaultAppshotShortcut, defaultQuickEntryShortcut } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { GlobalShortcutSettingRows } from "@/settings/GlobalShortcutSettingRows.js";

const MESSAGES = {
  title: "settings.appshots.title",
  description: "settings.appshots.description",
  shortcutLabel: "settings.appshots.shortcutLabel",
  inUse: "settings.appshots.error.inUse",
  saveFailed: "settings.quickEntry.error.saveFailed",
};

export function AppshotSettingsRows() {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const quickEntryName = intl.formatMessage({ id: "settings.quickEntry.title" });
  const others = useMemo(
    () =>
      settings?.quickEntryEnabled === true
        ? [{ accelerator: settings.quickEntryShortcut ?? defaultQuickEntryShortcut(), name: quickEntryName }]
        : [],
    [quickEntryName, settings?.quickEntryEnabled, settings?.quickEntryShortcut],
  );
  const preferences = normalizeAppearancePreferences(settings?.appearancePreferences ?? {});
  const feedback = (key: "appshotSound" | "appshotFlash" | "appshotFlyIn", checked: boolean): void => {
    patchAppearancePreferences(preferences, { [key]: checked ? undefined : false }, update);
  };
  return (
    <>
    <GlobalShortcutSettingRows
      enabled={settings?.appshotEnabled === true}
      shortcut={settings?.appshotShortcut ?? defaultAppshotShortcut()}
      defaultShortcut={defaultAppshotShortcut()}
      save={async (patch) => {
        await update({
          ...(patch.enabled !== undefined ? { appshotEnabled: patch.enabled } : {}),
          ...(patch.shortcut !== undefined ? { appshotShortcut: patch.shortcut } : {}),
        });
      }}
      readStatus={platform?.getAppshotStatus?.bind(platform)}
      otherGlobalShortcuts={others}
      messages={MESSAGES}
      testIdPrefix="settings-appshots"
      logScope="Appshots"
    />
    <SwitchRow
      label="Include app text"
      description="Attach the captured window's accessibility text with the image. Orvlet asks for the Accessibility permission only while this is on."
      checked={settings?.appshotIncludeAppText === true}
      testId="settings-appshots-include-text"
      onChange={(checked) => void update({ appshotIncludeAppText: checked })}
    />
    <SwitchRow
      label="Capture sound"
      description="A short click when a window is captured."
      checked={preferences.appshotSound !== false}
      testId="settings-appshots-sound"
      onChange={(checked) => feedback("appshotSound", checked)}
    />
    <SwitchRow
      label="Capture flash"
      description="A brief white flash over the window when it is captured."
      checked={preferences.appshotFlash !== false}
      testId="settings-appshots-flash"
      onChange={(checked) => feedback("appshotFlash", checked)}
    />
    <SwitchRow
      label="Fly-in animation"
      description="The captured image shrinks toward the message box."
      checked={preferences.appshotFlyIn !== false}
      testId="settings-appshots-flyin"
      onChange={(checked) => feedback("appshotFlyIn", checked)}
    />
    </>
  );
}
