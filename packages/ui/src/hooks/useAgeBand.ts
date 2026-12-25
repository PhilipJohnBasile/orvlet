import { useCallback, useEffect, useState } from "react";
import type { AgeBand, AgeBandView } from "@orvlet/shared/age-band";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

/**
 * The optional self-declared age band of this Mac (specs/age-band-row1530.md). The Host owns the
 * file and the gate; this hook only renders `ageBandView` and asks for changes.
 */
type SystemServiceLike = {
  getAgeBand?: () => Promise<AgeBandView>;
  declareAgeBand?: (band: AgeBand) => Promise<AgeBandView>;
  removeAgeBand?: () => Promise<AgeBandView>;
};

export function useAgeBand() {
  const systemService = (useOptionalBaseWorkspaceServices()?.systemService ?? null) as SystemServiceLike | null;
  const unavailable = typeof systemService?.getAgeBand !== "function";
  const [view, setView] = useState<AgeBandView | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!systemService || unavailable) return;
    let cancelled = false;
    systemService
      .getAgeBand!()
      .then((next) => {
        if (!cancelled) setView(next);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError("Could not read the age band.");
        logger.warn("[age-band] reading the age band failed", {
          error: cause instanceof Error ? cause.message : String(cause),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [systemService, unavailable]);

  const declare = useCallback(
    async (band: AgeBand) => {
      if (typeof systemService?.declareAgeBand !== "function") return;
      setView(await systemService.declareAgeBand(band));
      setError(null);
    },
    [systemService],
  );

  const remove = useCallback(async () => {
    if (typeof systemService?.removeAgeBand !== "function") return;
    setView(await systemService.removeAgeBand());
    setError(null);
  }, [systemService]);

  return { view, unavailable, error, declare, remove };
}
