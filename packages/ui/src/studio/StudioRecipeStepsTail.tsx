/**
 * Steps 2 (Fit & plan) and 3 (Launch) for `StudioRecipeFlow` (specs/studio.md, S-2 and S-3).
 */
import type { ComponentType } from "react";
import { ArrowLeftIcon, Loader2Icon } from "lucide-react";
import {
  adapterFormatSummary,
  formatModelDisplayName,
  type TrainingAdapterView,
  type TrainingRequest,
  type TrainingResult,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { StudioHardwarePlan } from "./StudioHardwarePlan.js";
import type { StudioOptimizeMethod, StudioRecipeId } from "./studioRecipes.js";

const baseName = (path: string) => path.split("/").at(-1) ?? path;

export function StudioRecipePlanStep({
  call,
  planText,
  outputBytes,
  onOpenTrainTools,
  chosenAdapter,
  isPeftNative,
  effectiveCombineBase,
  calibrationPath,
  recipe,
  method,
  model,
  teacherModel,
  dataset,
  pruneLayerIndex,
  maxLossRatio,
  onBack,
  onContinue,
}: {
  call: (request: TrainingRequest) => Promise<TrainingResult>;
  planText: string;
  outputBytes?: number;
  onOpenTrainTools: () => void;
  chosenAdapter?: TrainingAdapterView;
  isPeftNative: boolean;
  effectiveCombineBase: string;
  calibrationPath: string;
  recipe: Exclude<StudioRecipeId, "better" | "scratch">;
  method: StudioOptimizeMethod;
  model: string;
  teacherModel: string;
  dataset: string;
  pruneLayerIndex: number;
  maxLossRatio: number;
  onBack: () => void;
  onContinue: () => void;
}) {
  return (
    <div className="space-y-4">
      <StudioHardwarePlan call={call} remoteRecipe={false} planText={planText} outputBytes={outputBytes} onOpenTrainTools={onOpenTrainTools} />
      {chosenAdapter ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="studio-merge-summary">
          {isPeftNative
            ? `Native Apple Silicon MLX fold (${adapterFormatSummary(chosenAdapter.record)}): ${chosenAdapter.record.name} into ${formatModelDisplayName(effectiveCombineBase || chosenAdapter.record.baseModel)} via orvlet-engine lora-merge (${calibrationPath ? `calibration ${baseName(calibrationPath)}` : "no calibration, no Python add-on or dense bf16 base required"}). The source adapter and base model stay unchanged.`
            : `Merged build: ${chosenAdapter.record.name} into ${formatModelDisplayName(chosenAdapter.record.baseModel)}. The source adapter and base model stay unchanged.`}
        </p>
      ) : null}
      {method === "prune" && recipe === "optimize" ? (
        <p className="text-ui-sm text-foreground-subtle">
          Layer {pruneLayerIndex} is removed from {formatModelDisplayName(model)}; the build is kept only if held-out loss stays within {maxLossRatio}× of the original.
        </p>
      ) : null}
      {method === "distill" && recipe === "optimize" ? (
        <p className="text-ui-sm text-foreground-subtle">
          12 iterations: {formatModelDisplayName(teacherModel)} teaches {formatModelDisplayName(model)} on {baseName(dataset)}; the held-out file only measures.
        </p>
      ) : null}
      <div className="flex gap-2 border-t border-border pt-4">
        <Button type="button" size="sm" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
          Back
        </Button>
        <Button type="button" size="sm" data-testid="studio-recipe-continue" onClick={onContinue}>
          Continue
        </Button>
      </div>
    </div>
  );
}

export function StudioRecipeLaunchStep({
  name,
  targetProjectId,
  planText,
  busy,
  toolsReady,
  StartIcon,
  onBack,
  onStart,
}: {
  name: string;
  targetProjectId?: string;
  planText: string;
  busy: boolean;
  toolsReady: boolean;
  StartIcon: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  onBack: () => void;
  onStart: () => void;
}) {
  return (
    <div className="space-y-4">
      <p className="text-ui-sm text-foreground" data-testid="studio-recipe-summary">
        {targetProjectId
          ? `Starts "${name.trim().slice(0, 80)}" inside this project and opens its result card when finished.`
          : `This creates the project "${name.trim().slice(0, 80)}", starts the run there, and shows its result card when it ends.`}{" "}
        {planText}.
      </p>
      <div className="flex gap-2 border-t border-border pt-4">
        <Button type="button" size="sm" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
          Back
        </Button>
        <Button type="button" size="default" disabled={busy || !toolsReady} data-testid="studio-recipe-start" onClick={onStart}>
          {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <StartIcon className="size-4" aria-hidden={true} />}
          Start build
        </Button>
      </div>
    </div>
  );
}
