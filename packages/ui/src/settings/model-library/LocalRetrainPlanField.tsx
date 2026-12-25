import type { ExternalRetrainPlan, TrainingStateView } from "@orvlet/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

const NO_RETRAIN_PLAN = "__none__";

export function matchingLocalRetrainPlans(state: TrainingStateView, model: string, datasetSHA256: string | undefined): ExternalRetrainPlan[] {
  if (!datasetSHA256) return [];
  const used = new Set([...state.jobs.map((job) => job.id), ...state.adapters.map(({ record }) => record.id)]);
  return (state.lifecycle?.retrainPlans ?? []).filter((plan) =>
    plan.trainer === "local-fine-tune" && plan.lineId === model && plan.datasetSHA256 === datasetSHA256 &&
    !used.has(plan.candidateJobId) && !used.has(plan.candidateArtifactId),
  );
}

export function LocalRetrainPlanField({ matching, value, disabled, onChange }: {
  matching: readonly ExternalRetrainPlan[];
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  if (!matching.length && !value) return null;
  const unavailable = Boolean(value) && !matching.some((plan) => plan.id === value);
  return (
    <div className="space-y-1">
      <div className="flex flex-col gap-1 text-ui-sm">
        <span className="text-foreground">Local retraining plan</span>
        <Select
          value={value || NO_RETRAIN_PLAN}
          disabled={disabled}
          onValueChange={(next) => onChange(next === NO_RETRAIN_PLAN ? "" : next)}
        >
          <SelectTrigger
            className="w-fit max-w-full"
            aria-label="Local retraining plan"
            aria-invalid={unavailable}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_RETRAIN_PLAN}>No retraining plan</SelectItem>
            {unavailable ? <SelectItem value={value} disabled>Selected plan unavailable</SelectItem> : null}
            {matching.map((plan) => (
              <SelectItem key={plan.id} value={plan.id}>
                {plan.incumbentArtifactId} · {plan.evaluationSetVersion} · {plan.maxComputeSeconds} s
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {unavailable ? <p role="alert" className="text-ui-sm text-destructive">Choose the plan’s original model and dataset, or clear the plan before starting.</p> : null}
    </div>
  );
}
