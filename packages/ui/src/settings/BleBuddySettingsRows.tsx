// Settings → General → Hardware buddy (specs/ble-hardware-buddy.md): an Orvlet Buddy device over
// Bluetooth LE shows task status and its buttons act like hardware keypad keys. Off by default; the
// first Scan asks macOS for Bluetooth. macOS desktop only.
import { useCallback, useEffect, useState } from "react";
import { describeBleBuddyState, type BleBuddyState } from "@orvlet/shared/ble-buddy";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export const TID_BLE_BUDDY_SWITCH = "settings-ble-buddy";

export function BleBuddySettingsRows() {
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const enabled = settings?.bleBuddyEnabled === true;
  const [state, setState] = useState<BleBuddyState | null>(null);

  const refresh = useCallback(() => {
    void platform
      ?.getBleBuddyState?.()
      .then(setState)
      .catch(() => setState(null));
  }, [platform]);

  useEffect(() => {
    refresh();
    if (!enabled) return undefined;
    const timer = setInterval(refresh, 1_000);
    return () => clearInterval(timer);
  }, [enabled, refresh]);

  const save = async (next: boolean) => {
    try {
      await update({ bleBuddyEnabled: next });
      platform?.syncAppSettings?.({ bleBuddyEnabled: next });
      setTimeout(refresh, 200);
    } catch (error) {
      logger.warn("[settings] saving the hardware buddy failed", { error: String(error) });
    }
  };

  const shown: BleBuddyState = state ?? {
    supported: true,
    helperAvailable: true,
    enabled,
    bluetooth: null,
    scanning: false,
    devices: [],
    connected: null,
  };

  return (
    <>
      <SettingsRow
        label="Hardware buddy"
        description={<span role="status">{describeBleBuddyState({ ...shown, enabled })}</span>}
        control={
          <div className="flex items-center justify-end gap-2">
            {enabled && shown.helperAvailable ? (
              shown.connected ? (
                <Button type="button" size="sm" variant="outline" onClick={() => void platform?.disconnectBleBuddy?.().then(setState)}>
                  Disconnect
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={shown.scanning}
                  onClick={() => void platform?.scanBleBuddy?.().then(setState)}
                >
                  {shown.scanning ? "Scanning…" : "Scan"}
                </Button>
              )
            ) : null}
            <Switch
              checked={enabled}
              aria-label="Hardware buddy"
              data-testid={TID_BLE_BUDDY_SWITCH}
              onCheckedChange={(checked) => void save(checked)}
            />
          </div>
        }
      />
      {enabled && !shown.connected
        ? shown.devices.map((device) => (
            <SettingsRow
              key={device.id}
              label={device.name}
              description={`Signal ${device.rssi} dBm`}
              control={
                <Button type="button" size="sm" onClick={() => void platform?.connectBleBuddy?.(device.id).then(setState)}>
                  Connect
                </Button>
              }
            />
          ))
        : null}
    </>
  );
}
