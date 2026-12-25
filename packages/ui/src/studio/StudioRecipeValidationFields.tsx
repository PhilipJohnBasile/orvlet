// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { CheckCircle2Icon, FolderOpenIcon, XCircleIcon } from "lucide-react";
import type { OrvletEngineModel, StudioProject, TrainingAdapterView, TrainingRequest, TrainingResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import type { StudioOptimizeMethod, StudioRecipeId } from "./studioRecipes.js";

type Validation = NonNullable<TrainingResult["validation"]>;
const baseName = (path: string) => path.split("/").at(-1) ?? path;

/** Computes whether step 1 of a Studio recipe is ready and returns the first blocking reason. */
export function evaluateStudioRecipeReadiness({
  recipe,
  method,
  model,
  teacherModel,
  projectNameCandidate,
  duplicateProjectName,
  chosenAdapter,
  isPeftNative,
  effectiveCombineBase,
  quantizable,
  convertible,
  pruneHeldOutOk,
  teacherReady,
  dataset,
  heldOut,
  distillTrainProblem,
  distillHeldOutProblem,
}: {
  recipe: Exclude<StudioRecipeId, "better" | "scratch">;
  method: StudioOptimizeMethod;
  model: string;
  teacherModel: string;
  projectNameCandidate: string;
  duplicateProjectName: boolean;
  chosenAdapter?: TrainingAdapterView;
  isPeftNative: boolean;
  effectiveCombineBase: string;
  quantizable: readonly OrvletEngineModel[];
  convertible: readonly OrvletEngineModel[];
  pruneHeldOutOk: boolean;
  teacherReady: boolean;
  dataset: string;
  heldOut: string;
  distillTrainProblem: string | null;
  distillHeldOutProblem: string | null;
}): { ready: boolean; disabledReason: string | null } {
  if (!projectNameCandidate) return { ready: false, disabledReason: "Enter a build name to continue." };
  if (duplicateProjectName) return { ready: false, disabledReason: "A project with this name already exists." };
  if (recipe === "combine") {
    if (!chosenAdapter) return { ready: false, disabledReason: "Choose or import a LoRA adapter to merge." };
    if (isPeftNative && !quantizable.some((item) => item.id === effectiveCombineBase)) {
      return { ready: false, disabledReason: "Choose a compatible quantized local MLX base model from your Library." };
    }
    return { ready: true, disabledReason: null };
  }
  if (!model) {
    return {
      ready: false,
      disabledReason: recipe === "convert"
        ? "Choose a GGUF model from your Library."
        : method === "distill"
          ? "Choose both a student and a teacher model."
          : "Choose a source model to continue.",
    };
  }
  if (recipe === "convert") {
    return convertible.some((item) => item.id === model)
      ? { ready: true, disabledReason: null }
      : { ready: false, disabledReason: "Choose a GGUF model from your Library." };
  }
  if (method === "quantize") return { ready: true, disabledReason: null };
  if (method === "prune") {
    return pruneHeldOutOk
      ? { ready: true, disabledReason: null }
      : { ready: false, disabledReason: "Choose a valid held-out JSONL file to measure quality." };
  }
  if (!teacherReady || teacherModel === model) {
    return { ready: false, disabledReason: "Choose a teacher model different from the student." };
  }
  if (!dataset) return { ready: false, disabledReason: "Choose a completions JSONL training file." };
  if (distillTrainProblem) return { ready: false, disabledReason: distillTrainProblem };
  if (!heldOut) return { ready: false, disabledReason: "Choose a completions JSONL held-out file." };
  if (distillHeldOutProblem) return { ready: false, disabledReason: distillHeldOutProblem };
  return { ready: true, disabledReason: null };
}

/** Validates a Distillation completions JSONL file independently for training or held-out splits. */
export function distillFileProblem(validation: Validation | undefined, label: string): string | null {
  if (!validation) return `Choose a ${label.toLowerCase()} completions JSONL file.`;
  if (!validation.ok) return `${label}: ${validation.errors[0]?.message ?? "invalid JSONL file."}`;
  if (validation.format !== "completions") {
    return `${label} must be completions JSONL with non-empty "prompt" and "completion" strings.`;
  }
  if (validation.examples === 0 || validation.examples > 20_000) {
    return `${label} must contain between 1 and 20,000 examples.`;
  }
  return null;
}

/**
 * Validates project constraints and reserves/creates the Studio project before starting a worker,
 * rolling back the empty project if starting the worker fails.
 */
export async function launchStudioRecipeProject({
  call,
  request,
  projectName,
  goalText,
  targetProjectId,
  projects,
  projectBaseModel,
  onStarted,
}: {
  call: (request: TrainingRequest) => Promise<TrainingResult>;
  request: TrainingRequest;
  projectName: string;
  goalText: string;
  targetProjectId?: string;
  projects?: readonly StudioProject[];
  projectBaseModel?: string;
  onStarted: (projectId: string) => void;
}): Promise<void> {
  if (targetProjectId) {
    const jobId = (await call(request)).jobId;
    if (!jobId) throw new Error("The run did not start.");
    await call({ op: "assignToStudioProject", projectId: targetProjectId, kind: "job", id: jobId });
    onStarted(targetProjectId);
    return;
  }
  if (projects?.some((item) => item.name.toLowerCase() === projectName.toLowerCase())) {
    throw new Error("A project with this name already exists.");
  }
  const created = await call({
    op: "createStudioProject",
    name: projectName,
    goal: goalText,
    ...(projectBaseModel ? { baseModel: projectBaseModel } : {}),
  });
  const project = (created.studioProjects ?? []).find((item) => item.name.toLowerCase() === projectName.toLowerCase());
  if (!project) throw new Error("The project was not created.");
  try {
    const jobId = (await call(request)).jobId;
    if (!jobId) throw new Error("The run did not start.");
    await call({ op: "assignToStudioProject", projectId: project.id, kind: "job", id: jobId });
    onStarted(project.id);
  } catch (launchError) {
    await call({ op: "deleteStudioProject", id: project.id }).catch(() => undefined);
    throw launchError;
  }
}

function ValidationStatusPill({
  ok,
  item,
  testId,
}: {
  ok: boolean;
  item: Validation | undefined;
  testId: string;
}) {
  if (!item) return null;
  return (
    <span
      className={`inline-flex items-center gap-1.5 text-ui-sm ${ok ? "text-[var(--color-success)]" : "text-destructive"}`}
      role={ok ? "status" : "alert"}
      data-testid={testId}
      data-ok={String(ok)}
    >
      {ok ? <CheckCircle2Icon className="size-3.5" /> : <XCircleIcon className="size-3.5" />}
      {ok
        ? `${item.examples} examples`
        : item.ok
          ? `expected completions (${item.format ?? "unknown"})`
          : `${item.errorCount} problem${item.errorCount === 1 ? "" : "s"}`}
    </span>
  );
}

/** Dataset and held-out JSONL pickers + prune hyperparameters for Studio optimize recipes. */
export function StudioRecipeOptimizeValidationFields({
  recipe,
  method,
  pruneLayerRaw,
  onPruneLayerRaw,
  defaultPruneLayer,
  maxLossRatioRaw,
  onMaxLossRatioRaw,
  dataset,
  heldOut,
  dataOk,
  heldOutOk,
  validation,
  heldOutValidation,
  busy,
  onChooseDataset,
  onChooseHeldOut,
}: {
  recipe: Exclude<StudioRecipeId, "better" | "scratch">;
  method: StudioOptimizeMethod;
  pruneLayerRaw: string;
  onPruneLayerRaw: (v: string) => void;
  defaultPruneLayer: number;
  maxLossRatioRaw: string;
  onMaxLossRatioRaw: (v: string) => void;
  dataset: string;
  heldOut: string;
  dataOk: boolean;
  heldOutOk: boolean;
  validation?: Validation;
  heldOutValidation?: Validation;
  busy: boolean;
  onChooseDataset: () => void;
  onChooseHeldOut: () => void;
}) {
  const resolvedHeldOutValidation = heldOutValidation ?? (method === "prune" ? validation : undefined);

  if (recipe === "optimize" && method === "prune") {
    return (
      <div className="space-y-3">
        <div className="grid max-w-md grid-cols-2 gap-3">
          <label className="flex flex-col gap-1 text-ui-base font-medium text-foreground">
            Layer index to remove
            <Input value={pruneLayerRaw} placeholder={String(defaultPruneLayer)} inputMode="numeric" onChange={(e) => onPruneLayerRaw(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-ui-base font-medium text-foreground">
            Max loss ratio
            <Input value={maxLossRatioRaw} onChange={(e) => onMaxLossRatioRaw(e.target.value)} />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="studio-choose-held-out" onClick={onChooseHeldOut}>
            <FolderOpenIcon className="size-3.5" aria-hidden="true" />
            {heldOut ? baseName(heldOut) : "Choose held-out examples (JSONL)…"}
          </Button>
          <ValidationStatusPill ok={heldOutOk} item={resolvedHeldOutValidation} testId="studio-held-out-check" />
        </div>
      </div>
    );
  }

  if (recipe === "optimize" && method === "distill") {
    return (
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="studio-choose-data" onClick={onChooseDataset}>
            <FolderOpenIcon className="size-3.5" aria-hidden="true" />
            {dataset ? baseName(dataset) : "Choose completions (JSONL)…"}
          </Button>
          <ValidationStatusPill ok={dataOk} item={validation} testId="studio-data-check" />
          <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="studio-choose-held-out" onClick={onChooseHeldOut}>
            <FolderOpenIcon className="size-3.5" aria-hidden="true" />
            {heldOut ? baseName(heldOut) : "Choose held-out examples (JSONL)…"}
          </Button>
          <ValidationStatusPill ok={heldOutOk} item={resolvedHeldOutValidation} testId="studio-held-out-check" />
        </div>
        <p className="text-ui-xs text-foreground-subtle">
          Both files must use completions JSONL with non-empty &quot;prompt&quot; and &quot;completion&quot; strings.
        </p>
      </div>
    );
  }

  return null;
}
