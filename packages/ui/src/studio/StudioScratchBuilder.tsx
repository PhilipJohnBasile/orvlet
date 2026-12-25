/**
 * Flagship Scratch Model Builder for Studio (`Start from scratch`). Two-column Clean Pro layout:
 * left-hand 3-step guided designer (Design & Corpus -> Hardware & Splits -> Launch) paired with a
 * sticky right-hand `ScratchArchitectureInspector`.
 */
import { useEffect, useMemo, useState } from "react";
import { ArrowLeftIcon, Loader2Icon, RocketIcon } from "lucide-react";
import type { PretrainingLicenseId, StudioProject, TrainingRequest, TrainingResult, TrainingStateView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { formatBytes } from "@/settings/model-library/modelLibraryShared.js";
import {
  computeTinyGptParams,
  estimateTinyGptMemory,
  formatCompactCount,
  matchScratchPreset,
  nearestValidHeadCount,
  recommendedCheckpointEvery,
  recommendedEvalEvery,
  SCRATCH_BOUNDS,
  SCRATCH_PRESETS,
  validHeadCounts,
  type ScratchModelConfig,
  type ScratchPreset,
} from "./scratchArchitectModel.js";
import { ScratchArchitectureInspector } from "./ScratchArchitectureInspector.js";
import { StudioHardwarePlan } from "./StudioHardwarePlan.js";
import { StudioScratchConfigForm } from "./StudioScratchConfigForm.js";
import { StudioStatusRow, StudioStepper } from "./StudioStepper.js";
import type { StudioRecipePrefill } from "./studioRecipes.js";

type Call = (request: TrainingRequest) => Promise<TrainingResult>;

const SCRATCH_STEPS = [
  { step: 1, label: "Design & corpus" },
  { step: 2, label: "Hardware & splits" },
  { step: 3, label: "Launch" },
] as const;

const baseName = (path: string) => path.split("/").at(-1) ?? path;
const clampInt = (raw: string, min: number, max: number, fallback: number): number => {
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
};
const clampFloat = (raw: string, min: number, max: number, fallback: number): number => {
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
};

export function StudioScratchBuilder({
  initial,
  state,
  call,
  targetProjectId,
  projects,
  onStarted,
  onOpenTrainTools,
}: {
  initial?: StudioRecipePrefill;
  state: TrainingStateView;
  call: Call;
  targetProjectId?: string;
  projects?: readonly StudioProject[];
  onStarted: (projectId: string) => void;
  onOpenTrainTools: () => void;
  onBack?: () => void;
}) {
  const platform = usePlatform();
  const { providerSettingsService } = useServices();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [name, setName] = useState(initial?.name ?? "tiny-gpt-nano");
  const [config, setConfig] = useState<ScratchModelConfig>(SCRATCH_PRESETS[0]!.config);
  const [corpusMode, setCorpusMode] = useState<"auto" | "presplit">("auto");
  const [corpus, setCorpus] = useState("");
  const [validCorpus, setValidCorpus] = useState("");
  const [testCorpus, setTestCorpus] = useState("");
  const [tokenizerPath, setTokenizerPath] = useState("");
  const [license, setLicense] = useState<PretrainingLicenseId>("CC0-1.0");
  const [attribution, setAttribution] = useState("");
  const [source, setSource] = useState("");
  const [stepsRaw, setStepsRaw] = useState(String(SCRATCH_PRESETS[0]!.defaultSteps));
  const [batchRaw, setBatchRaw] = useState(String(SCRATCH_PRESETS[0]!.defaultBatchSize));
  const [lrRaw, setLrRaw] = useState(String(SCRATCH_PRESETS[0]!.defaultLearningRate));
  const [warmupRaw, setWarmupRaw] = useState("24");
  const [weightDecayRaw, setWeightDecayRaw] = useState("0.01");
  const [gradClipRaw, setGradClipRaw] = useState("1");
  const [evalEveryOverride, setEvalEveryOverride] = useState("");
  const [checkpointEveryOverride, setCheckpointEveryOverride] = useState("");
  const [seedRaw, setSeedRaw] = useState("1564");
  const [device, setDevice] = useState<"gpu" | "cpu">("gpu");
  const [domainKind, setDomainKind] = useState<"none" | "abc">("none");
  const [macMemory, setMacMemory] = useState<{ totalBytes?: number; chipName?: string }>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void providerSettingsService
      .getLocalMachineMemory()
      .then((value) =>
        setMacMemory({ totalBytes: value.totalBytes, ...(value.chipName ? { chipName: value.chipName } : {}) }),
      )
      .catch(() => undefined);
  }, [providerSettingsService]);

  const activePreset = matchScratchPreset(config);
  const steps = clampInt(stepsRaw, SCRATCH_BOUNDS.steps.min, SCRATCH_BOUNDS.steps.max, 400);
  const batchSize = clampInt(batchRaw, SCRATCH_BOUNDS.batchSize.min, SCRATCH_BOUNDS.batchSize.max, 16);
  const learningRate = clampFloat(lrRaw, 0.00001, 0.1, 0.003);
  const warmupSteps = clampInt(warmupRaw, 0, Math.min(5000, steps), Math.min(24, steps));
  const weightDecay = clampFloat(weightDecayRaw, 0, 1, 0.01);
  const gradientClip = clampFloat(gradClipRaw, 0.05, 100, 1);
  const evalEvery = evalEveryOverride.trim()
    ? clampInt(evalEveryOverride, 1, 5000, recommendedEvalEvery(steps))
    : recommendedEvalEvery(steps);
  const checkpointEvery = checkpointEveryOverride.trim()
    ? clampInt(checkpointEveryOverride, 1, 20_000, recommendedCheckpointEvery(steps))
    : recommendedCheckpointEvery(steps);
  const seed = clampInt(seedRaw, 0, 2_147_483_647, 1564);

  const headOptions = useMemo(() => validHeadCounts(config.dModel), [config.dModel]);
  const params = useMemo(() => computeTinyGptParams(config), [config]);
  const mem = useMemo(() => estimateTinyGptMemory(config, { steps, batchSize }), [config, steps, batchSize]);
  const pythonReady = Boolean(state.addon.python);

  const applyPreset = (presetId: ScratchPreset["id"]) => {
    const preset = SCRATCH_PRESETS.find((item) => item.id === presetId);
    if (!preset) return;
    setConfig(preset.config);
    setStepsRaw(String(preset.defaultSteps));
    setBatchRaw(String(preset.defaultBatchSize));
    setLrRaw(String(preset.defaultLearningRate));
    setWarmupRaw(String(Math.min(30, Math.max(1, Math.round(preset.defaultSteps * 0.05)))));
    if (!initial?.name && /^tiny-gpt-(nano|micro|small|studio-max)$/u.test(name)) {
      setName(`tiny-gpt-${preset.id}`);
    }
  };

  const updateDimension = (key: keyof ScratchModelConfig, raw: string) => {
    const bounds = SCRATCH_BOUNDS[key];
    const nextVal = clampInt(raw, bounds.min, bounds.max, config[key]);
    setConfig((prev) => {
      const updated = { ...prev, [key]: nextVal };
      if (key === "dModel") updated.heads = nearestValidHeadCount(nextVal, prev.heads);
      return updated;
    });
  };

  const pickFile = async (onPicked: (path: string) => void) => {
    setBusy(true);
    setError(null);
    try {
      const picked = await platform.selectFile();
      if (picked) onPicked(picked);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  const corpusReady = corpusMode === "auto" ? corpus !== "" : corpus !== "" && validCorpus !== "";
  const projectNameCandidate = name.trim().slice(0, 80);
  const duplicateProjectName =
    !targetProjectId &&
    projectNameCandidate.length > 0 &&
    Boolean(projects?.some((item) => item.name.toLowerCase() === projectNameCandidate.toLowerCase()));
  const step1Ready = Boolean(projectNameCandidate) && !duplicateProjectName && corpusReady && Number(stepsRaw) > 0;
  const disabledReason = !projectNameCandidate
    ? "Enter a name for this model."
    : duplicateProjectName
      ? "A project with this name already exists."
      : !corpusReady
        ? corpusMode === "auto"
          ? "Choose a UTF-8 training corpus (.jsonl, .txt, or .abc)."
          : "Choose both a training split and a validation split."
        : Number(stepsRaw) <= 0
          ? "Steps must be at least 1."
          : null;

  const planText = `${formatCompactCount(params.total)}-param TinyGPT (${config.layers}L·${config.dModel}d·${config.heads}h), ${steps} steps`;

  const launch = async () => {
    setBusy(true);
    setError(null);
    try {
      const projectName = name.trim().slice(0, 80);
      if (!projectName) throw new Error("Enter a name for this model.");
      const goalText = `Scratch build: ${planText}`.slice(0, 400);
      const experimentCorpus =
        corpusMode === "presplit"
          ? {
              mode: "presplit" as const,
              trainPath: corpus,
              validationPath: validCorpus,
              ...(testCorpus ? { testPath: testCorpus } : {}),
            }
          : { mode: "auto" as const, path: corpus };

      const startRequest = {
        op: "startPretraining" as const,
        experiment: {
          name: projectName,
          license: { spdxId: license, attribution: attribution.trim(), source: source.trim() || corpus },
          corpus: experimentCorpus,
          route: { kind: "local" as const },
          seed,
          tokenizer: { vocabSize: config.vocabSize, ...(tokenizerPath ? { tokenizerPath } : {}) },
          model: {
            contextLength: config.contextLength,
            dModel: config.dModel,
            layers: config.layers,
            heads: config.heads,
            feedForward: config.feedForward,
          },
          training: {
            steps,
            batchSize,
            learningRate,
            warmupSteps,
            weightDecay,
            gradientClip,
            evalEvery,
            checkpointEvery,
            device,
          },
          domain: { kind: domainKind, samples: domainKind === "abc" ? 16 : 8, temperature: 0.8, maxNewTokens: Math.min(config.contextLength, 256) },
        },
      };
      if (targetProjectId) {
        const result = await call(startRequest);
        if (!result.jobId) throw new Error("The pretraining run did not start.");
        await call({ op: "assignToStudioProject", projectId: targetProjectId, kind: "job", id: result.jobId });
        onStarted(targetProjectId);
        return;
      }
      if (projects?.some((item) => item.name.toLowerCase() === projectName.toLowerCase())) {
        throw new Error("A project with this name already exists.");
      }
      const created = await call({ op: "createStudioProject", name: projectName, goal: goalText });
      const project = (created.studioProjects ?? []).find((item) => item.name.toLowerCase() === projectName.toLowerCase());
      if (!project) throw new Error("The project was not created.");
      try {
        const result = await call(startRequest);
        if (!result.jobId) throw new Error("The pretraining run did not start.");
        await call({ op: "assignToStudioProject", projectId: project.id, kind: "job", id: result.jobId });
        onStarted(project.id);
      } catch (launchError) {
        await call({ op: "deleteStudioProject", id: project.id }).catch(() => undefined);
        throw launchError;
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="studio-flow-scratch" data-step={step}>
      <StudioStepper steps={SCRATCH_STEPS} current={step} onSelectStep={setStep} />

      {!pythonReady ? (
        <StudioStatusRow
          tone="warning"
          testId="studio-scratch-python-warning"
          title="Python training environment not configured"
          description="You can design and check your architecture now, then set up the pinned mlx-lm environment in Training & lab before launching."
          action={
            <Button type="button" size="sm" variant="outline" onClick={onOpenTrainTools} data-testid="studio-recipe-open-train-tools">
              Set up Python
            </Button>
          }
        />
      ) : null}

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <section className="space-y-4 rounded-xl border border-card-border bg-card p-4">
          {step === 1 ? (
            <StudioScratchConfigForm
              name={name}
              onName={setName}
              config={config}
              activePreset={activePreset}
              onApplyPreset={applyPreset}
              onUpdateDimension={updateDimension}
              onHeadsChange={(heads) => setConfig((prev) => ({ ...prev, heads }))}
              headOptions={headOptions}
              corpusMode={corpusMode}
              onCorpusMode={setCorpusMode}
              corpus={corpus}
              validCorpus={validCorpus}
              testCorpus={testCorpus}
              tokenizerPath={tokenizerPath}
              onPickCorpus={() =>
                void pickFile((picked) => {
                  setCorpus(picked);
                  if (picked.toLowerCase().endsWith(".abc")) setDomainKind("abc");
                })
              }
              onPickValidCorpus={() => void pickFile(setValidCorpus)}
              onPickTestCorpus={() => void pickFile(setTestCorpus)}
              onPickTokenizer={() => void pickFile(setTokenizerPath)}
              onClearTokenizer={() => setTokenizerPath("")}
              license={license}
              onLicense={setLicense}
              attribution={attribution}
              onAttribution={setAttribution}
              source={source}
              onSource={setSource}
              steps={steps}
              stepsRaw={stepsRaw}
              onStepsRaw={setStepsRaw}
              batchRaw={batchRaw}
              onBatchRaw={setBatchRaw}
              lrRaw={lrRaw}
              onLrRaw={setLrRaw}
              warmupRaw={warmupRaw}
              onWarmupRaw={setWarmupRaw}
              weightDecayRaw={weightDecayRaw}
              onWeightDecayRaw={setWeightDecayRaw}
              gradClipRaw={gradClipRaw}
              onGradClipRaw={setGradClipRaw}
              evalEveryOverride={evalEveryOverride}
              onEvalEveryOverride={setEvalEveryOverride}
              checkpointEveryOverride={checkpointEveryOverride}
              onCheckpointEveryOverride={setCheckpointEveryOverride}
              seedRaw={seedRaw}
              onSeedRaw={setSeedRaw}
              device={device}
              onDevice={setDevice}
              domainKind={domainKind}
              onDomainKind={setDomainKind}
              busy={busy}
              step1Ready={step1Ready}
              disabledReason={disabledReason}
              onContinue={() => setStep(2)}
            />
          ) : null}

          {step === 2 ? (
            <div className="space-y-4">
              <StudioHardwarePlan call={call} remoteRecipe planText={planText} outputBytes={mem.checkpointDiskBytes} onOpenTrainTools={onOpenTrainTools} />
              <div className="space-y-1.5 rounded-lg border border-border bg-surface p-3.5 text-ui-sm text-foreground-subtle">
                <div className="font-medium text-foreground">Verification &amp; attestation plan</div>
                <p>
                  Trains a {params.total.toLocaleString()}-parameter TinyGPT ({config.vocabSize} BPE vocab) for {steps} steps on{" "}
                  <span className="font-mono text-ui-xs text-foreground">{baseName(corpus)}</span> under <span className="text-foreground">{license}</span>.
                </p>
                <p>
                  Evaluates held-out loss every {evalEvery} {evalEvery === 1 ? "step" : "steps"}, saves hash-bound checkpoints every {checkpointEvery} steps (~{formatBytes(mem.checkpointDiskBytes)} each), and reloads saved weights from disk to attest reproducibility.
                </p>
              </div>
              <div className="flex items-center gap-2 border-t border-border pt-4">
                <Button type="button" size="sm" variant="ghost" onClick={() => setStep(1)}>
                  <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                  Back
                </Button>
                <Button type="button" size="sm" data-testid="studio-recipe-continue" onClick={() => setStep(3)}>
                  Continue
                </Button>
              </div>
            </div>
          ) : null}

          {step === 3 ? (
            <div className="space-y-4">
              <div className="space-y-2" data-testid="studio-recipe-summary">
                <h2 className="text-ui-base font-medium text-foreground">Ready to pretrain from scratch</h2>
                <p className="text-ui-sm text-foreground-subtle">
                  {targetProjectId
                    ? `Starts "${name.trim().slice(0, 80)}" inside this project and opens the live run observatory.`
                    : `Creates the project "${name.trim().slice(0, 80)}", starts pretraining there, and shows the loss curve, baseline comparison, and reload attestation when it finishes.`}{" "}
                  {planText}.
                </p>
              </div>
              <div className="flex items-center gap-2 border-t border-border pt-4">
                <Button type="button" size="sm" variant="ghost" onClick={() => setStep(2)}>
                  <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                  Back
                </Button>
                <Button type="button" size="default" disabled={busy || !pythonReady} data-testid="studio-recipe-start" onClick={() => void launch()}>
                  {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <RocketIcon className="size-4" aria-hidden="true" />}
                  Start pretraining
                </Button>
              </div>
            </div>
          ) : null}

          {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
        </section>

        <ScratchArchitectureInspector
          config={config}
          steps={steps}
          batchSize={batchSize}
          learningRate={learningRate}
          warmupSteps={warmupSteps}
          evalEvery={evalEvery}
          macMemoryBytes={macMemory.totalBytes}
          chipName={macMemory.chipName}
        />
      </div>
    </div>
  );
}
