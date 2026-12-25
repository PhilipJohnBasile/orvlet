/**
 * Train → New fine-tune (specs/train-and-export.md, "Datasets" and "Fine-tuning"): base model,
 * dataset with validation and preview, preset and hyperparameters, and the memory estimate.
 */
import { TrainStudioPlan } from "./TrainStudioPlanRow2808.js";
import { TrainingMemoryTable } from "./TrainingMemoryTable.js";
import { TrainStudioJobTools } from "./TrainStudioJobTools.js";
import { TrainPreferenceCuration } from "./TrainPreferenceCuration.js";
import { TrainDecisionProvenanceRow1431 } from "./TrainDecisionProvenanceRow1431.js";
import { TrainMtpAdapterStart } from "./TrainMtpAdapterRow523.js";
import { TrainTokenPreviewRow2800 } from "./TrainTokenPreviewRow2800.js";
import { TrainDatasetValidationView } from "./TrainDatasetValidationView.js";
import { TrainQatRow2802 } from "./TrainQatRow2802.js";
import { TrainGrpoVariantRow2795 } from "./TrainGrpoVariantRow2795.js";
import { RAW_TEXT_ENTER, RAW_TEXT_LEAVE, TrainRawTextRow2801 } from "./TrainRawTextRow2801.js";
import { TrainDatasetPreparation } from "./TrainDatasetPreparation.js";
import { TrainBandedDatasetPicker } from "./TrainBandedDatasetPicker.js";
import { TrainDatasetCatalogV153Row1418 } from "./TrainDatasetCatalogV153Row1418.js";
import { LocalRetrainPlanField, matchingLocalRetrainPlans } from "./LocalRetrainPlanField.js";
import type { PreparedDatasetView, SyntheticTrainingRecipeExport } from "@orvlet/shared/train-and-export";
import { useEffect, useMemo, useState } from "react";
import { Loader2Icon } from "lucide-react";
import {
  decisionLabelProvenanceSchema,
  FINE_TUNE_TYPE_LABELS,
  isTrainingJobActive,
  OPTIMIZER_LABELS,
  TRAINING_FINE_TUNE_TYPES,
  TRAINING_OPTIMIZERS,
  TRAINING_PRESETS,
  type OrvletEngineModel,
  type TrainingPresetId,
  type TrainingResult,
  type TrainingStateView,
} from "@orvlet/shared";
import { TrainPreferenceObjectiveSelect } from "@/settings/model-library/TrainPreferenceObjectiveSelect.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { formatBytes } from "./modelLibraryShared.js";
import { HYPERPARAMETER_FIELDS, parseHyperparameters, presetForm, trainableModels, type HyperparameterForm } from "./trainShared.js";
import { TrainSyntheticRecipesV153Row1421 } from "./TrainSyntheticRecipesV153Row1421.js";
import type { TrainCall } from "./trainCall.js";

const FIT_LABELS = { fits: "Fits", tight: "Tight", "too-large": "Too large", unknown: "Unknown" } as const;

export function TrainNewJobCard({ models, state, call }: { models: readonly OrvletEngineModel[]; state: TrainingStateView; call: TrainCall }) {
  const platform = usePlatform();
  const candidates = useMemo(() => trainableModels(models), [models]);
  const [model, setModel] = useState("");
  const [dataMode, setDataMode] = useState<"files" | "pairs" | "raw">("files");
  const [curationBusy, setCurationBusy] = useState(false);
  const [prepared, setPrepared] = useState<PreparedDatasetView>();
  const [catalogHandoffPath, setCatalogHandoffPath] = useState<string>();
  const [syntheticExport, setSyntheticExport] = useState<SyntheticTrainingRecipeExport>();
  const [dataset, setDataset] = useState<string | null>(null);
  const [validation, setValidation] = useState<TrainingResult["validation"]>(undefined);
  const [presetId, setPresetId] = useState<TrainingPresetId>("quick");
  const [form, setForm] = useState<HyperparameterForm>(() => presetForm("quick"));
  const [name, setName] = useState("");
  const [retrainPlanId, setRetrainPlanId] = useState("");
  // Row 1431: the label rights declaration a decision run records with its adapter.
  const [provenance, setProvenance] = useState({ rightsBasis: "owned", spdxLicense: "", labelSource: "", labelOwner: "", labelMethod: "", rightsConfirmed: false, noJevOutputs: false });
  const parsedProvenance = decisionLabelProvenanceSchema.safeParse({
    rightsBasis: provenance.rightsBasis,
    ...(provenance.spdxLicense.trim() ? { spdxLicense: provenance.spdxLicense.trim() } : {}),
    labelSource: provenance.labelSource.trim(),
    labelOwner: provenance.labelOwner.trim(),
    labelMethod: provenance.labelMethod.trim(),
    rightsConfirmed: provenance.rightsConfirmed || undefined,
    noJevOutputs: provenance.noJevOutputs || undefined,
  });
  const [estimate, setEstimate] = useState<TrainingResult["estimate"]>(undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const parsed = parseHyperparameters(form);
  const running = state.jobs.some(isTrainingJobActive);
  const datasetSHA256 = prepared?.manifestSHA256 ?? (validation?.ok ? validation.sha256 : undefined);
  const matchingPlans = matchingLocalRetrainPlans(state, model, dataMode === "raw" || form.method !== "sft" ? undefined : datasetSHA256);
  const selectedPlan = matchingPlans.find((plan) => plan.id === retrainPlanId);

  const formKey = JSON.stringify(form);
  const meanExampleTokens = validation && validation.examples > 0 && validation.estimatedTokens > 0 ? Math.max(1, Math.round(validation.estimatedTokens / validation.examples)) : undefined;
  useEffect(() => {
    const settings = parseHyperparameters(JSON.parse(formKey) as HyperparameterForm);
    if (!model || !("value" in settings)) {
      setEstimate(undefined);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void call({ op: "estimate", model, hyperparameters: settings.value, ...(meanExampleTokens !== undefined ? { meanExampleTokens } : {}) })
        .then((result) => {
          if (!cancelled) setEstimate(result.estimate);
        })
        .catch(() => {
          if (!cancelled) setEstimate(undefined);
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [model, formKey, call, meanExampleTokens]);

  const run = async (label: string, work: () => Promise<unknown>) => {
    setBusy(label);
    setError(null);
    try {
      await work();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : String(actionError));
    } finally {
      setBusy(null);
    }
  };
  const loadDatasetPath = async (path: string | null | undefined) => {
    if (!path) return;
    setPrepared(undefined);
    setSyntheticExport(undefined);
    setDataset(path);
    setValidation(undefined);
    const result = await call({ op: "validateDataset", path });
    setValidation(result.validation);
    if (!name) setName((path.split("/").at(-1) ?? "adapter").replace(/\.jsonl?$/u, ""));
  };
  const chooseDataset = () => run("dataset", async () => loadDatasetPath(await platform.selectFile()));
  const acceptSyntheticExport = (value: SyntheticTrainingRecipeExport) =>
    run("synthetic-export", async () => {
      setDataMode("files");
      setPrepared(undefined);
      setSyntheticExport(value);
      setDataset(value.jsonlPath);
      setValidation(undefined);
      const result = await call({ op: "validateDataset", path: value.jsonlPath });
      if (!result.validation) throw new Error("Main returned no accepted-dataset validation.");
      setValidation(result.validation);
      if (!name) setName("synthetic-adapter");
    });
  const start = () =>
    run("start", async () => {
      if (!("value" in parsed) || (!dataset && !prepared) || !model || (retrainPlanId && !selectedPlan)) return;
      await call({
        op: "startTraining",
        model,
        ...(prepared ? { preparedDatasetId: prepared.id } : { datasetPath: dataset! }),
        ...(syntheticExport ? { syntheticExportId: syntheticExport.id, syntheticExportManifestSHA256: syntheticExport.manifestSHA256 } : {}),
        name: name.trim() || "adapter",
        ...(selectedPlan ? { retrainPlanId: selectedPlan.id } : {}),
        hyperparameters: parsed.value,
        ...(meanExampleTokens !== undefined ? { meanExampleTokens } : {}),
        ...(parsed.value.method === "decision" && parsedProvenance.success ? { decisionProvenance: parsedProvenance.data } : {}),
      });
      if (selectedPlan) setRetrainPlanId("");
    });
  const selectedFormat = prepared?.format ?? validation?.format;
  const methodMatchesDataset = form.method === "dpo"
    ? selectedFormat === "preference"
    : form.method === "grpo"
      ? selectedFormat === "completions"
      : form.method === "decision"
        ? Boolean(prepared) && selectedFormat === "completions"
        : selectedFormat !== "preference";
  const modeRefused = estimate?.admission.ok === false ? estimate.admission.message : undefined;
  const canStart = Boolean(model && (prepared || (dataset && (dataMode === "raw" || validation?.ok))) && methodMatchesDataset && "value" in parsed && (form.method !== "decision" || parsedProvenance.success) && name.trim() && !running && busy === null && !curationBusy && !modeRefused && (!retrainPlanId || selectedPlan));

  return (
    <SettingsGroupCard>
      <div className="space-y-4 px-4 py-3" data-testid="train-new">
        <div className="text-ui-sm font-medium text-foreground">New fine-tune</div>
        {candidates.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle">No MLX chat model is on this Mac. Download one in Browse (for example an mlx-community 4-bit model).</p>
        ) : (
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Base model
            <Select value={model} onValueChange={setModel}>
              <SelectTrigger aria-label="Base model" className="w-full max-w-lg" data-testid="train-base-model">
                <SelectValue placeholder="Choose an MLX model" />
              </SelectTrigger>
              <SelectContent>
                {candidates.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.id}
                    {item.quantization ? ` (${item.quantization}, QLoRA)` : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        )}
        <div className="flex gap-2">{(["files", "pairs", "raw"] as const).map((mode) => <Button key={mode} size="sm" variant={dataMode === mode ? "secondary" : "outline"} disabled={busy !== null || curationBusy || running} aria-pressed={dataMode === mode} data-testid={`train-data-mode-${mode}`} onClick={() => { setDataMode(mode); setPrepared(undefined); setSyntheticExport(undefined); setDataset(null); setValidation(undefined); setForm((current) => ({ ...current, ...(mode === "raw" ? RAW_TEXT_ENTER : RAW_TEXT_LEAVE) })); }}>{mode === "files" ? "From source files" : mode === "pairs" ? "Author preference pairs" : "Raw text"}</Button>)}</div>
        {dataMode === "raw" ? <TrainRawTextRow2801 form={form} source={dataset} disabled={running || busy !== null} onSource={(path) => { setDataset(path); if (!name) setName("pretrain-adapter"); }} onChange={(patch) => setForm((current) => ({ ...current, ...patch }))} /> : dataMode === "pairs" ? <TrainPreferenceCuration onBusyChange={setCurationBusy} call={call} disabled={running || busy !== null} onInvalidate={() => { setPrepared(undefined); setSyntheticExport(undefined); setDataset(null); setValidation(undefined); }} onPrepared={(value) => { setPrepared(value); setSyntheticExport(undefined); setDataset(null); setValidation(undefined); if (!name) setName("preference-adapter"); }} /> :
          <>
            <TrainSyntheticRecipesV153Row1421 models={models} call={call} disabled={running || busy !== null || curationBusy} onAccepted={(value) => void acceptSyntheticExport(value)} />
            <TrainDatasetCatalogV153Row1418 call={call} disabled={running || busy !== null || curationBusy} onUseLocalPath={(path) => { setPrepared(undefined); setSyntheticExport(undefined); setDataset(null); setValidation(undefined); setCatalogHandoffPath(path); }} />
            <TrainDatasetPreparation call={call} disabled={running || busy !== null} initialSourcePath={catalogHandoffPath} onSourceConsumed={(path) => setCatalogHandoffPath((current) => current === path ? undefined : current)} onInvalidate={() => { setPrepared(undefined); setSyntheticExport(undefined); setDataset(null); setValidation(undefined); }} onPrepared={(value) => { setPrepared(value); setSyntheticExport(undefined); setDataset(null); setValidation(undefined); if (!name) setName("prepared-adapter"); }} />
          </>}
        {prepared ? <p className="text-ui-xs" data-testid="train-prepared-dataset">Prepared {prepared.format}: {prepared.counts.train} training · {prepared.counts.valid} validation · {prepared.counts.test} independent test. Manifest {prepared.manifestSHA256}</p> : null}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={busy !== null || curationBusy || dataMode !== "files"} hidden={dataMode === "raw"} data-testid="train-choose-dataset" onClick={() => void chooseDataset()}>
              Choose dataset (JSONL)…
            </Button>
            <TrainBandedDatasetPicker call={call} disabled={busy !== null || curationBusy || dataMode !== "files"} onPick={(path) => void run("dataset", () => loadDatasetPath(path))} />
            {dataset ? <span className="break-all font-mono text-ui-xs text-foreground-subtle">{dataset}</span> : null}
          </div>
          {validation ? <TrainDatasetValidationView validation={validation} /> : null}
        </div>
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          Method
          <Select value={String(form.method)} onValueChange={(method) => setForm({ ...form, method })}>
            <SelectTrigger aria-label="Training method" className="w-48"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="sft">Fine-tune (SFT)</SelectItem>
              <SelectItem value="dpo">Preference (DPO)</SelectItem>
              <SelectItem value="grpo">Reward (GRPO)</SelectItem>
              <SelectItem value="decision">Decision (candidate scoring)</SelectItem>
              <SelectItem value="mtp">MTP head adapter</SelectItem>
            </SelectContent>
          </Select>
        </label>
        {form.method === "grpo" ? (
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle" data-testid="train-grpo-explanation">
            GRPO samples answers for each prompt. The completion is used only as the exact-answer reward target; generated answers are never teacher-forced.
          </p>
        ) : null}
        {form.method === "decision" ? <TrainDecisionProvenanceRow1431 provenance={provenance} onChange={setProvenance} /> : null}
        {form.method === "mtp" ? (
          <TrainMtpAdapterStart model={model} prepared={prepared} name={name || "mtp-adapter"} disabled={running || busy !== null || curationBusy} call={call} />
        ) : null}
        {form.method !== "mtp" && (prepared || validation?.ok) && !methodMatchesDataset ? (
          <p className="text-ui-sm text-destructive">
            {form.method === "decision" ? "Decision training requires a prepared completions dataset with train, validation and test splits." : form.method === "grpo" ? "GRPO requires a completions dataset." : form.method === "dpo" ? "DPO requires preference data." : "SFT does not accept preference data."}
          </p>
        ) : null}
        {form.method !== "mtp" ? (
          <>
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Preset
            <Select
              value={presetId}
              onValueChange={(value) => {
                setPresetId(value as TrainingPresetId);
                setForm({ ...presetForm(value as TrainingPresetId), ...(dataMode === "raw" ? RAW_TEXT_ENTER : {}) });
              }}
            >
              <SelectTrigger aria-label="Preset" className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(TRAINING_PRESETS) as TrainingPresetId[]).map((id) => (
                  <SelectItem key={id} value={id}>
                    {TRAINING_PRESETS[id].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <span className="pb-2 text-ui-sm text-foreground-subtle">{TRAINING_PRESETS[presetId].description}</span>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Adapter type
            <Select value={String(form.fineTuneType)} onValueChange={(fineTuneType) => setForm((current) => ({ ...current, fineTuneType }))}>
              <SelectTrigger aria-label="Adapter type" className="w-48" data-testid="train-fine-tune-type"><SelectValue /></SelectTrigger>
              <SelectContent>
                {TRAINING_FINE_TUNE_TYPES.map((type) => <SelectItem key={type} value={type}>{FINE_TUNE_TYPE_LABELS[type]}</SelectItem>)}
              </SelectContent>
            </Select>
          </label>
          {form.method === "dpo" ? <TrainPreferenceObjectiveSelect value={String(form.preferenceObjective)} onChange={(preferenceObjective) => setForm((current) => ({ ...current, preferenceObjective }))} /> : null}
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Optimizer
            <Select value={String(form.optimizer)} onValueChange={(optimizer) => setForm((current) => ({ ...current, optimizer }))}>
              <SelectTrigger aria-label="Optimizer" className="w-40" data-testid="train-optimizer"><SelectValue /></SelectTrigger>
              <SelectContent>
                {TRAINING_OPTIMIZERS.map((optimizer) => <SelectItem key={optimizer} value={optimizer}>{OPTIMIZER_LABELS[optimizer]}</SelectItem>)}
              </SelectContent>
            </Select>
          </label>
        </div>
        {form.method === "sft" ? <TrainQatRow2802 form={form} disabled={running} onChange={(patch) => setForm((current) => ({ ...current, ...patch }))} /> : null}
        {form.method === "grpo" ? <TrainGrpoVariantRow2795 form={form} disabled={running} onChange={(patch) => setForm((current) => ({ ...current, ...patch }))} /> : null}
        {form.fineTuneType === "full" ? (
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle" data-testid="train-full-explanation">
            Full fine-tuning updates the weights of the last N layers in place (not an adapter) and needs an unquantized model.
            Its output is fused into a new model before the engine can use it; sequence packing, DPO preference and GRPO cannot use it.
          </p>
        ) : null}
        <LocalRetrainPlanField matching={matchingPlans} value={retrainPlanId} disabled={busy !== null || running} onChange={setRetrainPlanId} />
        {modeRefused ? <p role="alert" className="text-ui-sm text-destructive" data-testid="train-mode-refusal">{modeRefused}</p> : null}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {HYPERPARAMETER_FIELDS.filter((field) => (!field.method || field.method === form.method) && !(form.method === "grpo" && field.key.startsWith("earlyStop")) && !(form.fineTuneType === "full" && (field.key === "rank" || field.key === "scale" || field.key === "dropout"))).map((field) => (
            <label key={field.key} className="flex flex-col gap-1 text-ui-xs text-foreground-subtle" title={field.hint}>
              {field.label}
              <Input
                value={String(form[field.key])}
                aria-label={field.label}
                onChange={(event) => setForm((current) => ({ ...current, [field.key]: event.target.value }))}
              />
            </label>
          ))}
        </div>
        <div className="flex flex-wrap gap-4">
          <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
            <Switch checked={form.gradientCheckpointing === true} aria-label="Gradient checkpointing" onCheckedChange={(checked) => setForm((current) => ({ ...current, gradientCheckpointing: checked }))} />
            Gradient checkpointing (less memory, slower)
          </label>
          <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
            <Switch checked={form.maskPrompt === true} aria-label="Learn only the answers" onCheckedChange={(checked) => setForm((current) => ({ ...current, maskPrompt: checked }))} />
            Learn only the answers (mask prompts)
          </label>
          {form.method === "sft" ? (
            <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
              <Switch checked={form.sequencePacking === true} aria-label="Pack sequences" onCheckedChange={(checked) => setForm((current) => ({ ...current, sequencePacking: checked }))} />
              Pack independent examples into sequences
            </label>
          ) : null}
        </div>
        {form.method === "sft" && form.fineTuneType === "lora" && form.sequencePacking !== true ? (
          <div className="flex flex-wrap items-end gap-3" data-testid="train-dt-lora">
            <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle" title="Split the LoRA rank into a stable block trained first and a dynamic block that fits the residual. Leave blank for plain LoRA.">
              DT-LoRA stable rank
              <Input
                className="w-32"
                value={form.dtLoraStableRank ?? ""}
                placeholder="off"
                aria-label="DT-LoRA stable rank"
                data-testid="train-dt-lora-stable-rank"
                onChange={(event) => setForm((current) => ({ ...current, dtLoraStableRank: event.target.value }))}
              />
            </label>
            {(form.dtLoraStableRank ?? "").trim() ? (
              <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle" title="Share of the iterations spent on the stable block, 0.1–0.9">
                Stable fraction
                <Input
                  className="w-32"
                  value={form.dtLoraStableFraction ?? "0.5"}
                  aria-label="DT-LoRA stable fraction"
                  data-testid="train-dt-lora-stable-fraction"
                  onChange={(event) => setForm((current) => ({ ...current, dtLoraStableFraction: event.target.value }))}
                />
              </label>
            ) : null}
          </div>
        ) : null}
        {form.method === "sft" && form.sequencePacking === true ? (
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle" data-testid="train-sequence-packing-explanation">
            Batch size counts packed rows; each row may contain multiple examples. Attention stays within each example.
          </p>
        ) : null}
        {"error" in parsed ? <p className="text-ui-sm text-destructive">{parsed.error}</p> : null}
        {form.method === "sft" && dataMode !== "raw" ? <TrainTokenPreviewRow2800 call={call} model={model} preparedDatasetId={prepared?.id} datasetPath={dataset && validation?.ok ? dataset : null} parsed={parsed} disabled={running || busy !== null || selectedFormat === "preference"} /> : null}
        {estimate ? (
          <div className="flex flex-wrap items-center gap-2 text-ui-sm" data-testid="train-estimate" data-fit={estimate.level}>
            <Badge variant={estimate.level === "too-large" ? "destructive" : "outline"}>{FIT_LABELS[estimate.level]}</Badge>
            <span className="text-foreground-subtle" title={estimate.explanation}>
              {estimate.fineTuneType === "full" ? "Full fine-tuning" : `${estimate.qlora ? "Q" : ""}${FINE_TUNE_TYPE_LABELS[estimate.fineTuneType]}`} · {OPTIMIZER_LABELS[estimate.optimizer]} · about {(estimate.trainableParameters / 1e6).toFixed(1)}M trainable parameters ·
              estimated {estimate.requiredBytes ? formatBytes(estimate.requiredBytes) : "unknown"} while training
            </span>
          </div>
        ) : null}
        <TrainStudioPlan model={model} hyperparameters={"value" in parsed ? parsed.value : undefined} call={call} finished={state.jobs.filter((job) => job.state === "completed").length} />
        {estimate?.table?.length ? <TrainingMemoryTable cells={estimate.table} /> : null}
          </>
        ) : null}
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Adapter name
            <Input value={name} aria-label="Adapter name" className="w-64" onChange={(event) => setName(event.target.value)} />
          </label>
          <Button type="button" size="sm" disabled={!canStart || form.method === "mtp"} hidden={form.method === "mtp"} data-testid="train-start" onClick={() => void start()}>
            {busy === "start" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
            {form.method === "grpo" ? "Start GRPO" : form.method === "dpo" ? "Start DPO" : form.method === "decision" ? "Start decision training" : "Start fine-tune"}
          </Button>
          {running ? <span className="pb-1 text-ui-sm text-foreground-subtle">A job is running; one runs at a time.</span> : null}
        </div>
        <TrainStudioJobTools
          call={call}
          model={model}
          name={name}
          hyperparameters={"value" in parsed ? parsed.value : undefined}
          source={prepared ? { preparedDatasetId: prepared.id } : dataset && validation?.ok ? { datasetPath: dataset } : undefined}
          disabled={running || !methodMatchesDataset || !name.trim()}
          sft={form.method === "sft"}
        />
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </SettingsGroupCard>
  );
}
