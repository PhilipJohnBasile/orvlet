import { useCallback, useEffect, useState } from "react";
import type { ComputerUseStatus } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

/**
 * Computer Use status from the desktop main process (specs/computer-use.md). Returns null on the
 * web client, where the platform has no Computer Use. `pollMs` re-checks the macOS permissions
 * while a caller (the settings section) is open, so a change made in System Settings shows up
 * without a restart; the status is also re-read when the window regains focus.
 */
export function useComputerUseStatus(options: { pollMs?: number } = {}): {
  status: ComputerUseStatus | null;
  refresh: () => Promise<void>;
} {
  const platform = useOptionalPlatform();
  const [status, setStatus] = useState<ComputerUseStatus | null>(null);
  const available = Boolean(platform?.getComputerUseStatus);

  const refresh = useCallback(async () => {
    if (!platform?.getComputerUseStatus) return;
    try {
      setStatus(await platform.getComputerUseStatus());
    } catch (error) {
      logger.warn("[computer-use] status read failed", error);
    }
  }, [platform]);

  useEffect(() => {
    if (!available) return;
    void refresh();
    const unsubscribe = platform?.onComputerUseStatusChanged?.((next) => setStatus(next));
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    const timer = options.pollMs ? window.setInterval(() => void refresh(), options.pollMs) : undefined;
    return () => {
      unsubscribe?.();
      window.removeEventListener("focus", onFocus);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [available, options.pollMs, platform, refresh]);

  return { status, refresh };
}
