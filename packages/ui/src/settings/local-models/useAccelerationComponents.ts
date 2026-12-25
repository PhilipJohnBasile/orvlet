/**
 * Hook for Settings → Local models → Model acceleration components
 * (specs/acceleration-component-provenance-row3250.md). Main owns all records, companion-terms
 * consents, and files; this hook reads status via IPlatformService and follows broadcasts without looping.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AccelerationComponentsStatus } from "@orvlet/shared/acceleration-components";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

export type AccelerationComponentsApi = NonNullable<
  NonNullable<ReturnType<typeof useOptionalPlatform>>["accelerationComponents"]
>;

export interface AccelerationComponentsController {
  readonly status: AccelerationComponentsStatus | null;
  readonly api: AccelerationComponentsApi;
  run(
    command: (api: AccelerationComponentsApi) => Promise<AccelerationComponentsStatus>,
  ): Promise<AccelerationComponentsStatus>;
  refresh(): void;
}

export function plainAccelerationError(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String(reason);
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/u, "");
}

export function useAccelerationComponents(): AccelerationComponentsController | null {
  const api = useOptionalPlatform()?.accelerationComponents;
  const [status, setStatus] = useState<AccelerationComponentsStatus | null>(null);
  const generation = useRef(0);

  const refresh = useCallback(() => {
    if (!api) return;
    const requested = generation.current;
    void api
      .getStatus()
      .then((next) => {
        if (generation.current === requested) setStatus(next);
      })
      .catch((error: unknown) =>
        logger.warn("[useAccelerationComponents] Reading acceleration components failed", error),
      );
  }, [api]);

  useEffect(() => {
    if (!api) {
      setStatus(null);
      return;
    }
    let disposed = false;
    const unsubscribe = api.onStatusChanged((next) => {
      if (disposed) return;
      generation.current += 1;
      setStatus(next);
    });
    refresh();
    return () => {
      disposed = true;
      generation.current += 1;
      unsubscribe();
    };
  }, [api, refresh]);

  const run = useCallback(
    async (command: (client: AccelerationComponentsApi) => Promise<AccelerationComponentsStatus>) => {
      if (!api) throw new Error("Acceleration component management is not available here.");
      try {
        const next = await command(api);
        generation.current += 1;
        setStatus(next);
        return next;
      } catch (error) {
        refresh();
        throw new Error(plainAccelerationError(error));
      }
    },
    [api, refresh],
  );

  return useMemo(() => (api ? { status, api, run, refresh } : null), [api, status, run, refresh]);
}
