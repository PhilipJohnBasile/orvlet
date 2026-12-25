import { memo } from "react";
import { cn } from "@/components/lib/utils.js";

function formatBinaryMemory(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const gib = 1024 ** 3;
  const mib = 1024 ** 2;
  if (bytes >= gib) return `${(bytes / gib).toFixed(1)} GiB`;
  return `${Math.max(1, Math.round(bytes / mib))} MiB`;
}

export interface UnifiedMemoryBreakdown {
  weightsPct: number;
  kvCachePct: number;
  otherAppsPct: number;
  headroomPct: number;
  peakPct: number | null;
  liveBytes: number;
  engineFootprintBytes: number;
  kvBytes: number;
  otherAppsBytes: number;
  headroomBytes: number;
  budgetBytes: number;
}

export function computeUnifiedMemoryBreakdown(input: {
  budgetBytes: number;
  processFootprintBytes?: number | null;
  modelTensorBytes?: number | null;
  kvCacheBytes?: number | null;
  reservedBytes?: number | null;
  availableBytes?: number | null;
  mlxPeakBytes?: number | null;
}): UnifiedMemoryBreakdown | null {
  const budget = Math.max(0, input.budgetBytes);
  if (budget <= 0) return null;

  const footprint = Math.max(0, input.processFootprintBytes ?? 0);
  const weightsRaw =
    input.modelTensorBytes != null && input.modelTensorBytes > 0
      ? input.modelTensorBytes
      : footprint;
  const kvRaw = Math.max(
    0,
    input.kvCacheBytes != null && input.kvCacheBytes > 0
      ? input.kvCacheBytes
      : Math.max(0, (input.reservedBytes ?? 0) - weightsRaw),
  );

  const clampedWeights = Math.min(budget, weightsRaw);
  const clampedKv = Math.min(budget - clampedWeights, kvRaw);
  const used = clampedWeights + clampedKv;
  const headroom = Math.max(
    0,
    input.availableBytes != null ? Math.min(budget - used, input.availableBytes) : budget - used,
  );
  const otherAppsBytes = Math.max(0, budget - used - headroom);

  const weightsPct = clampedWeights > 0 ? Math.min(100, (clampedWeights / budget) * 100) : 0;
  const kvCachePct = clampedKv > 0 ? Math.min(100 - weightsPct, (clampedKv / budget) * 100) : 0;
  const remainingPct = Math.max(0, 100 - weightsPct - kvCachePct);
  const otherAppsPct =
    otherAppsBytes > 0 && budget - used > 0
      ? Math.min(remainingPct, (otherAppsBytes / (budget - used)) * remainingPct)
      : 0;
  const headroomPct = Math.max(0, remainingPct - otherAppsPct);

  const peakRaw = input.mlxPeakBytes ?? 0;
  const peakPct =
    peakRaw > 0 ? Math.min(99, Math.max(2, (Math.min(budget, peakRaw) / budget) * 100)) : null;

  return {
    weightsPct,
    kvCachePct,
    otherAppsPct,
    headroomPct,
    peakPct,
    liveBytes: clampedWeights,
    engineFootprintBytes: footprint,
    kvBytes: clampedKv,
    otherAppsBytes,
    headroomBytes: headroom,
    budgetBytes: budget,
  };
}

export interface UnifiedMemoryStackedBarProps {
  budgetBytes: number;
  processFootprintBytes?: number | null;
  modelTensorBytes?: number | null;
  kvCacheBytes?: number | null;
  reservedBytes?: number | null;
  availableBytes?: number | null;
  mlxPeakBytes?: number | null;
  memoryPressure?: number;
}

function UnifiedMemoryStackedBarImpl({
  budgetBytes,
  processFootprintBytes,
  modelTensorBytes,
  kvCacheBytes,
  reservedBytes,
  availableBytes,
  mlxPeakBytes,
  memoryPressure = 0,
}: UnifiedMemoryStackedBarProps) {
  const breakdown = computeUnifiedMemoryBreakdown({
    budgetBytes,
    processFootprintBytes,
    modelTensorBytes,
    kvCacheBytes,
    reservedBytes,
    availableBytes,
    mlxPeakBytes,
  });

  if (!breakdown) return null;

  const hasLoadedWeights = modelTensorBytes != null && modelTensorBytes > 0;
  const primarySegmentLabel = hasLoadedWeights ? "Active weights" : "Engine memory";

  const weightsTone =
    memoryPressure === 2
      ? "bg-destructive"
      : memoryPressure === 1
        ? "bg-warning"
        : "bg-brand";

  const kvCacheTone =
    memoryPressure === 2
      ? "bg-destructive/75"
      : memoryPressure === 1
        ? "bg-warning/75"
        : "bg-[var(--color-usage-chart-6)]";

  const engineHeadlineBytes =
    hasLoadedWeights && breakdown.engineFootprintBytes > 0
      ? breakdown.engineFootprintBytes
      : breakdown.liveBytes;

  return (
    <div className="space-y-2" data-testid="unified-memory-stacked-bar">
      <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-4" data-testid="unified-memory-summary">
        <div>
          <p className="text-ui-sm text-foreground-subtle">{hasLoadedWeights ? "Engine total" : "Engine memory"}</p>
          <p className="font-mono text-ui-base font-medium tabular-nums text-foreground">
            {formatBinaryMemory(engineHeadlineBytes)}
          </p>
        </div>
        <div>
          <p className="text-ui-sm text-foreground-subtle">Live headroom</p>
          <p className="font-mono text-ui-base font-medium tabular-nums text-foreground">
            {formatBinaryMemory(breakdown.headroomBytes)}
          </p>
        </div>
        {breakdown.peakPct !== null ? (
          <div data-testid="unified-memory-peak-tick" aria-label={`MLX peak (session) ${formatBinaryMemory(mlxPeakBytes ?? 0)}`} title="Highest MLX GPU memory observed since Engine start">
            <p className="text-ui-sm text-foreground-subtle">MLX peak (session)</p>
            <p className="font-mono text-ui-base font-medium tabular-nums text-foreground">
              {formatBinaryMemory(mlxPeakBytes ?? 0)}
            </p>
          </div>
        ) : null}
        <div>
          <p className="text-ui-sm text-foreground-subtle">Admission budget</p>
          <p className="font-mono text-ui-base font-medium tabular-nums text-foreground">
            {formatBinaryMemory(breakdown.budgetBytes)}
          </p>
        </div>
      </div>
      <div className="space-y-1">
        <div className="flex items-center justify-between text-ui-sm text-foreground-subtle">
          <span>Memory allocation</span>
        </div>
        <div className="relative h-2.5 w-full overflow-hidden rounded-full border border-input-border bg-surface">
        <div className="flex h-full w-full gap-0.5">
          {breakdown.weightsPct > 0 ? (
            <div
              data-memory-segment="weights"
              className={cn("h-full shrink-0 min-w-[14px] transition-all", weightsTone)}
              style={{ width: `${breakdown.weightsPct}%` }}
              title={`${primarySegmentLabel}: ${formatBinaryMemory(breakdown.liveBytes)}`}
            />
          ) : null}
          {breakdown.kvCachePct > 0 ? (
            <div
              data-memory-segment="kv-cache"
              className={cn("h-full shrink-0 min-w-[12px] transition-all", kvCacheTone)}
              style={{ width: `${breakdown.kvCachePct}%` }}
              title={`KV cache: ${formatBinaryMemory(breakdown.kvBytes)}`}
            />
          ) : null}
          {breakdown.otherAppsPct > 0 ? (
            <div
              data-memory-segment="other-apps"
              className="h-full bg-foreground/58 transition-all dark:bg-foreground/55"
              style={{ width: `${breakdown.otherAppsPct}%` }}
              title={`Other apps & macOS: ${formatBinaryMemory(breakdown.otherAppsBytes)}`}
            />
          ) : null}
          {breakdown.headroomPct > 0 ? (
            <div
              data-memory-segment="headroom"
              className="h-full bg-transparent"
              style={{ width: `${breakdown.headroomPct}%` }}
              title={`Headroom: ${formatBinaryMemory(breakdown.headroomBytes)}`}
            />
          ) : null}
        </div>
      </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-ui-sm tabular-nums text-foreground-subtle" data-testid="unified-memory-caption">
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
          <span className="inline-flex items-center gap-1.5">
            <span className={cn("size-2 rounded-full", weightsTone)} aria-hidden="true" />
            <span>{primarySegmentLabel}</span>
            <span className="font-medium text-foreground">{formatBinaryMemory(breakdown.liveBytes)}</span>
          </span>
          {breakdown.kvBytes > 0 ? (
            <span className="inline-flex items-center gap-1.5">
              <span className={cn("size-2 rounded-full", kvCacheTone)} aria-hidden="true" />
              <span>KV cache</span>
              <span className="font-medium text-foreground">{formatBinaryMemory(breakdown.kvBytes)}</span>
            </span>
          ) : null}
          {breakdown.otherAppsBytes > 0 ? (
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-full bg-foreground/58 dark:bg-foreground/55" aria-hidden="true" />
              <span>Other apps</span>
              <span className="font-medium text-foreground">{formatBinaryMemory(breakdown.otherAppsBytes)}</span>
            </span>
          ) : null}
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full border border-input-border bg-surface" aria-hidden="true" />
            <span>Headroom</span>
            <span className="font-medium text-foreground">{formatBinaryMemory(breakdown.headroomBytes)}</span>
          </span>
        </div>
        {memoryPressure > 0 ? (
          <span className={cn("text-ui-sm font-medium", memoryPressure === 2 ? "text-destructive" : "text-warning")}>
            {memoryPressure === 2 ? "Critical memory pressure" : "Memory pressure warning"}
          </span>
        ) : null}
      </div>
    </div>
  );
}

export const UnifiedMemoryStackedBar = memo(UnifiedMemoryStackedBarImpl);
