// Settings → General → Quick Entry (specs/desktop-windows.md, section 3): an optional global
// shortcut, off by default. The shortcut is recorded in place and checked against system
// combinations, Orvlet's own shortcuts and the Appshots shortcut; Main reports whether another app
// owns it.
import { useMemo } from "react";
import { defaultAppshotShortcut, defaultQuickEntryShortcut } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { GlobalShortcutSettingRows } from "@/settings/GlobalShortcutSettingRows.js";
import { QuickEntryPresetsEditor } from "@/settings/QuickEntryPresetsEditor.js";

const MESSAGES = {
  title: "settings.quickEntry.title",
  description: "settings.quickEntry.description",
  shortcutLabel: "settings.quickEntry.shortcutLabel",
  inUse: "settings.quickEntry.error.inUse",
  saveFailed: "settings.quickEntry.error.saveFailed",
};

export function QuickEntrySettingsRow() {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const appshotName = intl.formatMessage({ id: "settings.appshots.title" });
  const others = useMemo(
    () =>
      settings?.appshotEnabled === true
        ? [{ accelerator: settings.appshotShortcut ?? defaultAppshotShortcut(), name: appshotName }]
        : [],
    [appshotName, settings?.appshotEnabled, settings?.appshotShortcut],
  );
  return (
    <>
      <GlobalShortcutSettingRows
        enabled={settings?.quickEntryEnabled === true}
        shortcut={settings?.quickEntryShortcut ?? defaultQuickEntryShortcut()}
        defaultShortcut={defaultQuickEntryShortcut()}
        save={async (patch) => {
          await update({
            ...(patch.enabled !== undefined ? { quickEntryEnabled: patch.enabled } : {}),
            ...(patch.shortcut !== undefined ? { quickEntryShortcut: patch.shortcut } : {}),
          });
        }}
        readStatus={platform?.getQuickEntryStatus?.bind(platform)}
        otherGlobalShortcuts={others}
        messages={MESSAGES}
        testIdPrefix="settings-quick-entry"
        logScope="Quick Entry"
      />
      <QuickEntryPresetsEditor
        presets={settings?.quickEntryPresets ?? []}
        save={async (next) => {
          await update({ quickEntryPresets: next });
        }}
      />
    </>
  );
}
