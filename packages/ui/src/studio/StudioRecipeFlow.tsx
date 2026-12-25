/**
 * Studio recipe flows (specs/studio.md, S-2 and S-3):
 *   - "scratch" renders the dedicated two-column `StudioScratchBuilder`
 *   - "optimize" (Quantize / Prune / Distill), "combine" (Merge adapter), and "convert" (GGUF -> MLX)
 *     use this 3-step guided flow.
 */
import { useEffect, useMemo, useState } from "react";
import { BoxesIcon, GraduationCapIcon, MergeIcon, ScissorsIcon, Wand2Icon } from "lucide-react";
import {
  adapterFormatSummary,
  formatModelDisplayName,
  isNativeFoldablePeftAdapter,
  type OrvletEngineModel,
  type StudioProject,
  type TrainingAdapterView,
  type TrainingRequest,
  type TrainingResult,
  type TrainingStateView,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { ggufConvertibleModels, mlxQuantizableModels, prunableModels } from "@/settings/model-library/trainShared.js";
import { StudioRecipeStepOne } from "./StudioRecipeStepOne.js";
import { StudioRecipeLaunchStep, StudioRecipePlanStep } from "./StudioRecipeStepsTail.js";
import {
  distillFileProblem,
  evaluateStudioRecipeReadiness,
  launchStudioRecipeProject,
} from "./StudioRecipeValidationFields.js";
import { StudioScratchBuilder } from "./StudioScratchBuilder.js";
import { StudioStatusRow, StudioStepper } from "./StudioStepper.js";
import {
  buildStudioRecipeRequest,
  defaultRecipeName,
  expectedOutputBytes,
  type StudioOptimizeMethod,
  type StudioRecipeId,
  type StudioRecipePrefill,
} from "./studioRecipes.js";

type Call = (request: TrainingRequest) => Promise<TrainingResult>;
type Validation = NonNullable<TrainingResult["validation"]>;

export function StudioRecipeFlow({
  recipe,
  initial,
  models,
  adapters,
  state,
  call,
  targetProjectId,
  projects,
  onStarted,
  onOpenModels,
  onOpenTrainTools,
  onBack,
}: {
  recipe: Exclude<StudioRecipeId, "better">;
  initial?: StudioRecipePrefill;
  models: readonly OrvletEngineModel[];
  adapters: readonly TrainingAdapterView[];
  state: TrainingStateView;
  call: Call;
  targetProjectId?: string;
  projects?: readonly StudioProject[];
  onStarted: (projectId: string) => void;
  onOpenModels?: () => void;
  onOpenTrainTools: () => void;
  onBack?: () => void;
}) {
  const platform = usePlatform();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [method, setMethod] = useState<StudioOptimizeMethod>(initial?.method ?? "quantize");
  const [model, setModel] = useState(initial?.model ?? "");
  const [combineBaseModel, setCombineBaseModel] = useState("");
  const [calibrationPath, setCalibrationPath] = useState("");
  const [teacherModel, setTeacherModel] = useState(initial?.teacherModel ?? "");
  const [adapterId, setAdapterId] = useState(initial?.adapterId ?? adapters[0]?.record.id ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [bits, setBits] = useState<number>(initial?.bits ?? 4);
  const [groupSize, setGroupSize] = useState<number>(initial?.groupSize ?? 64);
  const [pruneLayerRaw, setPruneLayerRaw] = useState("");
  const [maxLossRatioRaw, setMaxLossRatioRaw] = useState("1.5");
  const [dataset, setDataset] = useState("");
  const [heldOut, setHeldOut] = useState("");
  const [datasetValidation, setDatasetValidation] = useState<Validation | undefined>(undefined);
  const [heldOutValidation, setHeldOutValidation] = useState<Validation | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trainable = useMemo(
    () =>
      models
        .filter((item) => item.kind === "chat" && (item.format === "mlx" || item.format === "safetensors"))
        .sort((a, b) => a.id.localeCompare(b.id)),
    [models],
  );
  const quantizable = useMemo(() => mlxQuantizableModels(models), [models]);
  const prunable = useMemo(() => prunableModels(models).filter((item) => item.format === "safetensors"), [models]);
  const convertible = useMemo(() => ggufConvertibleModels(models), [models]);
  const sourceModel = useMemo(() => models.find((item) => item.id === model), [model, models]);
  const chosenAdapter = useMemo(() => adapters.find((item) => item.record.id === adapterId), [adapterId, adapters]);
  const isPeftNative = Boolean(chosenAdapter && isNativeFoldablePeftAdapter(chosenAdapter.record));
  const effectiveCombineBase = useMemo(() => {
    if (!chosenAdapter) return "";
    if (combineBaseModel && quantizable.some((item) => item.id === combineBaseModel)) return combineBaseModel;
    if (isPeftNative) {
      const exact = quantizable.find((item) => item.id === chosenAdapter.record.baseModel);
      return exact?.id ?? combineBaseModel;
    }
    return chosenAdapter.record.baseModel;
  }, [chosenAdapter, combineBaseModel, isPeftNative, quantizable]);

  useEffect(() => {
    if (recipe === "scratch") return;
    if (!name && initial?.model) setName(defaultRecipeName(initial.model, recipe, initial?.method ?? method));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recipe, initial?.model]);

  if (recipe === "scratch") {
    return (
      <StudioScratchBuilder
        initial={initial}
        state={state}
        call={call}
        targetProjectId={targetProjectId}
        projects={projects}
        onStarted={onStarted}
        onOpenTrainTools={onOpenTrainTools}
        onBack={onBack}
      />
    );
  }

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

  const chooseFile = (
    setPath: (path: string) => void,
    validate?: (validation: Validation | undefined) => void,
  ) =>
    run(async () => {
      const path = await platform.selectFile();
      if (!path) return;
      setPath(path);
      if (validate) {
        validate(undefined);
        const result = await call({ op: "validateDataset", path });
        validate(result.validation);
      }
    });

  const pruneHeldOutOk = heldOutValidation?.ok === true && (heldOutValidation.examples ?? 0) <= 20_000;
  const distillTrainProblem = method === "distill" ? distillFileProblem(datasetValidation, "Training file") : null;
  const distillHeldOutProblem = method === "distill" ? distillFileProblem(heldOutValidation, "Held-out file") : null;
  const heldOutOk = method === "distill" ? distillHeldOutProblem === null && heldOut !== "" : pruneHeldOutOk;
  const teacherReady = method !== "distill" || (teacherModel !== "" && teacherModel !== model);
  const projectNameCandidate = name.trim().slice(0, 80);
  const duplicateProjectName =
    !targetProjectId &&
    projectNameCandidate.length > 0 &&
    Boolean(projects?.some((item) => item.name.toLowerCase() === projectNameCandidate.toLowerCase()));

  const { ready, disabledReason } = evaluateStudioRecipeReadiness({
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
  });

  const outputBytes =
    recipe === "combine"
      ? models.find((item) => item.id === (effectiveCombineBase || chosenAdapter?.record.baseModel))?.sizeBytes
      : recipe === "optimize" && method === "distill"
        ? undefined
        : recipe === "optimize" && method === "prune"
          ? sourceModel?.sizeBytes
          : expectedOutputBytes(sourceModel?.sizeBytes, recipe === "convert" ? (bits === 8 ? 8 : 4) : bits, groupSize);

  const defaultPruneLayer = Math.max(0, (sourceModel?.layers ?? 1) - 1);
  const pruneLayerIndex = Number.isFinite(Number.parseInt(pruneLayerRaw, 10))
    ? Math.max(0, Number.parseInt(pruneLayerRaw, 10))
    : defaultPruneLayer;
  const maxLossRatio =
    Number.isFinite(Number.parseFloat(maxLossRatioRaw)) && Number.parseFloat(maxLossRatioRaw) >= 1
      ? Number.parseFloat(maxLossRatioRaw)
      : 1.5;

  const planText =
    recipe === "combine" && chosenAdapter
      ? isPeftNative
        ? `${chosenAdapter.record.name} (${adapterFormatSummary(chosenAdapter.record)}) folded natively into ${formatModelDisplayName(effectiveCombineBase || chosenAdapter.record.baseModel)}`
        : `${chosenAdapter.record.name} merged into ${formatModelDisplayName(chosenAdapter.record.baseModel)}`
      : recipe === "convert"
        ? `GGUF → MLX ${bits === 8 ? 8 : 4}-bit`
        : method === "distill"
          ? "teacher logit distillation into student"
          : method === "prune"
            ? `remove layer ${pruneLayerIndex}, keep if held-out loss ≤ ${maxLossRatio}×`
            : `uniform ${bits}-bit, group ${groupSize}`;

  const needsPython =
    recipe === "convert"
      ? false
      : recipe === "optimize" && method === "quantize"
        ? false
        : recipe === "combine"
          ? Boolean(chosenAdapter && !isPeftNative)
          : true;
  const toolsReady = needsPython ? Boolean(state.addon.python) : state.engineAvailable;

  const steps = [
    {
      step: 1 as const,
      label: recipe === "combine" ? "Choose adapter" : recipe === "convert" ? "Choose GGUF model" : "Method & model",
    },
    { step: 2 as const, label: "Fit & plan" },
    { step: 3 as const, label: "Launch" },
  ] as const;

  const StartIcon =
    recipe === "combine"
      ? MergeIcon
      : recipe === "convert"
        ? BoxesIcon
        : method === "prune"
          ? ScissorsIcon
          : method === "distill"
            ? GraduationCapIcon
            : Wand2Icon;

  const start = () =>
    run(async () => {
      const projectName = name.trim().slice(0, 80);
      if (!projectName) throw new Error("Enter a build name to continue.");
      const goalText = `Studio recipe: ${planText}`;
      if (goalText.length > 400) throw new Error("Project goal must be 400 characters or fewer.");
      const request = buildStudioRecipeRequest({
        recipe,
        method,
        projectName,
        model,
        teacherModel,
        chosenAdapter,
        effectiveCombineBase,
        isPeftNative,
        calibrationPath,
        bits,
        groupSize,
        heldOut,
        dataset,
        pruneLayerIndex,
        maxLossRatio,
      });
      await launchStudioRecipeProject({
        call,
        request,
        projectName,
        goalText,
        targetProjectId,
        projects,
        projectBaseModel: recipe === "combine" ? (effectiveCombineBase || chosenAdapter?.record.baseModel) : model,
        onStarted,
      });
    });

  return (
    <div className="space-y-4" data-testid={`studio-flow-${recipe}`} data-step={step}>
      <StudioStepper steps={steps} current={step} onSelectStep={setStep} />

      {!toolsReady ? (
        <StudioStatusRow
          tone="warning"
          title={needsPython ? "Python training environment not configured" : "Orvlet Engine unavailable"}
          description={
            needsPython
              ? "Set up the pinned Python environment in Training & lab before launching this build."
              : "This build does not include the Orvlet Engine required to convert or quantize models."
          }
          action={
            needsPython ? (
              <Button type="button" size="sm" variant="outline" onClick={onOpenTrainTools} data-testid="studio-recipe-open-train-tools">
                Set up Python
              </Button>
            ) : null
          }
        />
      ) : null}

      <section className="space-y-5 rounded-xl border border-card-border bg-card p-5">
        {step === 1 ? (
          <StudioRecipeStepOne
            recipe={recipe}
            method={method}
            onMethod={(next) => {
              setMethod(next);
              setDatasetValidation(undefined);
              setHeldOutValidation(undefined);
            }}
            model={model}
            onModel={setModel}
            teacherModel={teacherModel}
            onTeacherModel={setTeacherModel}
            combine={{
              adapterId,
              onAdapterId: (nextId) => {
                setAdapterId(nextId);
                setCombineBaseModel("");
              },
              baseModel: effectiveCombineBase,
              onBaseModel: setCombineBaseModel,
              calibrationPath,
              onChooseCalibration: () => void chooseFile(setCalibrationPath),
              onClearCalibration: () => setCalibrationPath(""),
              models,
              adapters,
              call,
              onAdapterImported: (imported) => {
                setAdapterId(imported.record.id);
                const matched = quantizable.find((item) => item.id === imported.record.baseModel);
                setCombineBaseModel(matched?.id ?? "");
                setName(defaultRecipeName(matched?.id ?? imported.record.name, "combine"));
              },
            }}
            name={name}
            onName={setName}
            bits={bits}
            onBits={setBits}
            groupSize={groupSize}
            onGroupSize={setGroupSize}
            pruneLayerRaw={pruneLayerRaw}
            onPruneLayerRaw={setPruneLayerRaw}
            defaultPruneLayer={defaultPruneLayer}
            maxLossRatioRaw={maxLossRatioRaw}
            onMaxLossRatioRaw={setMaxLossRatioRaw}
            dataset={dataset}
            heldOut={heldOut}
            heldOutOk={heldOutOk}
            validation={datasetValidation}
            heldOutValidation={heldOutValidation}
            onChooseDataset={() => void chooseFile(setDataset, setDatasetValidation)}
            onChooseHeldOut={() => void chooseFile(setHeldOut, setHeldOutValidation)}
            trainable={trainable}
            quantizable={quantizable}
            prunable={prunable}
            convertible={convertible}
            sourceModel={sourceModel}
            outputBytes={outputBytes}
            busy={busy}
            ready={ready}
            disabledReason={disabledReason}
            hasParentWarning={!toolsReady}
            onOpenModels={onOpenModels}
            onContinue={() => setStep(2)}
          />
        ) : null}

        {step === 2 ? (
          <StudioRecipePlanStep
            call={call}
            planText={planText}
            outputBytes={outputBytes}
            onOpenTrainTools={onOpenTrainTools}
            chosenAdapter={chosenAdapter}
            isPeftNative={isPeftNative}
            effectiveCombineBase={effectiveCombineBase}
            calibrationPath={calibrationPath}
            recipe={recipe}
            method={method}
            model={model}
            teacherModel={teacherModel}
            dataset={dataset}
            pruneLayerIndex={pruneLayerIndex}
            maxLossRatio={maxLossRatio}
            onBack={() => setStep(1)}
            onContinue={() => setStep(3)}
          />
        ) : null}

        {step === 3 ? (
          <StudioRecipeLaunchStep
            name={name}
            targetProjectId={targetProjectId}
            planText={planText}
            busy={busy}
            toolsReady={toolsReady}
            StartIcon={StartIcon}
            onBack={() => setStep(2)}
            onStart={() => void start()}
          />
        ) : null}

        {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
      </section>
    </div>
  );
}
