import { EngineSiliconDetails } from "./EngineSiliconDetails.js";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { XIcon } from "lucide-react";
import type { OrvletEngineMonitorView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { useEngineMonitorPolling } from "./useEngineMonitorPolling.js";
import { formatRate } from "./engineMonitorShared.js";
import { formatBytes } from "./modelLibraryShared.js";
import {
  closeEngineResourceHud,
  failEngineResourceHud,
  getEngineResourceHudState,
  retryEngineResourceHud,
  subscribeEngineResourceHud,
  updateEngineResourceHud,
} from "./engineResourceHudState.js";

const REFRESH_INTERVAL_MS = 2_000;

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState !== "hidden",
  );
  useEffect(() => {
    if (typeof document === "undefined") return;
    const update = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

function thermalStateLabel(state: number | null | undefined): string {
  switch (state) {
    case 0:
      return "Nominal";
    case 1:
      return "Fair";
    case 2:
      return "Serious";
    case 3:
      return "Critical";
    default:
      return "Not reported";
  }
}

/** Row 1289 best-effort GPU sample (system-wide IORegistry value), shown only while generating. */
export function gpuUtilizationLabel(view: OrvletEngineMonitorView | undefined): string {
  const snapshot = view?.snapshot;
  const percent = snapshot?.metrics.live.generating
    ? snapshot.resourceUtilization?.gpuPercent
    : undefined;
  return typeof percent === "number" && Number.isFinite(percent)
    ? `${Math.round(percent)}% (best effort)`
    : "Not reported";
}

/** macOS has no public API for degrees; only the categorical thermal state is shown. */
export const TEMPERATURE_UNAVAILABLE_LABEL = "Not available on macOS (see thermal state)";

/** Row 3010: the detected chip line. A simulated profile is always named as simulated. */
export function chipProfileLabel(
  chip:
    | {
        name: string;
        simulated: boolean;
        isMacBookNeo: boolean;
        gpuCores?: number | null;
        memoryBytes?: number | null;
      }
    | null
    | undefined,
): string {
  if (!chip) return "Not reported";
  const cores = typeof chip.gpuCores === "number" ? `, ${chip.gpuCores}-core GPU` : "";
  const memory =
    typeof chip.memoryBytes === "number"
      ? `, ${Math.round(chip.memoryBytes / 1024 ** 3)} GB`
      : "";
  return `${chip.name}${cores}${memory}${chip.isMacBookNeo ? " · MacBook Neo tuned" : ""}${
    chip.simulated ? " (simulated)" : ""
  }`;
}

function monitorStateLabel(view: OrvletEngineMonitorView | undefined): string {
  if (!view) return "Waiting for a monitor reading";
  switch (view.state.process) {
    case "running":
      return view.snapshot?.metrics.live.generating ? "Generating" : "Engine running";
    case "starting":
      return "Engine starting";
    case "failed":
      return "Engine stopped with an error";
    case "unavailable":
      return "Engine unavailable in this build";
    default:
      return "Engine stopped";
  }
}

function ResourceValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-lg bg-surface px-2 py-1.5">
      <dt className="truncate text-ui-xs text-foreground-subtle">{label}</dt>
      <dd className="truncate text-ui-sm font-medium text-foreground" title={value}>
        {value}
      </dd>
    </div>
  );
}

export function EngineResourceHudPanel({
  view,
  error,
  onRetry,
  onClose,
}: {
  view?: OrvletEngineMonitorView;
  error?: string;
  onRetry: () => void;
  onClose: () => void;
}) {
  const snapshot = view?.snapshot;
  const status = snapshot?.status ?? view?.state.status;
  const memory = snapshot?.system;
  const temperature = TEMPERATURE_UNAVAILABLE_LABEL;
  const gpuUtilization = gpuUtilizationLabel(view);
  return (
    <section
      aria-label="Orvlet Engine resource HUD"
      className="fixed bottom-4 right-4 z-50 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-popover-border bg-popover p-3 text-foreground shadow-lg"
      data-testid="engine-resource-hud"
      role="region"
    >
      <header className="mb-2 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate text-ui-base font-medium">Engine resources</h2>
          <p
            className="truncate text-ui-xs text-foreground-subtle"
            data-testid="engine-resource-hud-state"
          >
            {monitorStateLabel(view)}
            {status?.model?.name ? ` · ${status.model.name}` : ""}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={onClose}
          aria-label="Close resource HUD"
        >
          <XIcon aria-hidden="true" className="size-4" />
          <span className="sr-only">Close</span>
        </Button>
      </header>

      {error ? (
        <div className="mb-2 flex items-center justify-between gap-2" role="alert">
          <p
            className="min-w-0 text-ui-xs text-destructive"
            data-testid="engine-resource-hud-error"
          >
            {error}
          </p>
          <Button type="button" size="sm" variant="outline" onClick={onRetry}>
            Retry
          </Button>
        </div>
      ) : null}

      <dl className="grid grid-cols-2 gap-2">
        <ResourceValue
          label="Generation rate"
          value={
            snapshot?.metrics.live.generating
              ? formatRate(snapshot.metrics.live.tokensPerSecond)
              : "Idle"
          }
        />
        <ResourceValue label="GPU utilization" value={gpuUtilization} />
        <ResourceValue label="Temperature" value={temperature} />
        <ResourceValue
          label="Thermal state"
          value={thermalStateLabel(status?.conditions.thermalState)}
        />
        <ResourceValue label="Chip profile" value={chipProfileLabel(status?.chip)} />
        <ResourceValue label="Physical RAM" value={formatBytes(memory?.physicalBytes)} />
        <ResourceValue label="Available RAM" value={formatBytes(memory?.availableBytes)} />
        <ResourceValue
          label="Engine footprint"
          value={formatBytes(status?.memory.processFootprintBytes)}
        />
        <ResourceValue label="Metal memory" value={formatBytes(memory?.metalAllocatedBytes)} />
        <ResourceValue
          label="Metal working set"
          value={formatBytes(memory?.metalRecommendedWorkingSetBytes)}
        />
      </dl>
      <EngineSiliconDetails status={status} />
      <p className="mt-2 text-ui-xs text-foreground-subtle">
        Metal memory is an allocation measurement, not a dedicated VRAM reading. GPU utilization is
        the system-wide best-effort reading while the Engine generates. macOS reports no temperature
        in degrees; the thermal state is shown instead.
      </p>
    </section>
  );
}

export function EngineResourceHudHost() {
  const state = useSyncExternalStore(
    subscribeEngineResourceHud,
    getEngineResourceHudState,
    getEngineResourceHudState,
  );
  const { providerSettingsService } = useServices();
  const documentVisible = useDocumentVisible();

  const onRead = useCallback(
    (view: OrvletEngineMonitorView) => {
      updateEngineResourceHud(view, state.lifetime);
    },
    [state.lifetime],
  );
  const onError = useCallback(
    (error: unknown) => {
      logger.warn("[EngineResourceHud] Reading the Engine monitor failed", error);
      failEngineResourceHud(describe(error), state.lifetime);
    },
    [state.lifetime],
  );
  useEngineMonitorPolling({
    service: providerSettingsService,
    enabled: state.open && documentVisible && !state.error,
    lifetime: state.lifetime,
    logLimit: 0,
    intervalMs: REFRESH_INTERVAL_MS,
    onRead,
    onError,
  });

  if (!state.open) return null;
  const panel = (
    <EngineResourceHudPanel
      view={state.view}
      error={state.error}
      onRetry={retryEngineResourceHud}
      onClose={closeEngineResourceHud}
    />
  );
  // Outside the workspace surface, which is transparent and inert while Settings is shown.
  return typeof document === "undefined" ? panel : createPortal(panel, document.body);
}
