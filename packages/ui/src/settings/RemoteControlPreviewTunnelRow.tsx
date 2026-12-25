// Settings → Remote control → Preview loopback tunnel switch (specs/preview-loopback-tunnel.md).
// Reads `enablePreviewTunnel` through useSettings and reflects host-enforced admin blocks from RemoteControlState.
import { useEffect, useState } from "react";
import type { RemoteControlState } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";

export function RemoteControlPreviewTunnelRow({
  state,
  busy,
}: {
  state: RemoteControlState;
  busy: boolean;
}) {
  const { settingService } = useServices();
  const { settings, update } = useSettings();
  const [saving, setSaving] = useState(false);
  const [lockedByManagedSettings, setLockedByManagedSettings] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void settingService
      .getManagedSettings?.()
      .then((managed) => {
        if (!cancelled) setLockedByManagedSettings(Boolean(managed && "enablePreviewTunnel" in managed));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [settingService]);

  const blockedByAdmin = state.previewTunnel?.blockedByAdministrator === true || state.blockedByAdministrator === true;
  const checked = !blockedByAdmin && settings?.enablePreviewTunnel === true;
  const activeCount = state.previewTunnel?.activeConnections ?? 0;
  const description = blockedByAdmin
    ? "Not allowed by your administrator. Active preview tunnel connections are closed immediately."
    : lockedByManagedSettings
      ? "Set by your administrator. Lets paired environments with terminal:operate forward loopback dev servers over pinned HTTPS."
      : activeCount > 0
        ? `Allow paired environments with terminal:operate permission to tunnel loopback ports over pinned HTTPS (${activeCount} active).`
        : "Allow paired environments with terminal:operate permission to tunnel loopback dev servers over pinned HTTPS. Off by default; never tunnels to Orvlet's own port.";

  return (
    <SwitchRow
      label="Preview loopback tunnel"
      description={description}
      checked={checked}
      disabled={busy || saving || !settings || blockedByAdmin || lockedByManagedSettings}
      testId="settings-remote-control-preview-tunnel"
      onChange={(enabled) => {
        setSaving(true);
        void update({ enablePreviewTunnel: enabled })
          .catch((error: unknown) => {
            logger.warn("[remote-control] preview tunnel setting update failed", error);
            toast("Could not save the preview loopback tunnel setting.", { variant: "warning" });
          })
          .finally(() => setSaving(false));
      }}
    />
  );
}
