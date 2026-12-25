/**
 * Train → New job → Plan for this Mac (specs/model-studio-plan-row2808.md, row 2808): predicted peak
 * memory, step time and total time, with a warning when the job will not fit beside the running engine.
 */
import { useEffect, useState } from "react";
import type { TrainingHyperparameters, TrainingResult } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { formatBytes } from "./modelLibraryShared.js";
import type { TrainCall } from "./trainCall.js";

export function formatPlanDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return "unknown";
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}

/** `finished` is the number of finished jobs: a new finished job calibrates the plan, so it is asked for again. */
export function TrainStudioPlan({ model, hyperparameters, call, finished = 0 }: { model: string; hyperparameters: TrainingHyperparameters | undefined; call: TrainCall; finished?: number }) {
  const [plan, setPlan] = useState<TrainingResult["trainingPlan"]>(undefined);
  const key = hyperparameters ? JSON.stringify(hyperparameters) : "";
  useEffect(() => {
    if (!model || !key) {
      setPlan(undefined);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void call({ op: "planTraining", model, hyperparameters: JSON.parse(key) as TrainingHyperparameters })
        .then((result) => {
          if (!cancelled) setPlan(result.trainingPlan);
        })
        .catch(() => {
          if (!cancelled) setPlan(undefined);
        });
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [model, key, call, finished]);
  if (!plan) return null;
  const fits = plan.fitsWithEngine ? "fits" : plan.fitsAlone ? "engine-conflict" : "too-large";
  return (
    <div className="space-y-1 text-ui-sm" data-testid="train-plan" data-fit={fits} data-basis={plan.throughputBasis}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={fits === "fits" ? "outline" : "destructive"}>{fits === "fits" ? "Plan fits" : fits === "engine-conflict" ? "Not with the engine" : "Too large"}</Badge>
        <span className="text-foreground-subtle" data-testid="train-plan-summary">
          Plan for this Mac: peak {formatBytes(plan.predictedPeakBytes)} · {formatPlanDuration(plan.predictedStepSeconds)} per step · {formatPlanDuration(plan.predictedTotalSeconds)} in total
          {plan.throughputBasis === "measured-history" ? " (from your earlier jobs)" : " (rough default)"}
        </span>
      </div>
      <p className="text-ui-xs text-foreground-subtle" data-testid="train-plan-basis">
        {plan.throughputBasis === "measured-history"
          ? "Times are calibrated from your earlier jobs on this Mac."
          : "Times use a rough default speed for a Mac like this; they sharpen after your first finished fine-tune."}
        {plan.engineFootprintBytes > 0
          ? ` The Orvlet Engine is using ${formatBytes(plan.engineFootprintBytes)}${plan.engineModel ? ` for ${plan.engineModel}` : ""}.`
          : ""}
      </p>
      {plan.warnings.map((warning) => (
        <p key={warning} className="text-ui-xs text-foreground-subtle" data-testid="train-plan-warning">
          {warning}
        </p>
      ))}
    </div>
  );
}
