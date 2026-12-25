/**
 * Developer tools → Metal GPU capture (row 1346; specs/orvlet-engine-power-and-diagnostics.md,
 * "Metal GPU trace capture"). The same card as Settings → Model library → Engine, next to the
 * latency waterfall, so a captured request's trace is shown on its waterfall row. The Engine
 * monitor stays the single owner of capture state; this pane only reads it while it is shown and
 * the window is visible, and reading never starts the engine.
 */
import { useCallback, useState } from "react";
import type { OrvletEngineMonitorView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { EngineGpuCaptureSection } from "@/settings/model-library/EngineGpuCaptureCard.js";
import { useDocumentVisible } from "@/settings/model-library/useDocumentVisible.js";
import { useEngineMonitorPolling } from "@/settings/model-library/useEngineMonitorPolling.js";

/** How often Developer tools reads the engine monitor while shown (the Engine page reads every 2 s). */
export const DEVELOPER_GPU_CAPTURE_POLL_MS = 2_000;

/** The engine monitor's GPU capture view while Developer tools is shown and the window is visible. */
export function useDeveloperGpuCapture(enabled: boolean) {
  const { providerSettingsService } = useServices();
  const visible = useDocumentVisible();
  const [view, setView] = useState<OrvletEngineMonitorView>();
  const [failed, setFailed] = useState(false);
  const onRead = useCallback((next: OrvletEngineMonitorView) => setView(next), []);
  const onError = useCallback((error: unknown) => {
    logger.warn("[DeveloperTools] Reading the engine monitor for GPU capture failed", error);
    setFailed(true);
  }, []);
  const read = useEngineMonitorPolling({
    service: providerSettingsService,
    enabled: enabled && visible && !failed,
    logLimit: 0,
    intervalMs: DEVELOPER_GPU_CAPTURE_POLL_MS,
    onRead,
    onError,
  });
  return {
    status: view?.snapshot?.gpuCapture,
    running: view?.state?.process === "running",
    recent: view?.snapshot?.metrics.recent ?? [],
    failed,
    retry: () => setFailed(false),
    read,
  };
}

/** Reveal in Finder for a GPU trace; failures are reported in the pane, never thrown. */
export function useRevealTrace() {
  const platform = usePlatform();
  const [error, setError] = useState<string>();
  const reveal = useCallback(
    (path: string) => {
      setError(undefined);
      void platform.openInFileManager(path).then(
        (result) => {
          if (!result.success) setError(`Could not show ${path} in Finder: ${result.error ?? "unknown error"}`);
        },
        (cause: unknown) => setError(`Could not show ${path} in Finder: ${String(cause)}`),
      );
    },
    [platform],
  );
  return { reveal, error };
}

export function DeveloperToolsGpuCaptureSection({
  capture,
  onReveal,
  revealError,
}: {
  capture: ReturnType<typeof useDeveloperGpuCapture>;
  onReveal: (path: string) => void;
  revealError?: string;
}) {
  return (
    <section className="space-y-2" data-testid="developer-tools-gpu-capture">
      <EngineGpuCaptureSection
        status={capture.status}
        running={capture.running}
        recent={capture.recent}
        onReveal={onReveal}
        onChanged={capture.read}
      />
      {capture.failed ? (
        <p role="alert" className="text-ui-xs text-foreground-subtle">
          Could not read the Orvlet Engine monitor.{" "}
          <Button type="button" size="sm" variant="link" className="h-auto p-0 text-ui-xs" onClick={capture.retry}>
            Retry
          </Button>
        </p>
      ) : null}
      {revealError ? (
        <p role="alert" className="text-ui-xs text-destructive">
          {revealError}
        </p>
      ) : null}
    </section>
  );
}
