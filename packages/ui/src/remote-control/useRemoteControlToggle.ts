// The desktop remote control on/off setting (specs/remote-control.md) for surfaces outside
// Settings, such as the Session info pane (specs/session-info-panel.md). It reads and writes the
// same platform state as Settings → Remote control and uses the same address choice.
import { useCallback, useEffect, useState } from "react";
import type { RemoteControlState } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

/** Saved address, else the first LAN, else the first Tailscale or NetBird address (as Settings chooses). */
export function remoteControlAddress(state: RemoteControlState): string | null {
  return (
    state.config.address ??
    state.interfaces.find((option) => option.kind === "lan")?.address ??
    state.interfaces.find((option) => option.kind === "tailscale")?.address ??
    state.interfaces.find((option) => option.kind === "netbird")?.address ??
    null
  );
}

export interface RemoteControlToggle {
  /** False on platforms without remote control (web). */
  supported: boolean;
  state: RemoteControlState | null;
  busy: boolean;
  /** Turning on needs a usable address. */
  canEnable: boolean;
  setEnabled: (enabled: boolean) => void;
}

export function useRemoteControlToggle(): RemoteControlToggle {
  const platform = useOptionalPlatform();
  const supported = Boolean(platform?.getRemoteControlState && platform.configureRemoteControl);
  const [state, setState] = useState<RemoteControlState | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!platform?.getRemoteControlState) return;
    let disposed = false;
    void platform
      .getRemoteControlState()
      .then((next) => {
        if (!disposed) setState(next);
      })
      .catch((error: unknown) => logger.warn("[remote-control] state read failed", error));
    const dispose = platform.onRemoteControlStateChanged?.((next) => {
      if (!disposed) setState(next);
    });
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [platform]);

  const setEnabled = useCallback(
    (enabled: boolean) => {
      if (!platform?.configureRemoteControl || !state) return;
      const address = remoteControlAddress(state);
      if (enabled && !address) return;
      setBusy(true);
      void platform
        .configureRemoteControl({ enabled, address, port: state.config.port })
        .then((next) => setState(next))
        .catch((error: unknown) => {
          logger.warn("[remote-control] toggle failed", error);
          toast("Could not change remote control.", { variant: "warning" });
        })
        .finally(() => setBusy(false));
    },
    [platform, state],
  );

  return {
    supported,
    state,
    busy,
    canEnable: state ? remoteControlAddress(state) !== null : false,
    setEnabled,
  };
}
