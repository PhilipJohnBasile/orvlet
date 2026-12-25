// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Interactive Autonomous-Shell Sub-3-Bit Quantization Guard Banner (#3394).
 * Hard-blocks autonomous shell execution for unsafe_for_autonomous_shell (<3 bpw or failed gate)
 * and requires explicit interactive confirmation for caution checkpoints.
 */
import { useMemo, useState } from "react";
import { cn } from "../components/lib/utils.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import {
  buildWorkbenchTerminalFidelitySnapshot,
  type WorkbenchTerminalFidelitySnapshot,
} from "./workbenchCouncilTypes.js";

export interface AutonomousShellQuantGuardBannerProps {
  readonly assessment?: WorkbenchTerminalFidelitySnapshot | null;
  readonly classificationInput?: unknown;
  readonly modelId?: string;
  readonly autonomousShellMode?: boolean;
  readonly cautionConfirmed?: boolean;
  readonly onCautionConfirmChange?: (confirmed: boolean) => void;
  readonly onRunAutonomousShell?: () => void;
  readonly className?: string;
}

export function AutonomousShellQuantGuardBanner({
  assessment,
  classificationInput,
  modelId,
  autonomousShellMode = true,
  cautionConfirmed: controlledConfirmed,
  onCautionConfirmChange,
  onRunAutonomousShell,
  className,
}: AutonomousShellQuantGuardBannerProps) {
  const resolved = useMemo<WorkbenchTerminalFidelitySnapshot | null>(() => {
    if (assessment) return assessment;
    if (classificationInput !== undefined) {
      return buildWorkbenchTerminalFidelitySnapshot({
        ...(modelId ? { modelId } : {}),
        classificationInput,
        autonomousShellMode,
      });
    }
    return null;
  }, [assessment, classificationInput, modelId, autonomousShellMode]);

  const checkpointKey = resolved
    ? `${resolved.modelId ?? ""}:${resolved.badge}:${resolved.reason}:${resolved.effectiveBitsPerWeight ?? ""}`
    : "unassessed";

  const [uncontrolledConfirmation, setUncontrolledConfirmation] = useState<{
    readonly key: string;
    readonly confirmed: boolean;
  }>({ key: checkpointKey, confirmed: false });

  const isCautionConfirmed =
    controlledConfirmed !== undefined
      ? controlledConfirmed
      : uncontrolledConfirmation.key === checkpointKey && uncontrolledConfirmation.confirmed;

  const setConfirmed = (next: boolean): void => {
    if (controlledConfirmed === undefined) {
      setUncontrolledConfirmation({ key: checkpointKey, confirmed: next });
    }
    onCautionConfirmChange?.(next);
  };

  if (!resolved) {
    return (
      <div
        role="status"
        aria-live="polite"
        data-testid="autonomous-shell-quant-guard-banner"
        data-guard-state="unassessed"
        data-fidelity-badge="unassessed"
        className={cn(
          "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-ui-xs text-foreground-subtle",
          className,
        )}
      >
        <span>Autonomous shell guard awaiting quantization fidelity assessment.</span>
        {onRunAutonomousShell ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled
            data-testid="quant-guard-run-shell-button"
          >
            Run autonomous shell
          </Button>
        ) : null}
      </div>
    );
  }

  const isBlocked = resolved.badge === "unsafe_for_autonomous_shell";
  const isCaution = resolved.badge === "caution";
  const isSafe = resolved.badge === "terminal_safe";
  const canExecute = isSafe || (isCaution && isCautionConfirmed);
  const guardState = isBlocked
    ? "blocked"
    : isCaution
      ? isCautionConfirmed
        ? "caution_confirmed"
        : "caution_pending"
      : "allowed";
  const bpwLabel =
    resolved.effectiveBitsPerWeight !== undefined
      ? `${Number.isInteger(resolved.effectiveBitsPerWeight) ? resolved.effectiveBitsPerWeight : resolved.effectiveBitsPerWeight.toFixed(1)} bpw`
      : null;

  const toneClass = isBlocked
    ? "border-destructive/40 bg-destructive/10 text-destructive"
    : isCaution
      ? "border-warning/40 bg-warning/10 text-warning"
      : "border-success/40 bg-success/10 text-success";

  const isAlert = isBlocked || (isCaution && !isCautionConfirmed);

  return (
    <div
      role={isAlert ? "alert" : "status"}
      aria-live={isAlert ? "assertive" : "polite"}
      data-testid="autonomous-shell-quant-guard-banner"
      data-guard-state={guardState}
      data-fidelity-badge={resolved.badge}
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-ui-xs",
        toneClass,
        className,
      )}
    >
      <div className="min-w-0 space-y-0.5">
        <div className="flex flex-wrap items-center gap-1.5 font-medium">
          <span data-testid="quant-guard-heading">
            {isBlocked
              ? "Autonomous shell hard-blocked"
              : isCaution
                ? isCautionConfirmed
                  ? "Interactive shell oversight confirmed"
                  : "Explicit confirmation required for autonomous shell"
                : "Autonomous shell cleared"}
          </span>
          {bpwLabel ? (
            <Badge variant="outline" data-testid="quant-guard-bpw" className="font-mono text-ui-xs tabular-nums">
              {bpwLabel}
            </Badge>
          ) : null}
          {resolved.modelId ? (
            <span data-testid="quant-guard-model" className="font-mono text-foreground-subtle">
              {resolved.modelId}
            </span>
          ) : null}
        </div>
        <p data-testid="quant-guard-guidance" className="text-ui-xs opacity-90">
          {resolved.guidance}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {isCaution ? (
          <Button
            type="button"
            size="xs"
            variant={isCautionConfirmed ? "selected" : "outline"}
            aria-pressed={isCautionConfirmed}
            data-testid="quant-guard-caution-confirm-button"
            onClick={() => setConfirmed(!isCautionConfirmed)}
          >
            {isCautionConfirmed ? "Revoke confirmation" : "Confirm interactive oversight"}
          </Button>
        ) : null}

        {onRunAutonomousShell ? (
          <Button
            type="button"
            size="xs"
            variant={canExecute ? "default" : "outline"}
            disabled={!canExecute}
            aria-disabled={!canExecute}
            data-testid="quant-guard-run-shell-button"
            onClick={() => {
              if (canExecute) onRunAutonomousShell();
            }}
          >
            {isBlocked ? "Shell blocked" : "Run autonomous shell"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
