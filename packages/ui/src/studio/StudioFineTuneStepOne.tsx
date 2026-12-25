/**
 * Step 1 form for `StudioFineTuneFlow`: task description, local MLX base model, JSONL dataset
 * validation with semantic status icons, SFT/DPO/GRPO method, preset selector, and collapsible tuning.
 */
import { useState } from "react";
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderOpenIcon,
  Loader2Icon,
  XCircleIcon,
} from "lucide-react";
import {
  FINE_TUNE_TYPE_LABELS,
  formatModelDisplayName,
  TRAINING_FINE_TUNE_TYPES,
  TRAINING_PRESETS,
  type OrvletEngineModel,
  type TrainingFineTuneType,
  type TrainingPresetId,
  type TrainingResult,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { formatBytes } from "@/settings/model-library/modelLibraryShared.js";
import { StudioStatusRow } from "./StudioStepper.js";
import type { Gemma4StudioObjectiveChoice, ResolvedGemma4StudioPlan } from "./studioRecipes.js";

type Validation = NonNullable<TrainingResult["validation"]>;

export function StudioFineTuneStepOne({
  goal,
  onGoal,
  model,
  onModel,
  trainable,
  pythonReady,
  onOpenModels,
  dataset,
  validation,
  onChooseData,
  method,
  onMethod,
  gemma4Plan,
  gemma4Objective,
  onGemma4Objective,
  dpoLdAlphaEnabled,
  onDpoLdAlphaEnabled,
  presetId,
  onPreset,
  fineTuneType,
  onFineTuneType,
  iterationsRaw,
  onIterationsRaw,
  rankRaw,
  onRankRaw,
  lrRaw,
  onLrRaw,
  effectiveIterations,
  effectiveRank,
  busy,
  disabledReason,
  onCheckFit,
}: {
  goal: string;
  onGoal: (v: string) => void;
  model: string;
  onModel: (v: string) => void;
  trainable: readonly OrvletEngineModel[];
  pythonReady: boolean;
  onOpenModels: () => void;
  dataset: string;
  validation?: Validation;
  onChooseData: () => void;
  method: "sft" | "dpo" | "grpo";
  onMethod: (v: "sft" | "dpo" | "grpo") => void;
  gemma4Plan?: ResolvedGemma4StudioPlan | null;
  gemma4Objective?: Gemma4StudioObjectiveChoice | "auto";
  onGemma4Objective?: (v: Gemma4StudioObjectiveChoice | "auto") => void;
  dpoLdAlphaEnabled?: boolean;
  onDpoLdAlphaEnabled?: (v: boolean) => void;
  presetId: TrainingPresetId;
  onPreset: (v: TrainingPresetId) => void;
  fineTuneType: TrainingFineTuneType;
  onFineTuneType: (v: TrainingFineTuneType) => void;
  iterationsRaw: string;
  onIterationsRaw: (v: string) => void;
  rankRaw: string;
  onRankRaw: (v: string) => void;
  lrRaw: string;
  onLrRaw: (v: string) => void;
  effectiveIterations: number;
  effectiveRank: number;
  busy: boolean;
  disabledReason: string | null;
  onCheckFit: () => void;
}) {
  const [showTuning, setShowTuning] = useState(false);
  const dataOk = validation?.ok === true;
  const format = validation?.format;

  return (
    <div className="space-y-4">
      <label className="flex flex-col gap-1.5 text-ui-base font-medium text-foreground">
        What should the model do better?
        <Input
          value={goal}
          aria-label="Your task"
          placeholder="Answer our support tickets in our tone"
          onChange={(event) => onGoal(event.target.value)}
        />
      </label>

      <div className="space-y-2">
        <label className="flex flex-col gap-1.5 text-ui-base font-medium text-foreground">
          Base model
          <Select value={model} onValueChange={onModel}>
            <SelectTrigger aria-label="Base model" className="w-full" data-testid="studio-better-base-model">
              <SelectValue placeholder="Choose a local MLX model" />
            </SelectTrigger>
            <SelectContent>
              {trainable.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {formatModelDisplayName(item.name || item.id)} · {formatBytes(item.sizeBytes)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>

        {trainable.length === 0 ? (
          pythonReady ? (
            <StudioStatusRow
              tone="warning"
              inline
              description="No MLX chat model is on this Mac yet. Download or add one in Models first."
              action={
                <Button type="button" size="sm" variant="outline" onClick={onOpenModels} data-testid="studio-better-open-models">
                  Open Models
                </Button>
              }
            />
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 text-ui-sm text-foreground-subtle">
              <span>No MLX chat model is on this Mac yet. Download or add one in Models first.</span>
              <Button type="button" size="sm" variant="ghost" onClick={onOpenModels} data-testid="studio-better-open-models">
                Open Models
              </Button>
            </div>
          )
        ) : null}
      </div>

      <div className="space-y-2 border-t border-border pt-4">
        <div className="text-ui-base font-medium text-foreground">Training examples (JSONL)</div>
        <div className="flex flex-wrap items-center gap-2.5">
          <Button type="button" size="default" variant="outline" disabled={busy} data-testid="studio-choose-data" onClick={onChooseData}>
            <FolderOpenIcon className="size-3.5" aria-hidden="true" />
            {dataset ? dataset.split("/").at(-1) : "Choose your examples (JSONL)…"}
          </Button>
          {validation ? (
            <span
              className={`inline-flex items-center gap-1.5 text-ui-sm ${dataOk ? "text-[var(--color-success)]" : "text-destructive"}`}
              role={dataOk ? "status" : "alert"}
              data-testid="studio-data-check"
              data-ok={String(dataOk)}
            >
              {dataOk ? <CheckCircle2Icon className="size-3.5 shrink-0" aria-hidden="true" /> : <XCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />}
              {dataOk
                ? `${validation.examples} examples, ${validation.format ?? "unknown"} format${validation.estimatedTokens ? ` (~${validation.estimatedTokens.toLocaleString()} tokens)` : ""}`
                : `${validation.errorCount} problem${validation.errorCount === 1 ? "" : "s"}: ${validation.errors[0]?.message ?? "the file cannot be used"}`}
            </span>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-4 border-t border-border pt-4">
        <div className="flex flex-col gap-1.5">
          <span className="text-ui-base font-medium text-foreground">Method</span>
          <SegmentedControl
            label="Training method"
            value={method}
            onValueChange={onMethod}
            options={[
              { value: "sft", label: "SFT", disabled: dataOk && format === "preference" },
              { value: "dpo", label: "DPO", disabled: dataOk && format !== "preference" },
              { value: "grpo", label: "GRPO", disabled: dataOk && format !== "completions" },
            ]}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-ui-base font-medium text-foreground">Recipe preset</span>
          <SegmentedControl
            label="Recipe preset"
            value={presetId}
            onValueChange={onPreset}
            options={(Object.keys(TRAINING_PRESETS) as TrainingPresetId[]).map((id) => ({
              value: id,
              label: TRAINING_PRESETS[id].label,
            }))}
          />
        </div>
      </div>

      {gemma4Plan ? (
        <div
          className="space-y-2 rounded-lg border border-border bg-surface p-3.5 text-ui-sm text-foreground"
          data-testid="studio-gemma4-recipe-panel"
          data-gemma4-ok={String(gemma4Plan.ok)}
          data-gemma4-recipe={gemma4Plan.recipe ?? ""}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              Gemma 4 ({gemma4Plan.variant}) recipe: {gemma4Plan.ok ? gemma4Plan.label : "Unavailable"}
            </span>
            {gemma4Plan.ok && gemma4Plan.minRamGb !== undefined ? (
              <span className="text-foreground-subtle">
                Min {gemma4Plan.minRamGb} GB unified memory · router frozen{gemma4Plan.pleFrozen ? " · PLE frozen" : ""}
              </span>
            ) : null}
          </div>
          {!gemma4Plan.ok && gemma4Plan.reason ? (
            <p role="alert" className="text-destructive">{gemma4Plan.reason}</p>
          ) : null}
          {onGemma4Objective ? (
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Gemma 4 Studio recipe
              <Select
                value={gemma4Objective ?? "auto"}
                onValueChange={(value) => onGemma4Objective(value as Gemma4StudioObjectiveChoice | "auto")}
              >
                <SelectTrigger aria-label="Gemma 4 Studio recipe" data-testid="studio-gemma4-recipe-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">Automatic ({method.toUpperCase()})</SelectItem>
                  <SelectItem value="sft">Standard LoRA (frozen router / PLE)</SelectItem>
                  <SelectItem value="cpt">Base CPT (EOS packed, 5x lower embed LR)</SelectItem>
                  <SelectItem value="custom-chatml">Custom ChatML SFT (generation mask)</SelectItem>
                  <SelectItem value="unused-tokens">Reserved-slot tokens (262,144 vocab)</SelectItem>
                  <SelectItem value="dpo">Length-desensitized DPO (ld_alpha=0.1)</SelectItem>
                </SelectContent>
              </Select>
            </label>
          ) : null}
        </div>
      ) : null}

      {method === "dpo" && onDpoLdAlphaEnabled ? (
        <label className="inline-flex items-center gap-2 text-ui-sm text-foreground" data-testid="studio-dpo-ld-alpha">
          <input
            type="checkbox"
            checked={dpoLdAlphaEnabled === true}
            onChange={(event) => onDpoLdAlphaEnabled(event.target.checked)}
          />
          Length-desensitized DPO (ld_alpha = 0.1 excess-token damping)
        </label>
      ) : null}

      <div>
        <button
          type="button"
          onClick={() => setShowTuning((open) => !open)}
          className="inline-flex items-center gap-1.5 rounded-md py-1 text-ui-sm font-medium text-foreground-subtle transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          {showTuning ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
          Tuning ({FINE_TUNE_TYPE_LABELS[fineTuneType]} · rank {effectiveRank} · {effectiveIterations} steps)
        </button>
        {showTuning ? (
          <div className="mt-2 grid grid-cols-2 gap-3 rounded-lg border border-border bg-surface p-3.5 sm:grid-cols-4">
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Adapter type
              <Select value={fineTuneType} onValueChange={(v) => onFineTuneType(v as TrainingFineTuneType)}>
                <SelectTrigger aria-label="Adapter type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TRAINING_FINE_TUNE_TYPES.map((t) => (
                    <SelectItem key={t} value={t}>
                      {FINE_TUNE_TYPE_LABELS[t]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Iterations
              <Input value={iterationsRaw} inputMode="numeric" onChange={(e) => onIterationsRaw(e.target.value)} />
            </label>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              LoRA rank
              <Input value={rankRaw} inputMode="numeric" disabled={fineTuneType === "full"} onChange={(e) => onRankRaw(e.target.value)} />
            </label>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Learning rate
              <Input value={lrRaw} onChange={(e) => onLrRaw(e.target.value)} />
            </label>
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
        <Button type="button" size="default" disabled={busy || Boolean(disabledReason)} data-testid="studio-step-check" onClick={onCheckFit}>
          {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
          Check it fits this Mac
        </Button>
        {!busy && disabledReason ? <span className="text-ui-sm text-foreground-subtle">{disabledReason}</span> : null}
      </div>
    </div>
  );
}
