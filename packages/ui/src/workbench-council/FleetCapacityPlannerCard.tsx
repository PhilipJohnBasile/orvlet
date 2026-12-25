// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Fleet Concurrency Capacity & SSD Write-Amplification Planner Card (#3391).
 * Consumes @orvlet/shared/wave-a/fleet-capacity-and-effort-router directly without duplicating math.
 */
import { useMemo, useState } from "react";
import {
  fleetCapacitySchema,
  planFleetConcurrencyCapacity,
} from "@orvlet/shared/wave-a/fleet-capacity-and-effort-router";
import { cn } from "../components/lib/utils.js";
import { Badge } from "../components/ui/badge.js";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card.js";
import { SegmentedControl, type SegmentedControlOption } from "../components/ui/segmented-control.js";
import type { WorkbenchFleetCapacityInput, WorkbenchFleetPlanResult } from "./workbenchCouncilTypes.js";

export interface FleetCapacityPlannerCardProps {
  readonly input?: WorkbenchFleetCapacityInput | unknown;
  readonly plan?: WorkbenchFleetPlanResult | null;
  readonly sidecarUmaGiB?: number;
  readonly onSelectAdditionalLane?: (laneId: string, nextPlan: WorkbenchFleetPlanResult) => void;
  readonly className?: string;
}

type Verdict = "green" | "amber" | "red";

const VERDICT_TONE: Readonly<Record<Verdict, string>> = {
  green: "border-success/40 bg-success/10 text-success",
  amber: "border-warning/40 bg-warning/10 text-warning",
  red: "border-destructive/40 bg-destructive/10 text-destructive",
};

const BAR_FILL_TONE: Readonly<Record<Verdict, string>> = {
  green: "bg-success",
  amber: "bg-warning",
  red: "bg-destructive",
};

function formatGiB(value: number): string {
  if (!Number.isFinite(value)) return "0.0 GiB";
  return `${value.toFixed(1)} GiB`;
}

function formatTokensCompact(tokens: number): string {
  if (tokens >= 1024 && tokens % 1024 === 0) return `${tokens / 1024}k`;
  return tokens.toLocaleString();
}

function describeSsdReason(reason: string | null): string {
  if (reason === "invalid_ssd_counter_window") return "Invalid SSD counter window";
  if (reason === "stale_ssd_counter_window") return "Stale SSD counter window";
  if (reason === "unattributed_ssd_writes") return "Unattributed SSD writes detected";
  if (reason === "ssd_wear_budget_exceeded") return "SSD write or amplification budget exceeded";
  return "SSD wear approaching configured budget";
}

function describeInvalidPlanCode(code: string): string {
  if (code === "duplicate_fleet_model_or_lane") return "Duplicate model or lane identifier in fleet plan.";
  if (code === "unknown_fleet_model") return "Fleet lane references an unknown model.";
  if (code === "unknown_additional_lane") return "Requested scaling lane does not exist.";
  return "Invalid fleet capacity input; failing closed.";
}

function resolveStatusLabel(plan: Extract<WorkbenchFleetPlanResult, { readonly ok: true }>): string {
  if (plan.verdict === "green") return "Fit · Green";
  if (plan.verdict === "amber") return "Tight budget · Amber";
  if (plan.headroom === "red" && plan.ssd.verdict === "red") return "Overcommitted & SSD breach";
  if (plan.headroom === "red") return "Overcommitted · Red";
  return "SSD wear breach · Red";
}

export function FleetCapacityPlannerCard({
  input,
  plan: providedPlan,
  sidecarUmaGiB,
  onSelectAdditionalLane,
  className,
}: FleetCapacityPlannerCardProps) {
  const [selectedLaneOverride, setSelectedLaneOverride] = useState<string | null>(null);

  const parsedInput = useMemo<WorkbenchFleetCapacityInput | null>(() => {
    if (input === undefined || input === null) return null;
    const parsed = fleetCapacitySchema.safeParse(input);
    return parsed.success ? parsed.data : null;
  }, [input]);

  const effectiveAdditionalLaneId = useMemo<string | null>(() => {
    if (!parsedInput) return null;
    if (selectedLaneOverride && parsedInput.lanes.some((lane) => lane.id === selectedLaneOverride)) {
      return selectedLaneOverride;
    }
    return parsedInput.additionalLaneId;
  }, [parsedInput, selectedLaneOverride]);

  const activeInput = useMemo<unknown>(() => {
    if (!parsedInput) return input;
    if (!effectiveAdditionalLaneId || effectiveAdditionalLaneId === parsedInput.additionalLaneId) return parsedInput;
    return { ...parsedInput, additionalLaneId: effectiveAdditionalLaneId };
  }, [parsedInput, input, effectiveAdditionalLaneId]);

  const plan = useMemo<WorkbenchFleetPlanResult | null>(() => {
    if (activeInput !== undefined && activeInput !== null) {
      if (parsedInput && selectedLaneOverride === null && providedPlan !== undefined && providedPlan !== null) {
        return providedPlan;
      }
      return planFleetConcurrencyCapacity(activeInput);
    }
    return providedPlan ?? null;
  }, [activeInput, parsedInput, selectedLaneOverride, providedPlan]);

  const laneOptions = useMemo<readonly SegmentedControlOption<string>[]>(() => {
    if (!parsedInput || parsedInput.lanes.length <= 1) return [];
    return parsedInput.lanes.map((lane) => ({
      value: lane.id,
      label: lane.id,
      testId: `fleet-capacity-lane-option-${lane.id}`,
    }));
  }, [parsedInput]);

  const handleLaneSwitch = (laneId: string): void => {
    if (!parsedInput) return;
    setSelectedLaneOverride(laneId);
    const nextPlan = planFleetConcurrencyCapacity({ ...parsedInput, additionalLaneId: laneId });
    onSelectAdditionalLane?.(laneId, nextPlan);
  };

  if (!plan) {
    return (
      <Card
        size="sm"
        role="region"
        aria-label="Fleet concurrency capacity planner"
        data-testid="fleet-capacity-planner-card"
        data-fleet-verdict="unassessed"
        className={cn("border-card-border bg-card text-foreground", className)}
      >
        <CardHeader className="pb-2">
          <CardTitle className="text-ui-base font-semibold">Fleet capacity & SSD wear</CardTitle>
        </CardHeader>
        <CardContent>
          <p role="status" data-testid="fleet-capacity-empty" className="text-ui-sm text-foreground-subtle">
            No fleet capacity plan evaluated for this workspace yet.
          </p>
        </CardContent>
      </Card>
    );
  }

  if (!plan.ok) {
    return (
      <Card
        size="sm"
        role="region"
        aria-label="Fleet concurrency capacity planner"
        data-testid="fleet-capacity-planner-card"
        data-fleet-verdict="invalid"
        className={cn("border-card-border bg-card text-foreground", className)}
      >
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-2">
          <CardTitle className="text-ui-base font-semibold">Fleet capacity & SSD wear</CardTitle>
          <Badge variant="outline" data-testid="fleet-capacity-status-badge" className={VERDICT_TONE.red}>
            Invalid plan
          </Badge>
        </CardHeader>
        <CardContent>
          <div
            role="alert"
            data-testid="fleet-capacity-alert"
            className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-ui-xs font-medium text-destructive"
          >
            {describeInvalidPlanCode(plan.code)} (<span className="font-mono">{plan.code}</span>)
          </div>
        </CardContent>
      </Card>
    );
  }

  const planLaneById = new Map(plan.lanes.map((lane) => [lane.id, lane]));
  const activeModelIds = new Set(
    (parsedInput?.lanes ?? []).filter((lane) => lane.baseSessions > 0).map((lane) => lane.modelId),
  );
  const residentModels = (parsedInput?.models ?? []).filter((model) => activeModelIds.has(model.id));
  const residentWeightsGiB = residentModels.reduce((sum, model) => sum + model.residentWeightsGiB, 0);
  const activeKvGiB = (parsedInput?.lanes ?? []).reduce((sum, lane) => {
    const laneMetric = planLaneById.get(lane.id);
    return sum + lane.baseSessions * (laneMetric?.kvGiBPerSession ?? 0);
  }, 0);

  const maxWriteRate = parsedInput?.wear.maxWriteGiBPerHour ?? null;
  const maxWriteAmp = parsedInput?.wear.maxWriteAmplification ?? null;
  const writeRate = plan.ssd.writeGiBPerHour;
  const writeAmp = plan.ssd.amplification;
  const ratePct = maxWriteRate && writeRate !== null ? Math.min(100, Math.round((writeRate / maxWriteRate) * 100)) : null;
  const ampPct = maxWriteAmp && writeAmp !== null ? Math.min(100, Math.round((writeAmp / maxWriteAmp) * 100)) : null;
  const gaugePct = plan.ssd.verdict === "red" && ratePct === null && ampPct === null ? 100 : Math.max(ratePct ?? 0, ampPct ?? 0);

  const hasUmaWarning = plan.headroom !== "green";
  const hasSsdWarning = plan.ssd.verdict !== "green";
  const showAlert = hasUmaWarning || hasSsdWarning;
  const alertIsCritical = plan.headroom === "red" || plan.ssd.verdict === "red";

  return (
    <Card
      size="sm"
      role="region"
      aria-label="Fleet concurrency capacity planner"
      data-testid="fleet-capacity-planner-card"
      data-fleet-verdict={plan.verdict}
      data-headroom-verdict={plan.headroom}
      data-ssd-verdict={plan.ssd.verdict}
      className={cn("min-w-0 border-card-border bg-card text-foreground", className)}
    >
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-ui-base font-semibold">Fleet capacity & SSD wear</CardTitle>
          {parsedInput ? (
            <Badge variant="outline" data-testid="fleet-capacity-uma-total" className="font-mono text-ui-xs tabular-nums">
              {formatGiB(parsedInput.unifiedRamGiB)} UMA
            </Badge>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline" data-testid="fleet-capacity-status-badge" className={cn("text-ui-xs", VERDICT_TONE[plan.verdict])}>
            {resolveStatusLabel(plan)}
          </Badge>
          <Badge variant="secondary" data-testid="fleet-capacity-safe-sessions" className="font-mono text-ui-xs tabular-nums">
            {plan.maxSafeConcurrentSessions} safe · +{plan.maxAdditionalSessions} add
          </Badge>
        </div>
      </CardHeader>

      <CardContent className="space-y-3 pt-2 text-ui-sm">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg border border-border bg-surface px-2.5 py-2">
            <div className="text-ui-xs text-foreground-subtlest">Resident weights</div>
            <div data-testid="fleet-capacity-resident-weights" className="font-mono text-ui-base font-semibold tabular-nums text-foreground">
              {parsedInput ? formatGiB(residentWeightsGiB) : "Snapshot only"}
            </div>
            <div className="truncate text-ui-xs text-foreground-subtle">
              {residentModels.length > 0 ? residentModels.map((m) => m.id).join(", ") : "No active base models"}
            </div>
          </div>

          <div className="rounded-lg border border-border bg-surface px-2.5 py-2">
            <div className="text-ui-xs text-foreground-subtlest">Active KV budget</div>
            <div data-testid="fleet-capacity-kv-budget" className="font-mono text-ui-base font-semibold tabular-nums text-foreground">
              {parsedInput ? formatGiB(activeKvGiB) : `${plan.lanes.length} lanes`}
            </div>
            <div className="text-ui-xs text-foreground-subtle">N × context × KiB/tok</div>
          </div>

          <div className="rounded-lg border border-border bg-surface px-2.5 py-2">
            <div className="text-ui-xs text-foreground-subtlest">Sidecar & OS UMA reserve</div>
            <div data-testid="fleet-capacity-uma-reserve" className="font-mono text-ui-base font-semibold tabular-nums text-foreground">
              {parsedInput ? formatGiB(parsedInput.reservedGiB) : sidecarUmaGiB !== undefined ? formatGiB(sidecarUmaGiB) : "Reserved"}
            </div>
            <div className="text-ui-xs text-foreground-subtle">
              {sidecarUmaGiB !== undefined ? `Includes ${formatGiB(sidecarUmaGiB)} sidecar UMA` : "Pinned sidecar + macOS reserve"}
            </div>
          </div>

          <div className="rounded-lg border border-border bg-surface px-2.5 py-2">
            <div className="text-ui-xs text-foreground-subtlest">UMA headroom</div>
            <div data-testid="fleet-capacity-headroom" className="font-mono text-ui-base font-semibold tabular-nums text-foreground">
              {formatGiB(plan.headroomGiB)}
            </div>
            <div className="text-ui-xs text-foreground-subtle">
              {parsedInput ? `Green target > ${formatGiB(parsedInput.greenHeadroomGiB)}` : `Headroom ${plan.headroom}`}
            </div>
          </div>
        </div>

        {laneOptions.length > 0 && effectiveAdditionalLaneId ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2">
            <span className="text-ui-xs font-medium text-foreground-subtle">Scaling lane</span>
            <SegmentedControl
              label="Additional scaling lane"
              value={effectiveAdditionalLaneId}
              onValueChange={handleLaneSwitch}
              options={laneOptions}
              testId="fleet-capacity-lane-selector"
            />
          </div>
        ) : null}

        <div data-testid="fleet-capacity-lanes-list" className="space-y-1.5">
          {plan.lanes.map((laneMetric) => {
            const laneCfg = parsedInput?.lanes.find((entry) => entry.id === laneMetric.id);
            const isScalingTarget = effectiveAdditionalLaneId === laneMetric.id;
            const totalLaneKvGiB = laneCfg ? laneCfg.baseSessions * laneMetric.kvGiBPerSession : laneMetric.kvGiBPerSession;
            return (
              <div
                key={laneMetric.id}
                data-testid={`fleet-capacity-lane-${laneMetric.id}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-1.5 text-ui-xs"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono font-medium text-foreground">{laneMetric.id}</span>
                  {laneCfg ? <span className="font-mono text-foreground-subtle">{laneCfg.modelId}</span> : null}
                  {isScalingTarget ? <Badge variant="outline" className="text-ui-xs">Scale target</Badge> : null}
                </div>
                <div className="font-mono tabular-nums text-foreground-subtle">
                  {laneCfg
                    ? `${laneCfg.baseSessions} × ${formatTokensCompact(laneCfg.contextTokens)} tok × ${laneMetric.kvKiBPerToken} KiB/tok = ${formatGiB(totalLaneKvGiB)}`
                    : `${laneMetric.kvKiBPerToken} KiB/tok (${formatGiB(laneMetric.kvGiBPerSession)}/session)`}
                </div>
              </div>
            );
          })}
        </div>

        <div className="space-y-1.5 rounded-lg border border-border bg-surface px-3 py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-ui-xs font-medium text-foreground">SSD write-amplification gauge</span>
            <div className="flex flex-wrap items-center gap-2 font-mono text-ui-xs tabular-nums">
              <span data-testid="fleet-capacity-ssd-rate" className="text-foreground">
                {writeRate !== null ? `${writeRate.toFixed(1)} GiB/hr` : "Unavailable"}
                {maxWriteRate !== null ? ` / ${maxWriteRate.toFixed(1)} GiB/hr` : ""}
              </span>
              <span aria-hidden="true" className="text-border">·</span>
              <span data-testid="fleet-capacity-ssd-amplification" className="text-foreground-subtle">
                {writeAmp !== null ? `${writeAmp.toFixed(2)}× amp` : "No logical baseline"}
                {maxWriteAmp !== null ? ` (max ${maxWriteAmp.toFixed(1)}×)` : ""}
              </span>
            </div>
          </div>
          <div
            role="progressbar"
            aria-label="SSD wear and write-amplification utilization"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={gaugePct}
            data-testid="fleet-capacity-ssd-gauge"
            className="h-2 w-full overflow-hidden rounded-full bg-card"
          >
            <div
              className={cn("h-full rounded-full transition-all", BAR_FILL_TONE[plan.ssd.verdict])}
              style={{ width: `${gaugePct}%` }}
            />
          </div>
        </div>

        {showAlert ? (
          <div
            role="alert"
            aria-live="assertive"
            data-testid="fleet-capacity-alert"
            className={cn(
              "rounded-lg border px-3 py-2 text-ui-xs font-medium",
              alertIsCritical
                ? "border-destructive/40 bg-destructive/10 text-destructive"
                : "border-warning/40 bg-warning/10 text-warning",
            )}
          >
            {hasUmaWarning
              ? plan.headroom === "red"
                ? `UMA headroom breached (${formatGiB(plan.headroomGiB)}): reduce active sessions or context before scaling. `
                : `UMA headroom is tight (${formatGiB(plan.headroomGiB)}). `
              : ""}
            {hasSsdWarning ? `${describeSsdReason(plan.ssd.reason)}.` : ""}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
