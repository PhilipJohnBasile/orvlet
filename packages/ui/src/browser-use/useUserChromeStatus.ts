import { useCallback, useEffect, useState } from "react";
import type { UserChromeExtensionPairing, UserChromeStatus } from "@orvlet/shared";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

/**
 * Status of the connection to the user's Chrome (specs/browser-use.md, "Your Chrome"). Main owns
 * the connection; this hook only mirrors its broadcasts and forwards the user's commands.
 */
export function useUserChromeStatus(): {
  available: boolean;
  status: UserChromeStatus | null;
  busy: boolean;
  launch: () => Promise<void>;
  connect: (port: number) => Promise<void>;
  disconnect: () => Promise<void>;
  grantSite: (site: string) => Promise<void>;
  revokeSite: (site: string) => Promise<void>;
  prepareExtension: () => Promise<UserChromeExtensionPairing | null>;
} {
  const platform = usePlatform();
  const [status, setStatus] = useState<UserChromeStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const available = typeof platform.getUserChromeStatus === "function";

  useEffect(() => {
    if (!platform.getUserChromeStatus) return;
    let disposed = false;
    void platform
      .getUserChromeStatus()
      .then((next) => {
        if (!disposed) setStatus(next);
      })
      .catch((error: unknown) => {
        logger.warn("[user-chrome] reading the status failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    const unsubscribe = platform.onUserChromeStatus?.((next) => setStatus(next)) ?? (() => {});
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [platform]);

  const run = useCallback(async (action: (() => Promise<UserChromeStatus>) | undefined) => {
    if (!action) return;
    setBusy(true);
    try {
      setStatus(await action());
    } finally {
      setBusy(false);
    }
  }, []);

  return {
    available,
    status,
    busy,
    launch: () => run(platform.launchUserChrome?.bind(platform)),
    connect: (port) =>
      run(platform.connectUserChrome ? () => platform.connectUserChrome!(port) : undefined),
    disconnect: () => run(platform.disconnectUserChrome?.bind(platform)),
    grantSite: (site) =>
      run(platform.grantUserChromeSite ? () => platform.grantUserChromeSite!(site) : undefined),
    revokeSite: (site) =>
      run(platform.revokeUserChromeSite ? () => platform.revokeUserChromeSite!(site) : undefined),
    prepareExtension: async () => {
      if (!platform.prepareUserChromeExtension) return null;
      setBusy(true);
      try {
        return await platform.prepareUserChromeExtension();
      } finally {
        setBusy(false);
      }
    },
  };
}
