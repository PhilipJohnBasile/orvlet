import { useCallback, useEffect, useState } from "react";
import type { GeneratedMotionBvh, MotionSurfaceAvailability } from "@orvlet/services";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

/**
 * Text-to-motion from a user-placed model (specs/motion-generation-row1454.md). The Host admits
 * the placed manifest and generates; with no model placed this hook offers no generation.
 */
type SystemServiceLike = {
  getMotionGenerationAvailability?: () => Promise<MotionSurfaceAvailability>;
  generateMotionBvh?: (request: { prompt: string; durationSeconds: number }) => Promise<GeneratedMotionBvh>;
};

export function useMotionGeneration() {
  const systemService = (useOptionalBaseWorkspaceServices()?.systemService ?? null) as SystemServiceLike | null;
  const unavailable = typeof systemService?.getMotionGenerationAvailability !== "function";
  const [availability, setAvailability] = useState<MotionSurfaceAvailability | null>(null);

  useEffect(() => {
    if (!systemService || unavailable) return;
    let cancelled = false;
    systemService
      .getMotionGenerationAvailability!()
      .then((next) => {
        if (!cancelled) setAvailability(next);
      })
      .catch((cause: unknown) => {
        logger.warn("[motion-generation] reading model availability failed", {
          error: cause instanceof Error ? cause.message : String(cause),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [systemService, unavailable]);

  const generate = useCallback(
    async (prompt: string, durationSeconds: number): Promise<GeneratedMotionBvh | null> => {
      if (typeof systemService?.generateMotionBvh !== "function") return null;
      return systemService.generateMotionBvh({ prompt, durationSeconds });
    },
    [systemService],
  );

  return { availability, unavailable, generate };
}
