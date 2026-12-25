// Settings → General: ask before quitting or closing the last window while agent tasks run
// (specs/desktop-windows.md §5). Main reads the same field through syncAppSettings; temporary
// chats still ask even when this is off.
import { useCallback, useState } from "react";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";

export function QuitConfirmationSettingsRow() {
  const { intl } = useOrvletIntl();
  const { settings, update } = useSettings();
  const [busy, setBusy] = useState(false);
  const checked = settings?.confirmQuitWhileRunning !== false;

  const handleChange = useCallback(
    async (next: boolean) => {
      setBusy(true);
      try {
        await update({ confirmQuitWhileRunning: next });
      } catch (error) {
        logger.warn("[settings] saving the close confirmation failed", { error: String(error) });
        toast(intl.formatMessage({ id: "settings.confirmQuitWhileRunning.saveFailed" }), {
          variant: "warning",
        });
      } finally {
        setBusy(false);
      }
    },
    [intl, update],
  );

  return (
    <SwitchRow
      label={intl.formatMessage({ id: "settings.confirmQuitWhileRunning" })}
      description={intl.formatMessage({ id: "settings.confirmQuitWhileRunningDescription" })}
      checked={checked}
      disabled={!settings || busy}
      testId="settings-confirm-quit-while-running"
      onChange={(next) => void handleChange(next)}
    />
  );
}
