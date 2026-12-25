// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Interactive Apple Silicon Inference Physics / Roofline & KV-Cache Bandwidth Simulator
// (row 3282, promoting science-001; specs/roofline-and-concurrency-bench.md).
// Offline only: zero network calls, zero fabricated benchmark numbers. Theoretical physics bounds
// are prominently badged and strictly separated from committed Measured M5 Max Receipts.
import { useMemo, useState } from "react";
import {
  APPLE_SILICON_CHIPS,
  getMeasuredM5MaxReferenceReceipts,
  KV_PRECISION_OPTIONS,
  matchAppleSiliconChip,
  ROOFLINE_CONTEXT_STEPS,
  simulateAppleSiliconRoofline,
  WEIGHT_PRECISION_OPTIONS,
} from "@orvlet/shared/roofline-simulator";
import { Badge } from "@/components/ui/badge.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import type { MachineHardwareFacts } from "@/settings/model-library/compatibilityRankingShared.js";
import { RooflineKvCurveChart, RooflinePhysicsChart } from "./RooflineSimulatorCharts.js";

function formatContextLabel(tokens: number): string {
  if (tokens <= 0) return "0 (weights exceed RAM budget)";
  return tokens >= 1024 ? `${Math.round(tokens / 1024)}K tokens` : `${tokens} tokens`;
}

export function RooflineSimulator({
  hardware,
  memoryTotalBytes,
  defaultChipId,
}: {
  readonly hardware?: MachineHardwareFacts;
  readonly memoryTotalBytes?: number;
  readonly defaultChipId?: string;
}) {
  const detected = useMemo(
    () => matchAppleSiliconChip(hardware?.chipName, memoryTotalBytes),
    [hardware?.chipName, memoryTotalBytes],
  );
  const [chipId, setChipId] = useState<string>(defaultChipId ?? detected.chip.id);
  const [ramGB, setRamGB] = useState<number>(detected.unifiedMemoryGB);
  const [architecture, setArchitecture] = useState<"dense" | "moe">("dense");
  const [activeParamsB, setActiveParamsB] = useState<number>(8);
  const [totalParamsB, setTotalParamsB] = useState<number>(30);
  const [weightPrecisionId, setWeightPrecisionId] = useState<string>("mlx-4bit");
  const [kvPrecisionId, setKvPrecisionId] = useState<string>("q8k-q4v");
  const [contextIndex, setContextIndex] = useState<number>(3); // 32K default

  const selectedChip = useMemo(
    () => APPLE_SILICON_CHIPS.find((item) => item.id === chipId) ?? detected.chip,
    [chipId, detected.chip],
  );
  const ramChoices = useMemo(() => {
    const set = new Set<number>([...selectedChip.ramOptionsGB, ramGB]);
    return [...set].sort((a, b) => a - b);
  }, [selectedChip.ramOptionsGB, ramGB]);

  const contextTokens = ROOFLINE_CONTEXT_STEPS[contextIndex] ?? 32_768;
  const effectiveTotalParamsB = architecture === "moe" ? Math.max(activeParamsB, totalParamsB) : activeParamsB;

  const result = useMemo(
    () =>
      simulateAppleSiliconRoofline({
        chipId: selectedChip.id,
        unifiedMemoryGB: ramGB,
        activeParamsB,
        totalParamsB: effectiveTotalParamsB,
        weightPrecisionId,
        kvPrecisionId,
        contextTokens,
      }),
    [selectedChip.id, ramGB, activeParamsB, effectiveTotalParamsB, weightPrecisionId, kvPrecisionId, contextTokens],
  );

  const measuredReceipts = useMemo(() => getMeasuredM5MaxReferenceReceipts().slice(0, 4), []);

  const handleChipChange = (nextChipId: string) => {
    setChipId(nextChipId);
    const nextChip = APPLE_SILICON_CHIPS.find((item) => item.id === nextChipId);
    if (nextChip && !nextChip.ramOptionsGB.includes(ramGB)) {
      setRamGB(nextChip.defaultRamGB);
    }
  };

  return (
    <SettingsGroupCard>
      <section className="@container/roofline min-w-0 space-y-4 px-4 py-4" data-testid="roofline-simulator" aria-labelledby="roofline-simulator-title">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 id="roofline-simulator-title" className="text-ui-base font-medium text-foreground">
                Apple Silicon roofline &amp; KV-cache bandwidth simulator
              </h3>
              <Badge variant="outline" data-testid="roofline-theoretical-badge">
                Theoretical Physics Estimate
              </Badge>
              {selectedChip.specBasis === "projected-estimate" ? (
                <Badge variant="secondary" data-testid="roofline-projected-chip-badge">
                  Projected chip spec
                </Badge>
              ) : null}
            </div>
            <p className="max-w-[78ch] text-ui-sm text-foreground-subtle">
              Offline first-principles model of memory-bandwidth vs. compute bounds, KV-cache growth, and context cliffs.
              {detected.detected
                ? ` Auto-matched this Mac (${hardware?.chipName ?? detected.chip.name}, ${detected.unifiedMemoryGB} GB RAM).`
                : " Choose any Apple Silicon M1–M6 profile to explore capacity."}
            </p>
          </div>
          <div className="inline-flex shrink-0 rounded-lg border border-border bg-surface p-0.5 text-ui-xs" role="group" aria-label="Model architecture">
            {(["dense", "moe"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                data-testid={`roofline-arch-${mode}`}
                aria-pressed={architecture === mode}
                onClick={() => setArchitecture(mode)}
                className={
                  architecture === mode
                    ? "rounded-md bg-background px-2.5 py-1 font-medium text-foreground"
                    : "rounded-md px-2.5 py-1 text-foreground-subtle hover:text-foreground"
                }
              >
                {mode === "dense" ? "Dense" : "MoE"}
              </button>
            ))}
          </div>
        </div>

        {/* Parameter controls */}
        <div className="grid grid-cols-1 gap-3 @lg/roofline:grid-cols-2 @3xl/roofline:grid-cols-4">
          <label className="min-w-0 space-y-1">
            <span className="block text-ui-xs font-medium text-foreground-subtle">Apple Silicon chip</span>
            <Select value={selectedChip.id} onValueChange={handleChipChange}>
              <SelectTrigger className="w-full" data-testid="roofline-chip-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {APPLE_SILICON_CHIPS.map((chip) => (
                  <SelectItem key={chip.id} value={chip.id}>
                    {chip.name} ({chip.memoryBandwidthGBps} GB/s)
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>

          <label className="min-w-0 space-y-1">
            <span className="block text-ui-xs font-medium text-foreground-subtle">Unified memory</span>
            <Select value={String(ramGB)} onValueChange={(value) => setRamGB(Number(value))}>
              <SelectTrigger className="w-full" data-testid="roofline-ram-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ramChoices.map((gb) => (
                  <SelectItem key={gb} value={String(gb)}>
                    {gb} GB unified RAM
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>

          <label className="min-w-0 space-y-1">
            <span className="block text-ui-xs font-medium text-foreground-subtle">Weight precision</span>
            <Select value={weightPrecisionId} onValueChange={setWeightPrecisionId}>
              <SelectTrigger className="w-full" data-testid="roofline-weight-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {WEIGHT_PRECISION_OPTIONS.map((option) => (
                  <SelectItem key={option.id} value={option.id}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>

          <label className="min-w-0 space-y-1">
            <span className="block text-ui-xs font-medium text-foreground-subtle">KV-cache precision</span>
            <Select value={kvPrecisionId} onValueChange={setKvPrecisionId}>
              <SelectTrigger className="w-full" data-testid="roofline-kv-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {KV_PRECISION_OPTIONS.map((option) => (
                  <SelectItem key={option.id} value={option.id}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        </div>

        {/* Interactive sliders */}
        <div className="grid grid-cols-1 gap-3 @2xl/roofline:grid-cols-3">
          <label className="min-w-0 space-y-1 rounded-lg border border-border bg-surface px-3 py-2">
            <span className="flex items-center justify-between gap-2 text-ui-xs text-foreground-subtle">
              <span className="min-w-0 truncate">{architecture === "moe" ? "Active params / token" : "Model parameters"}</span>
              <span className="shrink-0 font-mono text-foreground">{activeParamsB}B</span>
            </span>
            <input
              type="range"
              min={1}
              max={120}
              step={1}
              value={activeParamsB}
              onChange={(event) => setActiveParamsB(Number(event.target.value))}
              aria-label="Active parameters in billions"
              data-testid="roofline-active-params-slider"
              className="w-full accent-brand"
            />
          </label>

          {architecture === "moe" ? (
            <label className="min-w-0 space-y-1 rounded-lg border border-border bg-surface px-3 py-2">
              <span className="flex items-center justify-between gap-2 text-ui-xs text-foreground-subtle">
                <span className="min-w-0 truncate">Total resident MoE params</span>
                <span className="shrink-0 font-mono text-foreground">{effectiveTotalParamsB}B</span>
              </span>
              <input
                type="range"
                min={activeParamsB}
                max={500}
                step={2}
                value={effectiveTotalParamsB}
                onChange={(event) => setTotalParamsB(Number(event.target.value))}
                aria-label="Total resident MoE parameters in billions"
                data-testid="roofline-total-params-slider"
                className="w-full accent-brand"
              />
            </label>
          ) : (
            <div className="flex min-w-0 flex-col justify-center rounded-lg border border-border bg-surface px-3 py-2">
              <span className="text-ui-xs text-foreground-subtle">Chip physics spec</span>
              <span className="font-mono text-ui-sm text-foreground">
                {result.chip.memoryBandwidthGBps} GB/s · {result.chip.fp16Tflops} FP16 TFLOPS
              </span>
            </div>
          )}

          <label className="min-w-0 space-y-1 rounded-lg border border-border bg-surface px-3 py-2">
            <span className="flex items-center justify-between gap-2 text-ui-xs text-foreground-subtle">
              <span className="min-w-0 truncate">Context length (4K–256K)</span>
              <span className="shrink-0 font-mono text-foreground">{Math.round(contextTokens / 1024)}K</span>
            </span>
            <input
              type="range"
              min={0}
              max={ROOFLINE_CONTEXT_STEPS.length - 1}
              step={1}
              value={contextIndex}
              onChange={(event) => setContextIndex(Number(event.target.value))}
              aria-label="Context length step"
              data-testid="roofline-context-slider"
              className="w-full accent-brand"
            />
          </label>
        </div>

        {/* Key physics readouts */}
        <div className="grid grid-cols-1 gap-3 @sm/roofline:grid-cols-2 @3xl/roofline:grid-cols-4" data-testid="roofline-readouts">
          <div className="min-w-0 rounded-lg border border-border bg-card px-3 py-2.5">
            <p className="text-ui-xs text-foreground-subtle">Theoretical decode ceiling</p>
            <p className="font-mono text-ui-lg text-foreground" data-testid="roofline-decode-ceiling">
              {result.theoreticalDecodeTps.toFixed(1)} tok/s
            </p>
            <p className="text-ui-xs text-foreground-subtle">
              ~{result.sustainedDecodeTps.toFixed(1)} tok/s @ 75% ·{" "}
              {result.decodeRegime === "memory-bandwidth-bound" ? "Memory-bound" : "Compute-bound"}
            </p>
          </div>
          <div className="min-w-0 rounded-lg border border-border bg-card px-3 py-2.5">
            <p className="text-ui-xs text-foreground-subtle">Resident memory @ {Math.round(contextTokens / 1024)}K</p>
            <p className="font-mono text-ui-lg text-foreground" data-testid="roofline-resident-memory">
              {result.totalResidentGiB.toFixed(1)} GiB
            </p>
            <p className={result.fitsSelectedContext ? "text-ui-xs text-success" : "text-ui-xs text-destructive"}>
              {result.fitsSelectedContext
                ? `Fits ${result.usableBudgetGiB.toFixed(0)} GiB budget (KV ${result.kvCacheGiB.toFixed(1)} GiB)`
                : `Exceeds ${result.usableBudgetGiB.toFixed(0)} GiB budget`}
            </p>
          </div>
          <div className="min-w-0 rounded-lg border border-border bg-card px-3 py-2.5">
            <p className="text-ui-xs text-foreground-subtle">Memory context cliff</p>
            <p className="font-mono text-ui-base text-foreground" data-testid="roofline-memory-cliff">
              {formatContextLabel(result.memoryCliffTokens)}
            </p>
            <p className="text-ui-xs text-foreground-subtle">
              {(result.kvBytesPerToken / 1024).toFixed(0)} KiB/tok KV ({result.kvPrecision.asymmetric ? "asymmetric" : "symmetric"})
            </p>
          </div>
          <div className="min-w-0 rounded-lg border border-border bg-card px-3 py-2.5">
            <p className="text-ui-xs text-foreground-subtle">Bandwidth 50% cliff</p>
            <p className="font-mono text-ui-base text-foreground" data-testid="roofline-bandwidth-cliff">
              {formatContextLabel(result.bandwidthCliffTokens)}
            </p>
            <p className="text-ui-xs text-foreground-subtle">
              Prefill: {result.prefillRegime === "compute-bound" ? "Compute-bound" : "Memory-bound"}
            </p>
          </div>
        </div>

        {/* SVG Visualizations */}
        <div className="grid grid-cols-1 gap-3 @3xl/roofline:grid-cols-2">
          <RooflinePhysicsChart result={result} />
          <RooflineKvCurveChart result={result} />
        </div>

        {/* Explicit separation: Theoretical Physics Estimate vs Measured M5 Max Receipts */}
        <div className="min-w-0 space-y-2 rounded-lg border border-border bg-surface px-3 py-2.5" data-testid="roofline-measured-receipts">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary" data-testid="roofline-measured-badge">
                Measured M5 Max Receipts
              </Badge>
              <span className="text-ui-xs text-foreground-subtle">
                Committed same-Mac measurements (separate from the theoretical roofline estimate above)
              </span>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-2 @sm/roofline:grid-cols-2 @3xl/roofline:grid-cols-4">
            {measuredReceipts.map((receipt) => (
              <div key={receipt.family} className="min-w-0 rounded-md border border-border bg-card px-2.5 py-2">
                <p className="truncate text-ui-xs font-medium text-foreground" title={receipt.checkpoint}>
                  {receipt.displayName}
                </p>
                <p className="font-mono text-ui-sm text-foreground">
                  {receipt.decodeTps.toFixed(1)} tok/s decode
                </p>
                <p className="truncate text-ui-xs text-foreground-subtle" title={`Measured ${receipt.measuredAt.slice(0, 10)}`}>
                  {receipt.machine} · {receipt.engine}
                </p>
              </div>
            ))}
          </div>
        </div>
      </section>
    </SettingsGroupCard>
  );
}
