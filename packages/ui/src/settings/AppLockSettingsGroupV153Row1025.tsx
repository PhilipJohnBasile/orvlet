// Settings → Privacy & network → App lock (specs/desktop-app-lock-v153-row-1025.md).
// A device-local lock is available only when this Mac can ask for Touch ID or the login password.
import { useCallback, useEffect, useState } from "react";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { AppLockTotpSettings } from "@/settings/AppLockTotpSettings.js";

const IDLE_MINUTE_OPTIONS = [1, 5, 10, 15, 30, 60] as const;

export function AppLockSettingsGroupV153Row1025() {
  const { settingService } = useServices();
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const [available, setAvailable] = useState<boolean | null>(null);
  const [managedKeys, setManagedKeys] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    let active = true;
    void settingService.getManagedSettings().then(
      (managed) => {
        if (active) setManagedKeys(new Set(Object.keys(managed ?? {})));
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [settingService]);

  useEffect(() => {
    if (!platform?.getAppLockAvailability) return;
    let active = true;
    platform.getAppLockAvailability().then(
      (next) => {
        if (active) setAvailable(next === true);
      },
      () => {
        if (active) setAvailable(false);
      },
    );
    return () => {
      active = false;
    };
  }, [platform]);

  const save = useCallback(
    async (patch: { appLockEnabled?: boolean; appLockIdleMinutes?: number }) => {
      try {
        await update(patch);
      } catch (error) {
        logger.warn("[app-lock] could not save the setting", { error: String(error) });
        toast("The app lock setting could not be saved.", { variant: "warning" });
      }
    },
    [update],
  );

  if (!platform?.getAppLockAvailability) return null;
  const enabled = settings?.appLockEnabled === true;
  const enabledIsManaged = managedKeys.has("appLockEnabled");
  const idleIsManaged = managedKeys.has("appLockIdleMinutes");
  const idleMinutes = settings?.appLockIdleMinutes ?? 5;
  const supportDescription =
    available === false
      ? "Neither Touch ID nor your Mac password can be asked for on this Mac, so app lock cannot be enabled."
      : available === null
        ? "Checking whether this Mac can ask for Touch ID or your password."
        : enabledIsManaged
          ? "Set by your administrator."
          : "Require Touch ID or your Mac password when Orvlet opens and after a period without system input.";

  return (
    <SettingsSubsection
      title="App lock"
      description="Keep Orvlet's windows hidden until you unlock them with Touch ID or your Mac password; notifications and menus name no task while it is locked. Paired devices, messaging channels and other apps you connected keep their own access. This setting is stored on this Mac."
    >
      <SwitchRow
        label="Require Touch ID or password to open Orvlet"
        description={supportDescription}
        checked={enabled}
        disabled={available !== true || enabledIsManaged}
        testId="settings-app-lock-enabled"
        onChange={(checked) => save({ appLockEnabled: checked })}
      />
      <SettingsRow
        label="Lock after inactivity"
        description={
          idleIsManaged
            ? "Set by your administrator."
            : "Orvlet locks after this much operating-system idle time."
        }
        control={
          <Select
            disabled={available !== true || !enabled || idleIsManaged}
            value={String(idleMinutes)}
            onValueChange={(raw) => {
              const value = Number(raw);
              if (IDLE_MINUTE_OPTIONS.includes(value as (typeof IDLE_MINUTE_OPTIONS)[number])) {
                void save({ appLockIdleMinutes: value });
              }
            }}
          >
            <SelectTrigger aria-label="Lock after inactivity" className="w-36">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {IDLE_MINUTE_OPTIONS.map((minutes) => (
                <SelectItem key={minutes} value={String(minutes)}>
                  {`${minutes} ${minutes === 1 ? "minute" : "minutes"}`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <AppLockTotpSettings lockEnabled={enabled} />
    </SettingsSubsection>
  );
}
