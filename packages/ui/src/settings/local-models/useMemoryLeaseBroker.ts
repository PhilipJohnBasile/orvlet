/**
 * The unified-memory lease broker as Settings → Local models sees it
 * (specs/unified-memory-lease-broker.md). Main owns the broker; this hook reads its status through
 * IPlatformService when the page opens, follows Main's broadcasts and sends the user's explicit
 * commands. Platforms without `memoryLeases` get null.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { MemoryLeaseStatus } from "@orvlet/shared/memory-lease-broker";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

type Api = NonNullable<ReturnType<typeof useOptionalPlatform>>["memoryLeases"];

export interface MemoryLeaseBrokerController {
  readonly status: MemoryLeaseStatus | null;
  readonly error: string | null;
  readonly busy: boolean;
  /** Runs one command; its status answer replaces the shown status, its error is shown. */
  run(command: (api: NonNullable<Api>) => Promise<MemoryLeaseStatus>): Promise<boolean>;
  refresh(): void;
}

export function useMemoryLeaseBroker(): MemoryLeaseBrokerController | null {
  const api = useOptionalPlatform()?.memoryLeases;
  const [status, setStatus] = useState<MemoryLeaseStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A broadcast is newer than a read that was already in flight when it arrived.
  const generation = useRef(0);

  const refresh = useCallback(() => {
    if (!api) return;
    const mine = ++generation.current;
    void api.getStatus().then(
      (next) => {
        if (generation.current === mine) setStatus(next);
      },
      (reason: unknown) => {
        logger.warn("[memory-leases] reading the broker status failed", { error: String(reason) });
        setError("The memory lease broker is not available yet.");
      },
    );
  }, [api]);

  useEffect(() => {
    if (!api) return;
    const unsubscribe = api.onStatusChanged((next) => {
      generation.current += 1;
      setStatus(next);
    });
    refresh();
    return unsubscribe;
  }, [api, refresh]);

  const run = useCallback(
    async (command: (api: NonNullable<Api>) => Promise<MemoryLeaseStatus>) => {
      if (!api) return false;
      setBusy(true);
      setError(null);
      try {
        generation.current += 1;
        setStatus(await command(api));
        return true;
      } catch (reason) {
        // Main answers with one plain sentence; Electron prefixes the channel name.
        const message = reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': (Error: )?/u, "") : String(reason);
        setError(message);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [api],
  );

  return api ? { status, error, busy, run, refresh } : null;
}
