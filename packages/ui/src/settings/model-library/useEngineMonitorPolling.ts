import { useCallback, useEffect, useRef } from "react";
import type { IProviderSettingsService, OrvletEngineMonitorView } from "@orvlet/services";

interface PollingOptions {
  service: Pick<IProviderSettingsService, "getOrvletEngineMonitor">;
  enabled: boolean;
  logLimit: number;
  intervalMs: number;
  generationCadence?: boolean;
  lifetime?: number;
  onRead: (view: OrvletEngineMonitorView) => void;
  onError: (error: unknown) => void;
}

/** Serial reads belong to a committed visible owner; retired responses are never projected. */
export function useEngineMonitorPolling({
  service,
  enabled,
  logLimit,
  intervalMs,
  generationCadence,
  lifetime,
  onRead,
  onError,
}: PollingOptions): () => void {
  const refreshRef = useRef<(() => void) | null>(null);
  const inFlightRef = useRef<Promise<OrvletEngineMonitorView> | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let reading = false;
    let failed = false;
    let refreshRequested = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const read = async () => {
      if (disposed || failed || reading) return;
      reading = true;
      const previous = inFlightRef.current;
      if (previous) await previous.catch(() => undefined);
      if (disposed || failed) return;
      const request = (async () => await service.getOrvletEngineMonitor(logLimit))();
      inFlightRef.current = request;
      let nextInterval = intervalMs;
      try {
        const view = await request;
        if (disposed) return;
        if (generationCadence && view.snapshot?.metrics.live.generating) {
          nextInterval = Math.min(intervalMs, 1_000);
        }
        onRead(view);
      } catch (error) {
        if (disposed) return;
        failed = true;
        onError(error);
      } finally {
        if (inFlightRef.current === request) inFlightRef.current = null;
        reading = false;
      }
      if (disposed || failed) return;
      if (refreshRequested) {
        refreshRequested = false;
        void read();
      } else {
        timer = setTimeout(() => void read(), nextInterval);
      }
    };
    const refresh = () => {
      if (disposed || failed) return;
      if (timer !== undefined) clearTimeout(timer);
      if (reading) refreshRequested = true;
      else void read();
    };
    refreshRef.current = refresh;
    void read();
    return () => {
      disposed = true;
      if (refreshRef.current === refresh) refreshRef.current = null;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [service, enabled, logLimit, intervalMs, generationCadence, lifetime, onRead, onError]);

  return useCallback(() => refreshRef.current?.(), []);
}
