/**
 * Step 1 configuration form for `StudioRecipeFlow` (optimize: quantize/prune/distill, combine,
 * and convert). Uses Orvlet's Select, SegmentedControl, and StudioStatusRow.
 */
import type { ReactNode } from "react";
import { GraduationCapIcon, ScissorsIcon, Wand2Icon } from "lucide-react";
import {
  formatModelDisplayName,
  MLX_QUANTIZE_BITS,
  MLX_QUANTIZE_GROUP_SIZES,
  type OrvletEngineModel,
  type TrainingAdapterView,
  type TrainingRequest,
  type TrainingResult,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { formatBytes } from "@/settings/model-library/modelLibraryShared.js";
import { StudioCombineStepOne } from "./StudioCombineStepOne.js";
import { StudioRecipeOptimizeValidationFields } from "./StudioRecipeValidationFields.js";
import { StudioStatusRow } from "./StudioStepper.js";
import { defaultRecipeName, type StudioOptimizeMethod, type StudioRecipeId } from "./studioRecipes.js";

type Validation = NonNullable<TrainingResult["validation"]>;

export interface StudioCombineProps {
  readonly adapterId: string;
  readonly onAdapterId: (v: string) => void;
  readonly baseModel: string;
  readonly onBaseModel: (v: string) => void;
  readonly calibrationPath: string;
  readonly onChooseCalibration: () => void;
  readonly onClearCalibration: () => void;
  readonly models: readonly OrvletEngineModel[];
  readonly adapters: readonly TrainingAdapterView[];
  readonly call: (request: TrainingRequest) => Promise<TrainingResult>;
  readonly onAdapterImported: (adapter: TrainingAdapterView) => void;
}

export function StudioRecipeStepOne({
  recipe,
  method,
  onMethod,
  model,
  onModel,
  teacherModel,
  onTeacherModel,
  combine,
  name,
  onName,
  bits,
  onBits,
  groupSize,
  onGroupSize,
  pruneLayerRaw,
  onPruneLayerRaw,
  defaultPruneLayer,
  maxLossRatioRaw,
  onMaxLossRatioRaw,
  dataset,
  heldOut,
  heldOutOk,
  validation,
  heldOutValidation,
  onChooseDataset,
  onChooseHeldOut,
  trainable,
  quantizable,
  prunable,
  convertible,
  sourceModel,
  outputBytes,
  busy,
  ready,
  disabledReason,
  hasParentWarning = false,
  onOpenModels,
  onContinue,
}: {
  recipe: Exclude<StudioRecipeId, "better" | "scratch">;
  method: StudioOptimizeMethod;
  onMethod: (v: StudioOptimizeMethod) => void;
  model: string;
  onModel: (v: string) => void;
  teacherModel: string;
  onTeacherModel: (v: string) => void;
  combine: StudioCombineProps;
  name: string;
  onName: (v: string) => void;
  bits: number;
  onBits: (v: number) => void;
  groupSize: number;
  onGroupSize: (v: number) => void;
  pruneLayerRaw: string;
  onPruneLayerRaw: (v: string) => void;
  defaultPruneLayer: number;
  maxLossRatioRaw: string;
  onMaxLossRatioRaw: (v: string) => void;
  dataset: string;
  heldOut: string;
  heldOutOk: boolean;
  validation?: Validation;
  heldOutValidation?: Validation;
  onChooseDataset: () => void;
  onChooseHeldOut: () => void;
  trainable: readonly OrvletEngineModel[];
  quantizable: readonly OrvletEngineModel[];
  prunable: readonly OrvletEngineModel[];
  convertible: readonly OrvletEngineModel[];
  sourceModel?: OrvletEngineModel;
  outputBytes?: number;
  busy: boolean;
  ready: boolean;
  disabledReason: string | null;
  hasParentWarning?: boolean;
  onOpenModels?: () => void;
  onContinue: () => void;
}) {
  const dataOk =
    method === "distill"
      ? validation?.ok === true && validation.format === "completions" && validation.examples <= 20_000
      : validation?.ok === true;
  const modelChoices = (list: readonly OrvletEngineModel[]) =>
    list.map((item) => ({
      id: item.id,
      label: `${formatModelDisplayName(item.name || item.id)} · ${formatBytes(item.sizeBytes)}`,
    }));

  const selectField = (
    label: string,
    value: string,
    onChange: (value: string) => void,
    choices: readonly { id: string; label: string }[],
    placeholder = "Choose a model",
  ) => (
    <label className="flex min-w-0 flex-1 flex-col gap-1.5 text-ui-base font-medium text-foreground">
      {label}
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-label={label} className="w-full">
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {choices.map((choice) => (
            <SelectItem key={choice.id} value={choice.id}>
              {choice.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  );

  const emptyModelPrompt = (message: string) => {
    const action = onOpenModels ? (
      <Button type="button" size="sm" variant={hasParentWarning ? "ghost" : "outline"} onClick={onOpenModels} data-testid="studio-recipe-open-models">
        Open Models
      </Button>
    ) : null;
    if (hasParentWarning) {
      return (
        <div className="flex flex-wrap items-center justify-between gap-2 text-ui-sm text-foreground-subtle">
          <span>{message}</span>
          {action}
        </div>
      );
    }
    return <StudioStatusRow tone="warning" inline description={message} action={action} />;
  };

  const optLabel = (icon: ReactNode, text: string) => (
    <span className="inline-flex items-center gap-1.5">
      {icon}
      {text}
    </span>
  );

  return (
    <div className="space-y-4">
      {recipe === "optimize" ? (
        <div className="flex flex-col items-start gap-1.5" data-testid="studio-optimize-methods">
          <span className="text-ui-base font-medium text-foreground">Optimization method</span>
          <SegmentedControl
            label="Optimization method"
            value={method}
            onValueChange={onMethod}
            options={[
              { value: "quantize", label: optLabel(<Wand2Icon className="size-3.5" aria-hidden="true" />, "Quantize"), testId: "studio-method-quantize" },
              { value: "prune", label: optLabel(<ScissorsIcon className="size-3.5" aria-hidden="true" />, "Prune"), testId: "studio-method-prune" },
              { value: "distill", label: optLabel(<GraduationCapIcon className="size-3.5" aria-hidden="true" />, "Distill"), testId: "studio-method-distill" },
            ]}
          />
        </div>
      ) : null}

      {recipe === "combine" ? (
        <StudioCombineStepOne
          adapterId={combine.adapterId}
          onAdapterId={combine.onAdapterId}
          combineBaseModel={combine.baseModel}
          onCombineBaseModel={combine.onBaseModel}
          calibrationPath={combine.calibrationPath}
          onChooseCalibration={combine.onChooseCalibration}
          onClearCalibration={combine.onClearCalibration}
          adapters={combine.adapters}
          models={combine.models}
          quantizable={quantizable}
          call={combine.call}
          onAdapterImported={combine.onAdapterImported}
          onName={onName}
          busy={busy}
          hasParentWarning={hasParentWarning}
          onOpenModels={onOpenModels}
        />
      ) : recipe === "convert"
          ? selectField(
              "GGUF model",
              model,
              (value) => {
                onModel(value);
                onName(defaultRecipeName(value, recipe, method));
              },
              modelChoices(convertible),
              "Choose a GGUF model",
            )
          : method === "prune"
            ? selectField(
                "Model",
                model,
                (value) => {
                  onModel(value);
                  onName(defaultRecipeName(value, recipe, "prune"));
                },
                modelChoices(prunable),
                "Choose an unquantized model",
              )
            : method === "distill"
              ? (
                  <div className="grid gap-3 sm:grid-cols-2">
                    {selectField(
                      "Student model",
                      model,
                      (value) => {
                        onModel(value);
                        onName(defaultRecipeName(value, recipe, "distill"));
                      },
                      modelChoices(trainable),
                      "Choose the student",
                    )}
                    {selectField(
                      "Teacher model",
                      teacherModel,
                      onTeacherModel,
                      modelChoices(trainable.filter((item) => item.id !== model)),
                      "Choose the teacher",
                    )}
                  </div>
                )
              : selectField(
                  "Model",
                  model,
                  (value) => {
                    onModel(value);
                    onName(defaultRecipeName(value, recipe, "quantize"));
                  },
                  modelChoices(quantizable),
                  "Choose an MLX model",
                )}

      {recipe === "convert" && convertible.length === 0
        ? emptyModelPrompt("No GGUF chat model is in the Library yet. Download one in Models, then come back.")
        : null}
      {recipe === "optimize" && method === "quantize" && quantizable.length === 0
        ? emptyModelPrompt("No quantizable MLX model is on this Mac yet. Add one in Models first.")
        : null}
      {recipe === "optimize" && method === "prune" && prunable.length === 0
        ? emptyModelPrompt("No unquantized safetensors model is on this Mac yet. Add one in Models first.")
        : null}
      {recipe === "optimize" && method === "distill" && trainable.length < 2
        ? emptyModelPrompt("Distillation needs two local MLX or safetensors models (a teacher and a student). Add models in Models first.")
        : null}

      {recipe === "convert" ? (
        <div className="flex flex-wrap items-end gap-4">
          <div className="flex flex-col gap-1.5">
            <span className="text-ui-base font-medium text-foreground">MLX precision</span>
            <SegmentedControl
              label="MLX bits"
              value={bits === 8 ? "8" : "4"}
              onValueChange={(v) => onBits(Number(v))}
              options={[
                { value: "4", label: "4-bit" },
                { value: "8", label: "8-bit" },
              ]}
            />
          </div>
          {sourceModel?.sizeBytes && outputBytes ? (
            <div className="pb-1.5 font-mono text-ui-xs tabular-nums text-foreground-subtle">
              Expected size: {formatBytes(sourceModel.sizeBytes)} → ≈{formatBytes(outputBytes)}
            </div>
          ) : null}
        </div>
      ) : null}

      {recipe === "optimize" && method === "quantize" ? (
        <div className="flex flex-wrap items-end gap-4">
          <label className="flex w-36 flex-col gap-1.5 text-ui-base font-medium text-foreground">
            Precision
            <Select value={String(bits)} onValueChange={(v) => onBits(Number(v))}>
              <SelectTrigger aria-label="Precision" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {MLX_QUANTIZE_BITS.map((item) => (
                  <SelectItem key={item} value={String(item)}>
                    {item}-bit
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <label className="flex w-36 flex-col gap-1.5 text-ui-base font-medium text-foreground">
            Group size
            <Select value={String(groupSize)} onValueChange={(v) => onGroupSize(Number(v))}>
              <SelectTrigger aria-label="Group size" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {MLX_QUANTIZE_GROUP_SIZES.map((item) => (
                  <SelectItem key={item} value={String(item)}>
                    {item}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          {sourceModel?.sizeBytes && outputBytes ? (
            <div className="pb-1.5 font-mono text-ui-xs tabular-nums text-foreground-subtle">
              Expected size: {formatBytes(sourceModel.sizeBytes)} → ≈{formatBytes(outputBytes)}
            </div>
          ) : null}
        </div>
      ) : null}

      <StudioRecipeOptimizeValidationFields
        recipe={recipe}
        method={method}
        pruneLayerRaw={pruneLayerRaw}
        onPruneLayerRaw={onPruneLayerRaw}
        defaultPruneLayer={defaultPruneLayer}
        maxLossRatioRaw={maxLossRatioRaw}
        onMaxLossRatioRaw={onMaxLossRatioRaw}
        dataset={dataset}
        heldOut={heldOut}
        dataOk={dataOk}
        heldOutOk={heldOutOk}
        validation={validation}
        heldOutValidation={heldOutValidation}
        busy={busy}
        onChooseDataset={onChooseDataset}
        onChooseHeldOut={onChooseHeldOut}
      />

      {method === "distill" && model !== "" && teacherModel === model ? (
        <p role="alert" className="text-ui-sm text-destructive">
          Choose a teacher and a student that are different models.
        </p>
      ) : null}

      <label className="flex flex-col gap-1.5 text-ui-base font-medium text-foreground">
        Build name
        <Input value={name} aria-label="Name" placeholder="A name for the new build" onChange={(event) => onName(event.target.value)} />
      </label>

      <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
        <Button type="button" size="default" disabled={!ready} data-testid="studio-recipe-check" onClick={onContinue}>
          Check it fits this Mac
        </Button>
        {disabledReason ? <span className="text-ui-sm text-foreground-subtle">{disabledReason}</span> : null}
      </div>
    </div>
  );
}
