// Settings → General: Show in menu bar (macOS) and Open at login (desktop), see
// specs/native-desktop-edges.md. Open at login is read from and written to the operating system;
// nothing about it is stored in the settings file.
import { useCallback, useEffect, useState } from "react";
import type { OpenAtLoginState } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";

export function DesktopIntegrationRows({
  isMacDesktop,
  isLinuxDesktop = false,
}: {
  isMacDesktop: boolean;
  isLinuxDesktop?: boolean;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const [loginItem, setLoginItem] = useState<OpenAtLoginState | null>(null);
  const [savingLoginItem, setSavingLoginItem] = useState(false);

  useEffect(() => {
    let disposed = false;
    const read = platform?.getOpenAtLogin;
    if (!read) return;
    read()
      .then((state) => {
        if (!disposed) setLoginItem(state);
      })
      .catch((error: unknown) => {
        logger.warn("[settings] reading Open at login failed", { error: String(error) });
      });
    return () => {
      disposed = true;
    };
  }, [platform]);

  const handleShowInMenuBarChange = useCallback(
    async (enabled: boolean) => {
      try {
        await update({ showInMenuBar: enabled });
        platform?.syncAppSettings?.({ showInMenuBar: enabled });
      } catch (error) {
        logger.warn("[settings] saving Show in menu bar failed", { error: String(error) });
        toast(intl.formatMessage({ id: "nativeEdges.settings.saveFailed" }), { variant: "warning" });
      }
    },
    [platform, update, intl],
  );

  const handleOpenAtLoginChange = useCallback(
    async (enabled: boolean) => {
      const write = platform?.setOpenAtLogin;
      if (!write) return;
      setSavingLoginItem(true);
      try {
        setLoginItem(await write(enabled));
      } catch (error) {
        logger.warn("[settings] changing Open at login failed", { error: String(error) });
        toast(intl.formatMessage({ id: "nativeEdges.settings.openAtLoginFailed" }), {
          variant: "warning",
        });
      } finally {
        setSavingLoginItem(false);
      }
    },
    [platform, intl],
  );

  const saveMacPreference = async (key: "hapticFeedback" | "timeSensitiveApprovalAlerts", enabled: boolean) => {
    const patch = { [key]: enabled };
    try {
      await update(patch);
      platform?.syncAppSettings?.(patch);
    } catch {
      toast(t("nativeEdges.settings.saveFailed"), { variant: "warning" });
    }
  };
  const loginDescription = !loginItem?.supported
    ? t("nativeEdges.settings.openAtLoginUnavailable")
    : loginItem.requiresApproval
      ? t("nativeEdges.settings.openAtLoginRequiresApproval")
      : t("nativeEdges.settings.openAtLoginDescription");

  return (
    <>
      {isMacDesktop || isLinuxDesktop ? (
        <SwitchRow
          label={t(isLinuxDesktop ? "nativeEdges.settings.showInTray" : "nativeEdges.settings.showInMenuBar")}
          description={t(
            isLinuxDesktop
              ? "nativeEdges.settings.showInTrayDescription"
              : "nativeEdges.settings.showInMenuBarDescription",
          )}
          checked={settings?.showInMenuBar === true}
          testId="settings-show-in-menu-bar"
          onChange={handleShowInMenuBarChange}
        />
      ) : null}
      {isMacDesktop ? (
        <>
          <SwitchRow
            label="Haptic feedback"
            description="Feel a brief trackpad detent when you confirm an approval or a task finishes."
            checked={settings?.hapticFeedback !== false}
            onChange={(enabled) => saveMacPreference("hapticFeedback", enabled)}
          />
          <SwitchRow
            label="Time Sensitive approval alerts"
            description="Let blocking tool approvals alert you during Focus if macOS allows it."
            checked={settings?.timeSensitiveApprovalAlerts === true}
            onChange={(enabled) => saveMacPreference("timeSensitiveApprovalAlerts", enabled)}
          />
        </>
      ) : null}
      {platform?.getOpenAtLogin ? (
        <SwitchRow
          label={t("nativeEdges.settings.openAtLogin")}
          description={loginDescription}
          checked={loginItem?.openAtLogin === true}
          disabled={!loginItem?.supported || savingLoginItem}
          testId="settings-open-at-login"
          onChange={handleOpenAtLoginChange}
        />
      ) : null}
    </>
  );
}
