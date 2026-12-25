/**
 * Train → Small-model pretraining (specs/small-model-pretraining-row1564.md): bounded experiments
 * that train a byte-level BPE tokenizer and a decoder-only transformer from scratch on a licensed
 * corpus, with frozen splits, hash-bound checkpoints, live architecture sizing, and visual held-out
 * telemetry. Main attests every report; nothing is claimed beyond recorded measurements.
 */
import { useMemo, useState } from "react";
import { Loader2Icon } from "lucide-react";
import type { TrainingRequest } from "@orvlet/shared/train-and-export";
import {
  isTrainingJobActive,
  PRETRAINING_ALLOWED_LICENSES,
  type PretrainingLicenseId,
  type PretrainingUploadPlan,
  type TrainingStateView,
} from "@orvlet/shared/train-and-export";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import {
  computeTinyGptParams,
  matchScratchPreset,
  nearestValidHeadCount,
  recommendedCheckpointEvery,
  recommendedEvalEvery,
  SCRATCH_BOUNDS,
  SCRATCH_PRESETS,
  validHeadCounts,
  type ScratchModelConfig,
  type ScratchPreset,
} from "@/studio/scratchArchitectModel.js";
import type { TrainCall } from "./trainCall.js";
import { TrainPretrainingExperimentRow } from "./TrainPretrainingExperimentRow.js";
import { RunnerUploadPlan } from "./TrainPretrainingRunnerPlanRow1564.js";

function integer(value: string, fallback: number): number {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clampInt(value: string, min: number, max: number, fallback: number): number {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

export function TrainPretrainingRow1564({ state, call, ready }: { state: TrainingStateView; call: TrainCall; ready: boolean }) {
  const platform = usePlatform();
  const [name, setName] = useState("");
  const [corpus, setCorpus] = useState<string | null>(null);
  const [license, setLicense] = useState<PretrainingLicenseId | "">("");
  const [attribution, setAttribution] = useState("");
  const [modelConfig, setModelConfig] = useState<ScratchModelConfig>(SCRATCH_PRESETS[0]!.config);
  const [steps, setSteps] = useState("1200");
  const [batchSize, setBatchSize] = useState("16");
  const [vocabSize, setVocabSize] = useState("384");
  const [seed, setSeed] = useState("1564");
  const [device, setDevice] = useState<"gpu" | "cpu">("gpu");
  const [abc, setAbc] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const providers = state.externalPretrainingProviders ?? [];
  const [providerId, setProviderId] = useState<string>("local");
  const [plan, setPlan] = useState<PretrainingUploadPlan | null>(null);
  const [maxCents, setMaxCents] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const external = providerId !== "local" && providers.some((provider) => provider.id === providerId);
  const runnerRoute = external && providerId.startsWith("runner:");
  const [maxMinutes, setMaxMinutes] = useState("60");
  const [deleteAfterImport, setDeleteAfterImport] = useState(true);

  const effectiveConfig: ScratchModelConfig = useMemo(
    () => ({ ...modelConfig, vocabSize: clampInt(vocabSize, SCRATCH_BOUNDS.vocabSize.min, SCRATCH_BOUNDS.vocabSize.max, 384) }),
    [modelConfig, vocabSize],
  );
  const params = useMemo(() => computeTinyGptParams(effectiveConfig), [effectiveConfig]);
  const headOptions = useMemo(() => validHeadCounts(effectiveConfig.dModel), [effectiveConfig.dModel]);
  const activePreset = matchScratchPreset(effectiveConfig);

  const minutes = integer(maxMinutes, 0);
  const ceiling = integer(maxCents, 0);
  const running = state.jobs.some(isTrainingJobActive);
  const experiments = state.pretraining ?? [];
  const approved =
    !external ||
    (plan !== null &&
      plan.providerId === providerId &&
      acknowledged &&
      (runnerRoute ? minutes >= 1 && minutes <= 1440 : ceiling > 0 && plan.quoteCents <= ceiling));
  const canStart = ready && !busy && !running && name.trim().length > 0 && corpus !== null && license !== "" && approved;

  const resetApproval = () => {
    setPlan(null);
    setAcknowledged(false);
  };

  const applyPreset = (presetId: ScratchPreset["id"]) => {
    const preset = SCRATCH_PRESETS.find((item) => item.id === presetId);
    if (!preset) return;
    setModelConfig(preset.config);
    setVocabSize(String(preset.config.vocabSize));
    setBatchSize(String(preset.defaultBatchSize));
  };

  const updateModelField = (key: Exclude<keyof ScratchModelConfig, "vocabSize" | "heads">, raw: string) => {
    const bounds = SCRATCH_BOUNDS[key];
    const next = clampInt(raw, bounds.min, bounds.max, modelConfig[key]);
    setModelConfig((prev) => {
      const updated = { ...prev, [key]: next };
      if (key === "dModel") updated.heads = nearestValidHeadCount(next, prev.heads);
      return updated;
    });
  };

  const chooseCorpus = async () => {
    setError(null);
    try {
      const path = await platform.selectFile();
      if (!path) return;
      setCorpus(path);
      resetApproval();
      if (!name) setName((path.split("/").at(-1) ?? "experiment").replace(/\.[A-Za-z0-9]+$/u, ""));
    } catch (chooseError) {
      setError(chooseError instanceof Error ? chooseError.message : String(chooseError));
    }
  };

  const draft = (
    route: Extract<TrainingRequest, { op: "startPretraining" }>["experiment"]["route"],
  ): Extract<TrainingRequest, { op: "startPretraining" }>["experiment"] | null => {
    if (!corpus || license === "") return null;
    const totalSteps = clampInt(steps, SCRATCH_BOUNDS.steps.min, SCRATCH_BOUNDS.steps.max, 1200);
    return {
      name: name.trim(),
      license: { spdxId: license, attribution: attribution.trim(), source: corpus },
      corpus: { mode: "auto", path: corpus },
      route,
      seed: integer(seed, 1564),
      tokenizer: { vocabSize: effectiveConfig.vocabSize },
      model: {
        contextLength: effectiveConfig.contextLength,
        dModel: effectiveConfig.dModel,
        layers: effectiveConfig.layers,
        heads: effectiveConfig.heads,
        feedForward: effectiveConfig.feedForward,
      },
      training: {
        steps: totalSteps,
        batchSize: clampInt(batchSize, SCRATCH_BOUNDS.batchSize.min, SCRATCH_BOUNDS.batchSize.max, 16),
        learningRate: 0.003,
        warmupSteps: Math.min(30, totalSteps),
        weightDecay: 0.01,
        gradientClip: 1,
        evalEvery: recommendedEvalEvery(totalSteps),
        checkpointEvery: recommendedCheckpointEvery(totalSteps),
        device,
      },
      domain: { kind: abc ? "abc" : "none", samples: 32, temperature: 0.8, maxNewTokens: 320 },
    };
  };

  const reviewUpload = async () => {
    const experiment = draft({ kind: "local" });
    if (!experiment || !external) return;
    setBusy(true);
    setError(null);
    try {
      const result = await call({ op: "planPretrainingUpload", providerId, experiment });
      if (!result.uploadPlan) throw new Error("The upload list could not be read.");
      setPlan(result.uploadPlan);
      setMaxCents(String(result.uploadPlan.quoteCents));
      setAcknowledged(false);
    } catch (planError) {
      resetApproval();
      setError(planError instanceof Error ? planError.message : String(planError));
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    const experiment =
      external && plan && runnerRoute && plan.identity
        ? draft({
            kind: "runner",
            environment: providerId.slice("runner:".length),
            expectedIdentity: plan.identity,
            uploadScope: { approvedFileSha256: plan.files.map((file) => file.sha256) },
            budget: { maxMinutes: minutes, acknowledged: true },
            retention: deleteAfterImport ? "delete-after-import" : "keep-on-runner",
          })
        : external && plan
          ? draft({
              kind: "external",
              providerId,
              uploadScope: { approvedFileSha256: plan.files.map((file) => file.sha256) },
              budget: { maxCents: ceiling, acknowledged: true },
            })
          : draft({ kind: "local" });
    if (!experiment) return;
    setBusy(true);
    setError(null);
    try {
      await call({ op: "startPretraining", experiment });
    } catch (startError) {
      setError(startError instanceof Error ? startError.message : String(startError));
    } finally {
      setBusy(false);
    }
  };

  if (!ready && experiments.length === 0) return null;
  return (
    <div className="space-y-2.5" data-testid="train-pretraining">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-ui-base font-medium text-foreground">Small-model pretraining from scratch</div>
        <Badge variant="outline" className="font-mono tabular-nums">
          {params.total.toLocaleString()} params · TinyGPT
        </Badge>
      </div>
      <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
        Train a byte-level BPE tokenizer and a decoder-only transformer from scratch on a corpus you have the right to use. Splits are frozen by
        hash, near-duplicate leakage and tokenizer drift are rejected, and saved weights are reloaded from disk before evaluation.
      </p>
      {ready ? (
        <SettingsGroupCard>
          <div className="space-y-4 px-4 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="sm" variant="outline" disabled={busy || running} data-testid="pretraining-choose-corpus" onClick={() => void chooseCorpus()}>
                  Choose corpus (.abc or .jsonl)
                </Button>
                <span className="truncate font-mono text-ui-xs text-foreground-subtle" data-testid="pretraining-corpus">
                  {corpus ?? "No corpus chosen"}
                </span>
              </div>
              <SegmentedControl
                label="Architecture preset"
                value={activePreset === "custom" ? null : activePreset}
                onValueChange={applyPreset}
                options={SCRATCH_PRESETS.map((preset) => ({ value: preset.id, label: preset.label }))}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <label className="flex flex-col gap-1 text-ui-xs font-medium text-foreground-subtle">
                Experiment name
                <Input aria-label="Experiment name" placeholder="Experiment name" value={name} onChange={(e) => setName(e.target.value)} data-testid="pretraining-name" />
              </label>
              <label className="flex flex-col gap-1 text-ui-xs font-medium text-foreground-subtle">
                Corpus license
                <Select value={license} onValueChange={(value) => setLicense(value as PretrainingLicenseId)}>
                  <SelectTrigger aria-label="Corpus license" data-testid="pretraining-license">
                    <SelectValue placeholder="Corpus license" />
                  </SelectTrigger>
                  <SelectContent>
                    {PRETRAINING_ALLOWED_LICENSES.map((id) => (
                      <SelectItem key={id} value={id}>
                        {id}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
              <label className="flex flex-col gap-1 text-ui-xs font-medium text-foreground-subtle">
                Attribution (optional)
                <Input aria-label="Attribution" placeholder="Attribution (optional)" value={attribution} onChange={(e) => setAttribution(e.target.value)} />
              </label>
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
              <label className="flex flex-col gap-1 text-ui-xs font-medium text-foreground-subtle">
                d_model
                <Input aria-label="Model dimension" value={String(modelConfig.dModel)} inputMode="numeric" onChange={(e) => updateModelField("dModel", e.target.value)} />
              </label>
              <label className="flex flex-col gap-1 text-ui-xs font-medium text-foreground-subtle">
                Layers
                <Input aria-label="Layers" value={String(modelConfig.layers)} inputMode="numeric" onChange={(e) => updateModelField("layers", e.target.value)} />
              </label>
              <label className="flex flex-col gap-1 text-ui-xs font-medium text-foreground-subtle">
                Heads
                <Select value={String(modelConfig.heads)} onValueChange={(v) => setModelConfig((prev) => ({ ...prev, heads: Number(v) }))}>
                  <SelectTrigger aria-label="Heads"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {headOptions.map((h) => <SelectItem key={h} value={String(h)}>{h}</SelectItem>)}
                  </SelectContent>
                </Select>
              </label>
              <label className="flex flex-col gap-1 text-ui-xs font-medium text-foreground-subtle">
                FFN width
                <Input aria-label="FFN width" value={String(modelConfig.feedForward)} inputMode="numeric" onChange={(e) => updateModelField("feedForward", e.target.value)} />
              </label>
              <label className="flex flex-col gap-1 text-ui-xs font-medium text-foreground-subtle">
                Context
                <Input aria-label="Context length" value={String(modelConfig.contextLength)} inputMode="numeric" onChange={(e) => updateModelField("contextLength", e.target.value)} />
              </label>
            </div>

            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1 text-ui-xs font-medium text-foreground-subtle">
                Steps
                <Input aria-label="Training steps" value={steps} onChange={(e) => setSteps(e.target.value)} className="w-24" inputMode="numeric" />
              </label>
              <label className="flex flex-col gap-1 text-ui-xs font-medium text-foreground-subtle">
                Batch size
                <Input aria-label="Batch size" value={batchSize} onChange={(e) => setBatchSize(e.target.value)} className="w-20" inputMode="numeric" />
              </label>
              <label className="flex flex-col gap-1 text-ui-xs font-medium text-foreground-subtle">
                Vocab size
                <Input aria-label="Vocabulary size" value={vocabSize} onChange={(e) => setVocabSize(e.target.value)} className="w-24" inputMode="numeric" />
              </label>
              <label className="flex flex-col gap-1 text-ui-xs font-medium text-foreground-subtle">
                Seed
                <Input aria-label="Seed" value={seed} onChange={(e) => setSeed(e.target.value)} className="w-24" inputMode="numeric" />
              </label>
              <label className="flex flex-col gap-1 text-ui-xs font-medium text-foreground-subtle">
                Device
                <Select value={device} onValueChange={(value) => setDevice(value as "gpu" | "cpu")}>
                  <SelectTrigger className="w-32" aria-label="Device"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="gpu">GPU</SelectItem>
                    <SelectItem value="cpu">CPU (reproducible)</SelectItem>
                  </SelectContent>
                </Select>
              </label>
              <label className="flex items-center gap-1.5 pb-2 text-ui-xs text-foreground-subtle">
                <input type="checkbox" checked={abc} onChange={(e) => setAbc(e.target.checked)} />
                Check generated ABC notation
              </label>
              <Button type="button" size="sm" disabled={!canStart} data-testid="pretraining-start" onClick={() => void start()}>
                {busy ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden /> : null}
                Start experiment
              </Button>
            </div>

            {providers.length > 0 ? (
              <div className="space-y-2 rounded-lg border border-border bg-surface px-3 py-2.5" data-testid="pretraining-route-picker">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-ui-xs font-medium text-foreground-subtle">Where to run</span>
                  {[
                    { id: "local", label: "This Mac (default)" },
                    ...providers.map((provider) => ({
                      id: provider.id,
                      label: provider.id.startsWith("runner:") ? provider.label : `External: ${provider.label}`,
                    })),
                  ].map((choice) => (
                    <label key={choice.id} className="flex items-center gap-1.5 text-ui-xs text-foreground">
                      <input
                        type="radio"
                        name="pretraining-route"
                        value={choice.id}
                        checked={providerId === choice.id}
                        data-testid={`pretraining-route-${choice.id}`}
                        onChange={() => {
                          setProviderId(choice.id);
                          if (choice.id.startsWith("runner:")) setDevice("cpu");
                          resetApproval();
                        }}
                      />
                      {choice.label}
                    </label>
                  ))}
                  {external ? (
                    <Button type="button" size="sm" variant="outline" disabled={busy || running || !corpus} data-testid="pretraining-review-upload" onClick={() => void reviewUpload()}>
                      {runnerRoute ? "Review upload" : "Review upload and cost"}
                    </Button>
                  ) : null}
                </div>
                {runnerRoute && plan ? (
                  <RunnerUploadPlan
                    plan={plan}
                    maxMinutes={maxMinutes}
                    onMaxMinutes={setMaxMinutes}
                    deleteAfterImport={deleteAfterImport}
                    onDeleteAfterImport={setDeleteAfterImport}
                    acknowledged={acknowledged}
                    onAcknowledged={setAcknowledged}
                  />
                ) : external && plan ? (
                  <div className="space-y-2" data-testid="pretraining-upload-plan">
                    <p className="text-ui-xs text-foreground-subtle">
                      {plan.providerLabel} would receive exactly {plan.files.length} file{plan.files.length === 1 ? "" : "s"} and quoted {plan.quoteCents} cents:
                    </p>
                    <ul className="font-mono text-ui-xs text-foreground-subtle">
                      {plan.files.map((file) => (
                        <li key={`${file.role}-${file.sha256}`}>
                          {file.role}: {file.name} · {file.bytes.toLocaleString()} bytes · {file.sha256.slice(0, 12)}…
                        </li>
                      ))}
                    </ul>
                    <div className="flex flex-wrap items-center gap-2">
                      <Input aria-label="Budget ceiling in cents" value={maxCents} onChange={(e) => setMaxCents(e.target.value)} className="w-24" inputMode="numeric" data-testid="pretraining-budget" />
                      <span className="text-ui-xs text-foreground-subtle">cents at most</span>
                      <label className="flex items-center gap-1.5 text-ui-xs text-foreground-subtle">
                        <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} data-testid="pretraining-acknowledge" />
                        I approve uploading these files to {plan.providerLabel} and paying up to this ceiling
                      </label>
                    </div>
                    {plan.quoteCents > ceiling ? <p className="text-ui-xs text-destructive">The ceiling is below the quote, so the run cannot start.</p> : null}
                  </div>
                ) : external ? (
                  <p className="text-ui-xs text-foreground-subtle">Nothing is uploaded until you review the file list, set a ceiling and approve it.</p>
                ) : null}
              </div>
            ) : null}

            {error ? <p role="alert" className="text-ui-sm text-destructive" data-testid="pretraining-error">{error}</p> : null}
          </div>
        </SettingsGroupCard>
      ) : null}
      {experiments.length > 0 ? (
        <SettingsGroupCard>
          {experiments.map((view) => (
            <TrainPretrainingExperimentRow key={view.id} view={view} call={call} busy={running} />
          ))}
        </SettingsGroupCard>
      ) : null}
    </div>
  );
}
