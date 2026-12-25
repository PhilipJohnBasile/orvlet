// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Compact header status badges: TerminalFidelityBadge (#3394) with optional interactive caution
 * acknowledgment, and PowerAndFleetStatusPill (#3406, #3391).
 */
import { useMemo } from "react";
import type {
  PowerBudgetDecision,
  PowerPauseReason,
  PowerSource,
  RecommendedModelTier,
  ThermalState,
} from "@orvlet/shared/workbench/power-budget-governor";
import type { TerminalFidelityBadge as TerminalFidelityLevel } from "@orvlet/shared/wave-a/quant-badges-holo4-and-vault";
import { cn } from "../components/lib/utils.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import {
  buildWorkbenchTerminalFidelitySnapshot,
  type WorkbenchPowerAndFleetStatus,
  type WorkbenchTerminalFidelitySnapshot,
} from "./workbenchCouncilTypes.js";

export interface TerminalFidelityBadgeProps {
  readonly assessment?: WorkbenchTerminalFidelitySnapshot | null;
  readonly classificationInput?: unknown;
  readonly badge?: TerminalFidelityLevel;
  readonly reason?: string;
  readonly modelId?: string;
  readonly effectiveBitsPerWeight?: number;
  readonly autonomousShellMode?: boolean;
  readonly guidance?: string;
  readonly cautionConfirmed?: boolean;
  readonly onConfirmCaution?: (confirmed: boolean) => void;
  readonly className?: string;
}

const FIDELITY_DISPLAY: Readonly<Record<TerminalFidelityLevel, { readonly label: string; readonly tone: string }>> = {
  terminal_safe: { label: "Terminal safe", tone: "border-success/40 bg-success/10 text-success" },
  caution: { label: "Caution (unverified)", tone: "border-warning/40 bg-warning/10 text-warning" },
  unsafe_for_autonomous_shell: {
    label: "Unsafe for autonomous shell",
    tone: "border-destructive/40 bg-destructive/10 text-destructive",
  },
};

function resolveFidelitySnapshot(props: TerminalFidelityBadgeProps): WorkbenchTerminalFidelitySnapshot | null {
  if (props.assessment) return props.assessment;
  if (props.classificationInput !== undefined) {
    return buildWorkbenchTerminalFidelitySnapshot({
      ...(props.modelId ? { modelId: props.modelId } : {}),
      classificationInput: props.classificationInput,
      autonomousShellMode: props.autonomousShellMode,
    });
  }
  if (!props.badge) return null;
  const admissionDecision = props.badge === "terminal_safe" ? "allow" : props.badge === "caution" ? "warn" : "block";
  const defaultGuidance =
    props.badge === "unsafe_for_autonomous_shell"
      ? "Autonomous shell blocked: sub-3-bit or unsafe quantization fails terminal fidelity guard."
      : props.badge === "caution"
        ? "Unverified quantization fidelity: confirm shell actions interactively."
        : "Checkpoint passed terminal fidelity gates and is cleared for autonomous shell.";
  return {
    ...(props.modelId ? { modelId: props.modelId } : {}),
    ...(props.effectiveBitsPerWeight !== undefined ? { effectiveBitsPerWeight: props.effectiveBitsPerWeight } : {}),
    badge: props.badge,
    reason: props.reason ?? (props.badge === "terminal_safe" ? "fidelity_gate_met" : "unverified_quantization_fidelity"),
    autonomousShellMode: Boolean(props.autonomousShellMode),
    autonomousShellAllowed: props.badge === "terminal_safe",
    admissionDecision,
    guidance: props.guidance ?? defaultGuidance,
  };
}

export function TerminalFidelityBadge(props: TerminalFidelityBadgeProps) {
  const {
    assessment,
    classificationInput,
    badge,
    reason,
    modelId,
    effectiveBitsPerWeight,
    autonomousShellMode,
    guidance,
    cautionConfirmed = false,
    onConfirmCaution,
    className,
  } = props;

  const resolved = useMemo(
    () =>
      resolveFidelitySnapshot({
        assessment,
        classificationInput,
        badge,
        reason,
        modelId,
        effectiveBitsPerWeight,
        autonomousShellMode,
        guidance,
      }),
    [assessment, classificationInput, badge, reason, modelId, effectiveBitsPerWeight, autonomousShellMode, guidance],
  );

  if (!resolved) {
    return (
      <div
        role="status"
        aria-live="polite"
        data-testid="terminal-fidelity-badge"
        data-fidelity-badge="unassessed"
        data-admission="warn"
        className={cn(
          "inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1 text-ui-xs text-foreground-subtle",
          className,
        )}
      >
        <span>Terminal fidelity unassessed</span>
      </div>
    );
  }

  const meta = FIDELITY_DISPLAY[resolved.badge];
  const isBlocked = resolved.badge === "unsafe_for_autonomous_shell";
  const isCaution = resolved.badge === "caution";
  const showShellWarning = isBlocked || (resolved.autonomousShellMode && !resolved.autonomousShellAllowed);
  const bpwLabel =
    resolved.effectiveBitsPerWeight !== undefined
      ? `${Number.isInteger(resolved.effectiveBitsPerWeight) ? resolved.effectiveBitsPerWeight : resolved.effectiveBitsPerWeight.toFixed(1)} bpw`
      : null;

  return (
    <div
      role={showShellWarning ? "alert" : "status"}
      aria-live={showShellWarning ? "assertive" : "polite"}
      aria-label={`Terminal quantization fidelity: ${meta.label}${showShellWarning ? `. ${resolved.guidance}` : ""}`}
      data-testid="terminal-fidelity-badge"
      data-fidelity-badge={resolved.badge}
      data-admission={resolved.admissionDecision}
      data-autonomous-shell={String(resolved.autonomousShellMode)}
      data-caution-confirmed={isCaution ? String(cautionConfirmed) : undefined}
      className={cn(
        "inline-flex flex-wrap items-center gap-1.5 rounded-lg border px-2.5 py-1 text-ui-xs font-medium",
        meta.tone,
        className,
      )}
    >
      <span data-testid="terminal-fidelity-label">{meta.label}</span>
      {bpwLabel ? (
        <span data-testid="terminal-fidelity-bpw" className="font-mono tabular-nums">
          {bpwLabel}
        </span>
      ) : null}
      {resolved.modelId ? (
        <span data-testid="terminal-fidelity-model" className="font-mono text-foreground-subtle">
          {resolved.modelId}
        </span>
      ) : null}
      {showShellWarning ? (
        <span
          data-testid="terminal-fidelity-shell-warning"
          className={cn(
            "rounded-md border px-1.5 py-0.5 text-ui-xs",
            isBlocked
              ? "border-destructive/40 bg-destructive/15 text-destructive"
              : "border-warning/40 bg-warning/15 text-warning",
          )}
        >
          {isBlocked ? "Autonomous shell blocked" : "Interactive confirmation required"}: {resolved.guidance}
        </span>
      ) : null}
      {isCaution && onConfirmCaution ? (
        <Button
          type="button"
          size="xs"
          variant={cautionConfirmed ? "selected" : "outline"}
          aria-pressed={cautionConfirmed}
          data-testid="terminal-fidelity-caution-confirm"
          onClick={() => onConfirmCaution(!cautionConfirmed)}
          className="h-5 px-1.5 text-ui-xs"
        >
          {cautionConfirmed ? "Caution confirmed" : "Confirm caution"}
        </Button>
      ) : null}
    </div>
  );
}

export interface PowerAndFleetStatusPillProps {
  readonly status?: WorkbenchPowerAndFleetStatus | null;
  readonly powerDecision?: PowerBudgetDecision | null;
  readonly powerSource?: PowerSource;
  readonly thermalState?: ThermalState;
  readonly fleetVerdict?: "green" | "amber" | "red" | null;
  readonly activeConcurrencyLanes?: number;
  readonly maxSafeConcurrentSessions?: number | null;
  readonly ssdVerdict?: "green" | "amber" | "red" | null;
  readonly ssdWriteGiBPerHour?: number | null;
  readonly ssdReason?: string | null;
  readonly className?: string;
}

const TIER_LABELS: Readonly<Record<RecommendedModelTier, string>> = {
  frontier_heavy: "Frontier heavy",
  balanced_workhorse: "Balanced",
  compact_efficient: "Compact",
  paused: "Paused",
};

const PAUSE_LABELS: Readonly<Record<PowerPauseReason, string>> = {
  battery_floor: "battery floor",
  thermal_critical: "thermal critical",
  overnight_unapproved: "overnight approval needed",
  outside_overnight_window: "outside overnight window",
};

function formatPowerTierSummary(
  decision: PowerBudgetDecision | null,
  powerSource?: PowerSource,
  thermalState?: ThermalState,
): string {
  const sourceLabel = powerSource === "battery" ? "Battery" : powerSource === "ac" ? "AC" : null;
  if (!decision) {
    return [sourceLabel, thermalState ? `Thermal ${thermalState}` : null].filter(Boolean).join(" · ") || "Power nominal";
  }
  if (decision.mode === "paused") {
    const pauseNote = decision.pauseReason ? PAUSE_LABELS[decision.pauseReason] : "paused";
    return `${sourceLabel ? `${sourceLabel} · ` : ""}Paused (${pauseNote})`;
  }
  const tier = TIER_LABELS[decision.recommendedModelTier];
  const modeNote = decision.mode === "downshifted" ? " downshifted" : "";
  const thermalNote = thermalState && thermalState !== "nominal" ? ` · Thermal ${thermalState}` : "";
  return `${sourceLabel ? `${sourceLabel} · ` : ""}${tier}${modeNote} (${decision.quietFanPowerCapWatts} W)${thermalNote}`;
}

function formatSsdWearSummary(
  verdict: "green" | "amber" | "red" | null,
  rateGiBPerHour: number | null,
  reason: string | null,
): string {
  if (!verdict) return "SSD nominal";
  if (verdict === "red") {
    const detail =
      reason === "stale_ssd_counter_window"
        ? "stale counters"
        : reason === "ssd_wear_budget_exceeded"
          ? "wear budget exceeded"
          : reason === "unattributed_ssd_writes"
            ? "unattributed writes"
            : "limit reached";
    return `SSD red (${detail})`;
  }
  const rateSuffix =
    rateGiBPerHour !== null && Number.isFinite(rateGiBPerHour) ? ` (${rateGiBPerHour.toFixed(1)} GiB/h)` : "";
  return `SSD ${verdict}${rateSuffix}`;
}

function resolvePillTone(
  mode: string,
  fleetVerdict: "green" | "amber" | "red" | null,
  ssdVerdict: "green" | "amber" | "red" | null,
): string {
  if (mode === "paused" || fleetVerdict === "red" || ssdVerdict === "red") {
    return "border-destructive/40 bg-destructive/10 text-destructive";
  }
  if (mode === "downshifted" || fleetVerdict === "amber" || ssdVerdict === "amber") {
    return "border-warning/40 bg-warning/10 text-warning";
  }
  if (mode === "active" || fleetVerdict === "green" || ssdVerdict === "green") {
    return "border-success/40 bg-success/10 text-success";
  }
  return "border-border bg-surface text-foreground-subtle";
}

export function PowerAndFleetStatusPill(props: PowerAndFleetStatusPillProps) {
  const s = props.status;
  const decision = s?.powerDecision ?? props.powerDecision ?? null;
  const powerSource = s?.powerSource ?? props.powerSource;
  const thermalState = s?.thermalState ?? props.thermalState;
  const fleetVerdict = s?.fleetVerdict ?? props.fleetVerdict ?? null;
  const activeLanes = s?.activeConcurrencyLanes ?? props.activeConcurrencyLanes ?? 0;
  const maxLanes =
    s?.maxSafeConcurrentSessions ?? props.maxSafeConcurrentSessions ?? decision?.maxConcurrency ?? null;
  const ssdVerdict = s?.ssdVerdict ?? props.ssdVerdict ?? null;
  const ssdRate = s?.ssdWriteGiBPerHour ?? props.ssdWriteGiBPerHour ?? null;
  const ssdReason = s?.ssdReason ?? props.ssdReason ?? null;
  const mode = decision?.mode ?? "idle";
  const powerSummary = formatPowerTierSummary(decision, powerSource, thermalState);
  const lanesSummary = maxLanes !== null ? `${activeLanes}/${maxLanes} lanes` : `${activeLanes} lanes`;
  const ssdSummary = formatSsdWearSummary(ssdVerdict, ssdRate, ssdReason);

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={`Power and fleet status: ${powerSummary}, ${lanesSummary}, ${ssdSummary}`}
      data-testid="power-fleet-status-pill"
      data-power-mode={mode}
      data-fleet-verdict={fleetVerdict ?? "unknown"}
      data-ssd-verdict={ssdVerdict ?? "unknown"}
      className={cn(
        "inline-flex flex-wrap items-center gap-2 rounded-full border px-3 py-1 text-ui-xs font-medium",
        resolvePillTone(mode, fleetVerdict, ssdVerdict),
        props.className,
      )}
    >
      <span data-testid="power-governor-tier">{powerSummary}</span>
      <span aria-hidden="true" className="text-border">·</span>
      <span data-testid="fleet-concurrency-lanes" className="font-mono tabular-nums">
        {lanesSummary}
      </span>
      <span aria-hidden="true" className="text-border">·</span>
      <span data-testid="ssd-wear-status" className="font-mono tabular-nums">
        {ssdSummary}
      </span>
      {decision?.holdSleepAssertion ? (
        <Badge
          variant="outline"
          data-testid="power-sleep-guard-badge"
          className="border-brand/40 bg-accent text-foreground"
        >
          Sleep guard
        </Badge>
      ) : null}
    </div>
  );
}
