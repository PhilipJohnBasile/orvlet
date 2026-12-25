import { useCallback, useEffect, useState } from "react";
import type { AppleConnectorsStatus } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

/**
 * Apple data connector status from the desktop main process (specs/apple-connectors.md). Null on
 * the web client. Re-read on window focus and every `pollMs` while the settings section is open,
 * so a change made in System Settings shows up without a restart. Reading never prompts.
 */
export function useAppleConnectorsStatus(options: { pollMs?: number } = {}): {
  status: AppleConnectorsStatus | null;
  available: boolean;
  refresh: () => Promise<void>;
} {
  const platform = useOptionalPlatform();
  const [status, setStatus] = useState<AppleConnectorsStatus | null>(null);
  const available = Boolean(platform?.getAppleConnectorsStatus);

  const refresh = useCallback(async () => {
    if (!platform?.getAppleConnectorsStatus) return;
    try {
      setStatus(await platform.getAppleConnectorsStatus());
    } catch (error) {
      logger.warn("[apple-connectors] status read failed", error);
    }
  }, [platform]);

  useEffect(() => {
    if (!available) return;
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    const timer = options.pollMs ? window.setInterval(() => void refresh(), options.pollMs) : undefined;
    return () => {
      window.removeEventListener("focus", onFocus);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [available, options.pollMs, refresh]);

  return { status, available, refresh };
}
