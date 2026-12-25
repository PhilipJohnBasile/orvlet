import { EngineRuntimeTelemetry } from "./EngineRuntimeTelemetry.js";
import { useDocumentVisible } from "./useDocumentVisible.js";
/**
 * Model library → Engine: the Orvlet Engine's local monitor (specs/orvlet-engine.md, "Engine
 * monitor"). Live generation rate, utilization, time to first token, requests, memory, prompt
 * cache, recent requests and the log tail. Everything shown stays on this Mac; nothing is uploaded.
 *
 * The page asks Main every 2 s (every second during generation or while the log follows new
 * entries) only while this tab is shown and the window is visible. Reading the monitor never starts
 * the engine. A failed read stops polling until Retry.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ArrowUpRightIcon, ChevronRightIcon, Loader2Icon, RefreshCwIcon } from "lucide-react";
import { formatModelDisplayName } from "@orvlet/shared";
import type { IProviderSettingsService, OrvletEngineMonitorView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { EnginePowerMode } from "../local-models/EnginePowerMode.js";
import { EngineHybridAcceleratorRow } from "../local-models/EngineHybridAcceleratorRow.js";
import { EngineLanSharingCard } from "./EngineLanSharingCard.js";
import { EngineClusterDiscoveryCard } from "./EngineClusterDiscoveryCard.v153Row583.js";
import { EngineMlxRingCard } from "./EngineMlxRingCard.row1187.js";
import { TensorParallelCard } from "./TensorParallelCard.js";
import { EngineTrustedOriginsRow } from "@/settings/model-library/EngineTrustedOriginsRow.js";
import { EngineApiKeysCard } from "./EngineApiKeysCard.js";
import { EngineLogTail } from "./EngineLogTail.js";
import {
  batchInvariantCostText,
  engineMonitorPolling,
  formatMilliseconds,
  formatPercent,
  formatRate,
  MEMORY_SEGMENT_FILL as SEGMENT_FILL,
  MEMORY_SEGMENT_SWATCH as SEGMENT_SWATCH,
  memorySegments,
  memorySegmentText,
  pressureLabel,
  rateSeries,
  shouldPollEngineMonitor,
  sparklinePoints,
} from "./engineMonitorShared.js";
import { formatBytes, formatTokens } from "./modelLibraryShared.js";
import { EngineMemoryControls } from "./EngineMemoryControls.js";
import { EngineRouterMargin } from "./EngineRouterMarginRow2544.js";
import { EngineCacheCards } from "./EngineCacheCards.js";
import { EngineSpeculativeCard } from "./EngineSpeculativeCard.js";
import { EngineSpeculativeVerificationCard } from "./EngineSpeculativeVerificationCard.js";
import { EngineUsageCard } from "./EngineUsageCard.js";
import { EngineBandwidthEstimateCard } from "./EngineBandwidthEstimateCard.js";
import { EngineResourceHudToggle } from "./EngineResourceHudToggle.js";
import { useEngineMonitorPolling } from "./useEngineMonitorPolling.js";
import { EngineResourceTimelineV153Row1289 } from "./EngineResourceTimelineV153Row1289.js";
import { EngineGpuCaptureSection } from "./EngineGpuCaptureCard.js";
import { EngineFineTuneGpuCard } from "./EngineFineTuneGpuCard.js";
import { EngineRecentRequestsCard } from "./EngineRecentRequestsCard.js";
import { TTFTDistributionCard } from "./TTFTDistributionCard.js";
import { ModelDoctorInspectorCard } from "./ModelDoctorInspectorCard.js";
import { ConcurrencyKneeCard } from "@/settings/ConcurrencyKneeCard.js";
import { UnifiedMemoryStackedBar } from "../local-models/UnifiedMemoryStackedBar.js";
import { publishObservedEngineState } from "@/status-bar/engineStateBroadcast.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";

export function EngineMonitorTab({
  active,
  refreshNonce = 0,
  onReveal,
}: {
  active: boolean;
  refreshNonce?: number;
  onReveal: (path: string) => void;
}) {
  const { providerSettingsService } = useServices();
  const documentVisible = useDocumentVisible();
  const [observation, setObservation] = useState<{
    service: IProviderSettingsService; view?: OrvletEngineMonitorView; error?: string;
  }>();
  const current = observation?.service === providerSettingsService ? observation : undefined;
  const view = current?.view;
  const error = current?.error;
  const [follow, setFollow] = useState(false);
  const cadence = engineMonitorPolling(follow);
  const onRead = useCallback((nextView: OrvletEngineMonitorView) => {
    setObservation({ service: providerSettingsService, view: nextView });
    publishObservedEngineState(nextView.state);
  }, [providerSettingsService]);
  const onError = useCallback((readError: unknown) => {
    logger.warn("[ModelLibrary] Reading the engine monitor failed", readError);
    setObservation(previous => ({ service: providerSettingsService,
      ...(previous?.service === providerSettingsService ? { view: previous.view } : {}), error: describe(readError) }));
  }, [providerSettingsService]);
  const polling = shouldPollEngineMonitor({ tabActive: active, documentVisible, failed: error !== undefined });
  const read = useEngineMonitorPolling({ service: providerSettingsService, enabled: polling,
    logLimit: cadence.logLimit, intervalMs: cadence.intervalMs, generationCadence: true, onRead, onError });
  useEffect(() => {
    if (refreshNonce > 0) void read();
  }, [refreshNonce, read]);
  const retry = () => setObservation(previous => ({ service: providerSettingsService,
    ...(previous?.service === providerSettingsService ? { view: previous.view } : {}) }));
  // Measure reference read (row 1110): one explicit action, never a background benchmark.
  const [reference, setReference] = useState<{ service: IProviderSettingsService; measuring: boolean; error?: string }>();
  const referenceState = reference?.service === providerSettingsService ? reference : undefined;
  const measureReference = useCallback(() => {
    setReference({ service: providerSettingsService, measuring: true });
    void providerSettingsService.measureOrvletEngineBandwidthReference().then(
      () => {
        setReference({ service: providerSettingsService, measuring: false });
        void read();
      },
      (measureError: unknown) => {
        logger.warn("[ModelLibrary] Measuring the reference read failed", measureError);
        setReference({ service: providerSettingsService, measuring: false, error: describe(measureError) });
      },
    );
  }, [providerSettingsService, read]);

  const snapshot = view?.snapshot;
  const state = view?.state;
  const lanSharing = <EngineLanSharingCard active={active} visible={documentVisible} />;
  const clusterDiscovery = <EngineClusterDiscoveryCard active={active} visible={documentVisible} />;

  if (!view && !error) {
    return (
      <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
        <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
        Reading the Orvlet Engine monitor…
      </p>
    );
  }

  const status = snapshot?.status ?? state?.status;
  const model = status?.model;
  const metrics = snapshot?.metrics;
  const live = metrics?.live;
  const rates = rateSeries(metrics?.recent ?? []);
  const batchInvariantCost = batchInvariantCostText(metrics?.recent ?? [], model?.batchInvariant);
  const shownRate = live?.generating ? live.tokensPerSecond : metrics?.lastGenerationTokensPerSecond;
  const segments = snapshot ? memorySegments(snapshot) : [];
  const pressure = pressureLabel(status?.conditions.memoryPressure);
  const totals = metrics?.totals;

  return (
    <div className="space-y-3" data-testid="engine-monitor">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="space-y-0.5 text-ui-sm text-foreground-subtle" data-testid="engine-monitor-state">
            {state?.process === "running" ? (
              <>
                <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <StatusDot tone="green" />
                    Running
                  </span>
                  <span>
                    on <span className="font-mono text-foreground">127.0.0.1:{state.port ?? "?"}</span>
                    {state.version ? (
                      <>
                        {" · "}
                        <span className="font-mono text-foreground">v{state.version}</span>
                      </>
                    ) : null}
                  </span>
                </p>
                <p className="text-ui-sm tabular-nums text-foreground-subtle">
                  {model ? (
                    <>
                      <span className="font-mono font-medium text-foreground" title={model.name}>
                        {formatModelDisplayName(model.name)}
                      </span>
                      {` · ${model.format.toUpperCase()} · ${formatTokens(model.contextTokens)} context · ${model.kvBits ?? 16}-bit KV`}
                    </>
                  ) : status?.loadingModel ? (
                    `Loading ${status.loadingModel}…`
                  ) : (
                    "No model loaded."
                  )}
                </p>
              </>
            ) : state?.process === "unavailable" ? (
              <p>{state.detail ?? "The Orvlet Engine is not included in this build."}</p>
            ) : (
              <p>The Orvlet Engine is not running. This page does not start it; loading a model or a request does.</p>
            )}
          </div>
          <p className="text-ui-sm text-foreground-subtlest">
            Local only: these numbers never leave this Mac.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 text-ui-sm">
          {state?.process !== "unavailable" ? (
            <EngineResourceHudToggle view={view} />
          ) : null}
          {/* The engine's routes with copyable examples (specs/engine-api-snippets.md). */}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setPendingSettingsSection("engineApi")}
            data-testid="engine-monitor-api-reference"
          >
            API reference and examples
            <ArrowUpRightIcon className="size-3.5 text-foreground-subtle" aria-hidden="true" />
          </Button>
        </div>
      </div>

      {error ? (
        <div className="flex flex-wrap items-center gap-2" role="alert">
          <p className="text-ui-sm text-destructive" data-testid="engine-monitor-error">
            {error}
          </p>
          <Button type="button" size="sm" variant="outline" onClick={retry} data-testid="engine-monitor-retry">
            <RefreshCwIcon aria-hidden="true" />
            Retry
          </Button>
        </div>
      ) : null}

      {/* Inline live power policy summary; editable in Local models (specs/orvlet-engine-power-and-diagnostics.md). */}
      <div className="border-y border-border">
        <EnginePowerMode readOnly hideHeading power={snapshot?.power} running={state?.process === "running"} />
      </div>
      <EngineMemoryControls status={status} running={state?.process === "running"} onChanged={() => void read()} />
      <details className="group border-t border-border py-2.5" data-testid="engine-advanced-acceleration">
        <summary className="-ml-1 flex cursor-pointer list-none items-center gap-1.5 text-ui-base font-medium text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon className="size-4 shrink-0 text-foreground-subtle transition-transform group-open:rotate-90" aria-hidden="true" />
          <span>Advanced acceleration (ANE + GPU hybrid &amp; FP8 attention)</span>
        </summary>
        <div className="pt-2">
          <EngineHybridAcceleratorRow status={status?.hybridAcceleration} showTopBorder={false} />
        </div>
      </details>
      <EngineRouterMargin status={status} running={state?.process === "running"} onChanged={() => void read()} />

      <EngineBandwidthEstimateCard
        estimate={snapshot?.bandwidth}
        onMeasureReference={measureReference}
        measuring={referenceState?.measuring === true}
        {...(referenceState?.error ? { measureError: referenceState.error } : {})}
        canMeasure={state?.process === "running" && live?.generating !== true}
      />

      {/* Fine-tunes run in the Python add-on, outside the Engine: their live GPU reading (row 1108). */}
      <EngineFineTuneGpuCard active={active} visible={documentVisible} />

      {metrics ? (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatTile
              label={live?.generating ? "Generating now" : "Generation"}
              value={formatRate(shownRate)}
              detail={
                live?.generating
                  ? `${live.outputTokens} tokens so far`
                  : `Median ${formatRate(metrics.medianGenerationTokensPerSecond)}${batchInvariantCost ? ` · ${batchInvariantCost}` : ""}`
              }
              testId="engine-monitor-rate"
            >
              <Sparkline values={rates} />
            </StatTile>
            <StatTile
              label="Time to first token"
              value={formatMilliseconds(metrics.lastTimeToFirstTokenMilliseconds)}
              detail={`Median ${formatMilliseconds(metrics.medianTimeToFirstTokenMilliseconds)}`}
              testId="engine-monitor-ttft"
            />
            <StatTile
              label="Requests"
              value={String(totals?.requests ?? 0)}
              detail={`${totals?.completed ?? 0} completed, ${totals?.rejected ?? 0} refused, ${totals?.failed ?? 0} failed, ${totals?.cancelled ?? 0} cancelled`}
              testId="engine-monitor-requests"
            />
            <StatTile
              label="Prompt cache"
              value={formatPercent(totals?.promptCacheReuseRatio)}
              detail={`${totals?.promptCacheHits ?? 0} of ${totals?.generationRequests ?? 0} requests reused a prefix; ${
                status?.retainedPromptTokens ?? 0
              } tokens kept${
                status?.promptCacheDisk
                  ? `; disk cache ${formatBytes(status.promptCacheDisk.usedBytes)} of ${formatBytes(status.promptCacheDisk.maxBytes)}`
                  : ""
              }`}
              testId="engine-monitor-cache"
            />
          </div>

          <SettingsGroupCard>
            <div className="space-y-2 py-3" data-testid="engine-monitor-memory">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-ui-base font-medium text-foreground">Memory</span>
                <span className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
                  <StatusDot tone={pressure.tone} />
                  {pressure.label}
                  {snapshot.system.memoryStatusLevel !== undefined && snapshot.system.memoryStatusLevel !== null
                    ? `, ${snapshot.system.memoryStatusLevel}% free as macOS sees it`
                    : ""}
                </span>
              </div>
              <div
                className="flex h-3 w-full gap-0.5 overflow-hidden rounded-sm bg-surface"
                role="img"
                aria-label={`Memory of ${formatBytes(snapshot.system.physicalBytes)}: ${segments.map(memorySegmentText).join("; ")}`}
              >
                {segments.map((segment) => (
                  <div
                    key={segment.key}
                    className={SEGMENT_FILL[segment.key]}
                    style={{ width: `${Math.max(0.5, segment.share * 100)}%` }}
                    title={memorySegmentText(segment)}
                  />
                ))}
              </div>
              <ul className="flex flex-wrap gap-x-4 gap-y-1 text-ui-sm text-foreground-subtle">
                {segments.map((segment) => (
                  <li key={segment.key} className="flex items-center gap-1.5">
                    <span className={`size-2 shrink-0 rounded-sm ${SEGMENT_SWATCH[segment.key]}`} aria-hidden="true" />
                    {memorySegmentText(segment)}
                  </li>
                ))}
              </ul>
              {status ? (
                <UnifiedMemoryStackedBar
                  budgetBytes={status.memory.budgetBytes}
                  processFootprintBytes={status.memory.processFootprintBytes}
                  modelTensorBytes={status.memory.modelTensorBytes}
                  kvCacheBytes={status.memory.kvCacheBytes}
                  reservedBytes={status.memory.reservedBytes}
                  availableBytes={status.memory.availableBytes}
                  mlxPeakBytes={status.memory.mlxPeakBytes}
                  memoryPressure={status.conditions.memoryPressure}
                />
              ) : null}
              <p className="text-ui-sm tabular-nums text-foreground-subtle">
                {[
                  `Physical ${formatBytes(snapshot.system.physicalBytes)}`,
                  status ? `engine footprint ${formatBytes(status.memory.processFootprintBytes)}` : undefined,
                  snapshot.system.metalAllocatedBytes !== undefined && snapshot.system.metalAllocatedBytes !== null
                    ? `Metal allocated ${formatBytes(snapshot.system.metalAllocatedBytes)}`
                    : undefined,
                  status?.memory.modelTensorBytes != null
                    ? `tensor buffers ${formatBytes(status.memory.modelTensorBytes)} (weights) · KV cache ${formatBytes(status.memory.kvCacheBytes ?? 0)} · scratch ${formatBytes(status.memory.scratchBytes ?? 0)}`
                    : undefined,
                  status ? `MLX peak ${formatBytes(status.memory.mlxPeakBytes)}` : undefined,
                  status ? `reserved ${formatBytes(status.memory.reservedBytes)} of a ${formatBytes(status.memory.budgetBytes)} budget` : undefined,
                  snapshot.system.swapUsedBytes ? `swap in use ${formatBytes(snapshot.system.swapUsedBytes)}` : "no swap in use",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
          </SettingsGroupCard>

          <EngineRuntimeTelemetry status={status} />
          <TTFTDistributionCard recent={metrics.recent} />
          <EngineResourceTimelineV153Row1289 sample={snapshot?.resourceUtilization} generating={live?.generating === true} />
          <EngineGpuCaptureSection status={snapshot?.gpuCapture} running={state?.process === "running"} recent={metrics.recent} onReveal={onReveal} onChanged={() => void read()} />
          <EngineSpeculativeCard status={status} />
          <EngineSpeculativeVerificationCard
            modelLabel={
              model?.draftModel ??
              (typeof model?.mtpDepth === "number" ? `Native MTP · depth ${model.mtpDepth}`
                : model?.selfSpeculation ? `Self-speculation · ${model.selfSpeculation}` : null)
            }
            verification={model?.speculativeVerification}
          />
          <EngineCacheCards snapshot={snapshot} generation={state?.generation} running={state?.process === "running"} onChanged={() => void read()} />
          <EngineRecentRequestsCard service={providerSettingsService} snapshot={snapshot} running={state?.process === "running"} onChanged={() => void read()} />
          <EngineLogTail entries={snapshot.logs} logFile={snapshot.logFile} follow={follow} onFollowChange={setFollow} onReveal={onReveal} />
        </>
      ) : null}

      <ModelDoctorInspectorCard view={view} onReveal={onReveal} />
      <ConcurrencyKneeCard
        defaultBaseUrl={state?.process === "running" && state.port ? `http://127.0.0.1:${state.port}/v1` : "http://127.0.0.1:8080/v1"}
        defaultModel={model?.id ?? ""}
        onRunSweep={providerSettingsService.runConcurrencyKneeBenchmark ? (req) => providerSettingsService.runConcurrencyKneeBenchmark!(req) : undefined}
      />
      {view?.usage ? <EngineUsageCard usage={view.usage} /> : null}
      {lanSharing}
      {clusterDiscovery}
      <EngineMlxRingCard />
      <TensorParallelCard active={active} visible={documentVisible} />
      <EngineApiKeysCard active={active} />
      <EngineTrustedOriginsRow />
    </div>
  );
}

function StatTile({ label, value, detail, testId, children }: {
  label: string; value: string; detail: string; testId: string; children?: ReactNode;
}) {
  return (
    <div className="min-w-0 space-y-1 rounded-xl border border-card-border bg-card px-4 py-3" data-testid={testId}>
      <p className="text-ui-sm text-foreground-subtle">{label}</p>
      <p className="font-mono text-ui-xl text-foreground">{value}</p>
      {children}
      <p className="text-ui-sm text-foreground-subtle">{detail}</p>
    </div>
  );
}

/** Generation rate of recent requests, oldest to newest. One series: no legend; each point has a title. */
function Sparkline({ values }: { values: readonly number[] }) {
  const width = 160;
  const height = 32;
  if (values.length < 2) {
    return <div className="h-8 text-ui-xs text-foreground-subtlest">{values.length === 1 ? "One request so far" : "No rates yet"}</div>;
  }
  const points = sparklinePoints(values, width, height);
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="h-8 w-full text-icon-blue" preserveAspectRatio="none" role="img"
      aria-label={`Generation rate of the last ${values.length} requests: ${values.map((value) => formatRate(value)).join(", ")}`}>
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth={2} vectorEffect="non-scaling-stroke" />
      {points.split(" ").map((point, index) => {
        const [x, y] = point.split(",").map(Number);
        return <circle key={index} cx={x} cy={y} r={4} fill="transparent"><title>{formatRate(values[index])}</title></circle>;
      })}
    </svg>
  );
}
