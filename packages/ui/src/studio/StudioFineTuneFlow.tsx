/**
 * Guided 3-step fine-tuning flow for Studio ("Make a model better at my task").
 */
import { useEffect, useMemo, useState } from "react";
import { ArrowLeftIcon, Loader2Icon, SparklesIcon } from "lucide-react";
import {
  FINE_TUNE_TYPE_LABELS,
  presetHyperparameters,
  TRAINING_PRESETS,
  type OrvletEngineModel,
  type StudioProject,
  type TrainingFineTuneType,
  type TrainingPlan,
  type TrainingPresetId,
  type TrainingRequest,
  type TrainingResult,
  type TrainingStateView,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { formatBytes } from "@/settings/model-library/modelLibraryShared.js";
import { trainableModels } from "@/settings/model-library/trainShared.js";
import { StudioFineTuneStepOne } from "./StudioFineTuneStepOne.js";
import { StudioHardwarePlan } from "./StudioHardwarePlan.js";
import { StudioMemoryHeadroomBar, StudioStatusRow, StudioStepper } from "./StudioStepper.js";
import {
  resolveGemma4StudioPlan,
  type Gemma4StudioObjectiveChoice,
  type StudioRecipePrefill,
} from "./studioRecipes.js";

type Call = (request: TrainingRequest) => Promise<TrainingResult>;
type Validation = NonNullable<TrainingResult["validation"]>;

const FINE_TUNE_STEPS = [
  { step: 1, label: "Task & data" },
  { step: 2, label: "Fit & plan" },
  { step: 3, label: "Launch" },
] as const;

const seconds = (value: number) => (value < 90 ? `${Math.round(value)} s` : `${Math.round(value / 60)} min`);
const slug = (text: string) =>
  `${text.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 36) || "adapter"}-v1`;

export function StudioFineTuneFlow({
  call,
  modelsList,
  state,
  initial,
  targetProjectId,
  projects,
  onStarted,
  onOpenModels,
  onOpenTrainTools,
}: {
  call: Call;
  modelsList: readonly OrvletEngineModel[];
  state: TrainingStateView;
  initial?: StudioRecipePrefill;
  targetProjectId?: string;
  projects?: readonly StudioProject[];
  onStarted: (projectId: string) => void;
  onOpenModels: () => void;
  onOpenTrainTools: () => void;
  onBack?: () => void;
}) {
  const platform = usePlatform();
  const { providerSettingsService } = useServices();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [goal, setGoal] = useState(initial?.name ?? "");
  const [model, setModel] = useState(initial?.model ?? "");
  const [dataset, setDataset] = useState("");
  const [validation, setValidation] = useState<Validation | undefined>(undefined);
  const [method, setMethod] = useState<"sft" | "dpo" | "grpo">("sft");
  const [gemma4Objective, setGemma4Objective] = useState<Gemma4StudioObjectiveChoice | "auto">("auto");
  const [dpoLdAlphaEnabled, setDpoLdAlphaEnabled] = useState(true);
  const [presetId, setPresetId] = useState<TrainingPresetId>("quick");
  const [fineTuneType, setFineTuneType] = useState<TrainingFineTuneType>("lora");
  const [iterationsRaw, setIterationsRaw] = useState(() => String(presetHyperparameters("quick").iterations));
  const [rankRaw, setRankRaw] = useState(() => String(presetHyperparameters("quick").rank));
  const [lrRaw, setLrRaw] = useState(() => String(presetHyperparameters("quick").learningRate));
  const [plan, setPlan] = useState<TrainingPlan | undefined>(undefined);
  const [macTotalBytes, setMacTotalBytes] = useState<number>(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void providerSettingsService.getLocalMachineMemory().then((value) => setMacTotalBytes(value.totalBytes)).catch(() => undefined);
  }, [providerSettingsService]);

  const trainable = useMemo(() => trainableModels(modelsList), [modelsList]);
  const pythonReady = Boolean(state.addon.python);

  const applyPreset = (next: TrainingPresetId) => {
    setPresetId(next);
    const base = presetHyperparameters(next);
    setIterationsRaw(String(base.iterations));
    setRankRaw(String(base.rank));
    setLrRaw(String(base.learningRate));
    setPlan(undefined);
  };

  const gemma4Plan = useMemo(
    () =>
      model
        ? resolveGemma4StudioPlan({
            modelId: model,
            method,
            ...(gemma4Objective !== "auto" ? { objective: gemma4Objective } : {}),
            ...(macTotalBytes > 0 ? { appleSiliconRamGb: Math.round(macTotalBytes / 1024 ** 3) } : {}),
            ...(method === "dpo" && dpoLdAlphaEnabled ? { ldAlpha: 0.1 } : {}),
          })
        : null,
    [model, method, gemma4Objective, macTotalBytes, dpoLdAlphaEnabled],
  );

  const hyperparameters = useMemo(() => {
    const base = presetHyperparameters(presetId);
    const parsedIterations = Number.parseInt(iterationsRaw, 10);
    const parsedRank = Number.parseInt(rankRaw, 10);
    const parsedLr = Number.parseFloat(lrRaw);
    const effectiveLdAlpha = method === "dpo" && dpoLdAlphaEnabled ? 0.1 : undefined;
    return {
      ...base,
      method,
      fineTuneType,
      iterations: Number.isFinite(parsedIterations) && parsedIterations > 0 ? parsedIterations : base.iterations,
      rank: Number.isFinite(parsedRank) && parsedRank > 0 ? parsedRank : base.rank,
      learningRate: Number.isFinite(parsedLr) && parsedLr > 0 ? parsedLr : base.learningRate,
      ...(effectiveLdAlpha !== undefined ? { dpoLdAlpha: effectiveLdAlpha } : {}),
      ...(gemma4Plan?.ok && gemma4Plan.config ? { gemma4Recipe: gemma4Plan.config } : {}),
    };
  }, [presetId, method, fineTuneType, iterationsRaw, rankRaw, lrRaw, dpoLdAlphaEnabled, gemma4Plan]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  const chooseData = () =>
    run(async () => {
      const path = await platform.selectFile();
      if (!path) return;
      setDataset(path);
      setValidation(undefined);
      const result = await call({ op: "validateDataset", path });
      setValidation(result.validation);
      if (result.validation?.ok) {
        if (result.validation.format === "preference") setMethod("dpo");
        else if (method === "dpo") setMethod("sft");
      }
    });

  const checkFit = () =>
    run(async () => {
      const result = await call({ op: "planTraining", model, hyperparameters });
      if (!result.trainingPlan) throw new Error("No plan came back for this model.");
      setPlan(result.trainingPlan);
      setStep(2);
    });

  const train = () =>
    run(async () => {
      const trimmedGoal = goal.trim();
      if (trimmedGoal.length > 400) {
        throw new Error("Describe what the model should do better in 400 characters or fewer.");
      }
      if (targetProjectId) {
        const started = await call({ op: "startTraining", model, datasetPath: dataset, name: slug(goal), hyperparameters });
        if (!started.jobId) throw new Error("The training job did not start.");
        await call({ op: "assignToStudioProject", projectId: targetProjectId, kind: "job", id: started.jobId });
        onStarted(targetProjectId);
        return;
      }
      const projectName = trimmedGoal.slice(0, 80);
      if (projects?.some((item) => item.name.toLowerCase() === projectName.toLowerCase())) {
        throw new Error("A project with this name already exists.");
      }
      const created = await call({ op: "createStudioProject", name: projectName, goal: trimmedGoal, baseModel: model });
      const project = (created.studioProjects ?? []).find((item) => item.name.toLowerCase() === projectName.toLowerCase());
      if (!project) throw new Error("The project was not created.");
      try {
        const started = await call({ op: "startTraining", model, datasetPath: dataset, name: slug(goal), hyperparameters });
        if (!started.jobId) throw new Error("The training job did not start.");
        await call({ op: "assignToStudioProject", projectId: project.id, kind: "job", id: started.jobId });
        onStarted(project.id);
      } catch (launchError) {
        await call({ op: "deleteStudioProject", id: project.id }).catch(() => undefined);
        throw launchError;
      }
    });

  const dataOk = validation?.ok === true;
  const format = validation?.format;
  const methodMatches =
    !dataOk ||
    (method === "dpo" ? format === "preference" : method === "grpo" ? format === "completions" : format !== "preference");
  const fits = plan?.fitsAlone === true;
  const trimmedGoal = goal.trim();
  const duplicateProjectName =
    !targetProjectId &&
    trimmedGoal.length >= 3 &&
    Boolean(projects?.some((item) => item.name.toLowerCase() === trimmedGoal.slice(0, 80).toLowerCase()));

  const step1DisabledReason =
    trimmedGoal.length < 3
      ? "Describe what the model should do better (at least 3 characters)."
      : trimmedGoal.length > 400
        ? "Describe what the model should do better in 400 characters or fewer."
        : duplicateProjectName
          ? "A project with this name already exists."
          : !model
            ? "Choose a local base model to continue."
            : !dataOk
              ? "Choose a valid JSONL examples file to continue."
              : !methodMatches
                ? method === "dpo"
                  ? "DPO requires preference pairs."
                  : method === "grpo"
                    ? "GRPO requires completions data."
                    : "SFT cannot train on preference pairs; switch to DPO."
                : gemma4Plan && !gemma4Plan.ok
                  ? (gemma4Plan.reason ?? "Selected Gemma 4 recipe is not compatible with this checkpoint or Mac.")
                  : null;

  return (
    <div className="space-y-4" data-testid="studio-flow-better" data-step={step}>
      <StudioStepper steps={FINE_TUNE_STEPS} current={step} onSelectStep={setStep} />

      {!pythonReady ? (
        <StudioStatusRow
          tone="warning"
          title="Python training environment not configured"
          description="Set up the pinned mlx-lm environment in Training & lab to run fine-tuning on this Mac."
          action={<Button type="button" size="sm" variant="outline" onClick={onOpenTrainTools}>Set up Python</Button>}
        />
      ) : null}

      <section className="space-y-5 rounded-xl border border-card-border bg-card p-5">
        {step === 1 ? (
          <StudioFineTuneStepOne
            goal={goal}
            onGoal={setGoal}
            model={model}
            onModel={(value) => {
              setModel(value);
              setPlan(undefined);
            }}
            trainable={trainable}
            pythonReady={pythonReady}
            onOpenModels={onOpenModels}
            dataset={dataset}
            validation={validation}
            onChooseData={() => void chooseData()}
            method={method}
            onMethod={(next) => {
              setMethod(next);
              setGemma4Objective("auto");
              setPlan(undefined);
            }}
            gemma4Plan={gemma4Plan}
            gemma4Objective={gemma4Objective}
            onGemma4Objective={(next) => {
              setGemma4Objective(next);
              setPlan(undefined);
            }}
            dpoLdAlphaEnabled={dpoLdAlphaEnabled}
            onDpoLdAlphaEnabled={setDpoLdAlphaEnabled}
            presetId={presetId}
            onPreset={applyPreset}
            fineTuneType={fineTuneType}
            onFineTuneType={setFineTuneType}
            iterationsRaw={iterationsRaw}
            onIterationsRaw={setIterationsRaw}
            rankRaw={rankRaw}
            onRankRaw={setRankRaw}
            lrRaw={lrRaw}
            onLrRaw={setLrRaw}
            effectiveIterations={hyperparameters.iterations}
            effectiveRank={hyperparameters.rank}
            busy={busy}
            disabledReason={step1DisabledReason}
            onCheckFit={() => void checkFit()}
          />
        ) : null}

        {step === 2 && plan ? (
          <div className="space-y-4" data-testid="studio-plan" data-fits={String(fits)}>
            <StudioMemoryHeadroomBar
              totalBytes={macTotalBytes}
              engineBytes={plan.engineFootprintBytes}
              trainingBytes={plan.predictedPeakBytes}
              fits={fits}
            />
            <ul className="space-y-1 text-ui-sm text-foreground">
              <li>
                {TRAINING_PRESETS[presetId].label} {method.toUpperCase()} ({FINE_TUNE_TYPE_LABELS[fineTuneType]}): {hyperparameters.iterations} iterations on {validation?.examples ?? 0} examples.
              </li>
              <li>
                Memory: about {formatBytes(plan.predictedPeakBytes)} while training
                {plan.engineFootprintBytes > 0 ? `; the loaded Engine uses ${formatBytes(plan.engineFootprintBytes)}` : ""}.
              </li>
              <li>
                Time: about {seconds(plan.predictedTotalSeconds)} (
                {plan.throughputBasis === "measured-history"
                  ? "calibrated from your earlier jobs"
                  : "a rough estimate: no earlier job to calibrate from"}
                ).
              </li>
              <li className={fits ? "text-[var(--color-success)]" : "text-destructive"}>
                {fits
                  ? plan.fitsWithEngine
                    ? "It fits beside the loaded Engine."
                    : "It fits on its own; unload the Engine model first for the most headroom."
                  : "It does not fit in this Mac's memory, so it will not start. Choose a smaller base model."}
              </li>
              {plan.warnings.map((warning) => (
                <li key={warning} className="text-foreground-subtle">{warning}</li>
              ))}
            </ul>
            <StudioHardwarePlan
              call={call}
              remoteRecipe
              planText={`about ${formatBytes(plan.predictedPeakBytes)} and ${seconds(plan.predictedTotalSeconds)}`}
              onOpenTrainTools={onOpenTrainTools}
            />
            <div className="flex gap-2 border-t border-border pt-4">
              <Button type="button" size="sm" variant="ghost" onClick={() => setStep(1)}>
                <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                Back
              </Button>
              <Button type="button" size="sm" disabled={!fits} onClick={() => setStep(3)} data-testid="studio-step-train">
                Continue
              </Button>
            </div>
          </div>
        ) : null}

        {step === 3 ? (
          <div className="space-y-4">
            <p className="text-ui-sm text-foreground">
              {targetProjectId
                ? `Starts ${method.toUpperCase()} training inside this project so you can monitor loss and pause or stop it at any time.`
                : `This creates the project "${goal.trim().slice(0, 80)}" and starts training in it. You can watch it and stop it from the project.`}
            </p>
            <div className="flex gap-2 border-t border-border pt-4">
              <Button type="button" size="sm" variant="ghost" onClick={() => setStep(2)}>
                <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                Back
              </Button>
              <Button type="button" size="default" disabled={busy || !pythonReady} data-testid="studio-start-training" onClick={() => void train()}>
                {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <SparklesIcon className="size-4" aria-hidden="true" />}
                Start training
              </Button>
            </div>
          </div>
        ) : null}

        {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
      </section>
    </div>
  );
}
