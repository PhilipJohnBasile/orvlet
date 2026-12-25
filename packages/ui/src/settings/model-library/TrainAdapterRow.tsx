/**
 * One adapter row inside Settings → Model library → Train → Adapters and export
 * (specs/train-and-export.md, "Adapter library" and "Export").
 */
import { useMemo, useState } from "react";
import { FolderOpenIcon, Loader2Icon } from "lucide-react";
import {
  adapterFormatSummary,
  GGUF_QUANTIZATIONS,
  isNativeFoldablePeftAdapter,
  orvletEnginePresetProblems,
  type GgufQuantization,
  type OrvletEngineModel,
  type OrvletEnginePreset,
  type TrainingAdapterView,
  type TrainingStateView,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { TrainingEvaluationReports } from "./TrainingEvaluationReports.js";
import { formatBytes } from "./modelLibraryShared.js";
import { adapterTypeLabel, mlxQuantizableModels, useAction } from "./trainShared.js";
import { TrainAdapterBundle } from "./TrainAdapterBundleRow2639.js";
import { TrainAdapterSources } from "./TrainAdapterSourcesRow2737.js";
import type { TrainCall } from "./trainCall.js";
import { LinkedPapersLine } from "./researchPaperLinks.js";

export function TrainAdapterRow({
  view,
  models,
  state,
  call,
  onReveal,
}: {
  view: TrainingAdapterView;
  models: readonly OrvletEngineModel[];
  state: TrainingStateView;
  call: TrainCall;
  onReveal: (path: string) => void;
}) {
  const { providerSettingsService } = useServices();
  const { settings, update } = useSettings();
  const confirm = useConfirmDialog();
  const { busy, error, note, run } = useAction();
  const [name, setName] = useState(`${view.record.name}-fused`);
  const [quantization, setQuantization] = useState<GgufQuantization>("Q4_K_M");
  const record = view.record;
  const isImported =
    record.sourceKind === "imported" ||
    record.sourceKind === "super-adapter" ||
    record.adapterFormat === "peft" ||
    record.adapterFormat === "gguf";
  const isNativePeft = isNativeFoldablePeftAdapter(record);
  const isGguf = record.adapterFormat === "gguf";
  const mlxTargets = useMemo(() => mlxQuantizableModels(models), [models]);
  const [targetBaseModel, setTargetBaseModel] = useState(() =>
    mlxTargets.some((model) => model.id === record.baseModel) ? record.baseModel : (mlxTargets[0]?.id ?? record.baseModel),
  );
  const gguf = state.addon.assessment?.ggufConversion;
  const loss = (value: number | null) => (value === null ? "–" : value.toFixed(3));
  const hotLoadDisabledReason =
    record.hyperparameters.fineTuneType === "full"
      ? "The engine applies LoRA and DoRA adapters. Fuse this full fine-tune into a model to use it."
      : !isGguf && isNativePeft
        ? "Fold this PEFT adapter natively into a quantized MLX build to chat with it."
        : undefined;

  const tryInEngine = () =>
    run("try", async () => {
      await providerSettingsService.loadOrvletEngineModel(record.baseModel, undefined, { adapter: record.id });
      return `Loaded ${record.baseModel} with this adapter. Chat with it through the Orvlet Engine provider.`;
    });
  const loadBaseModel = () =>
    run("base", async () => {
      await providerSettingsService.loadOrvletEngineModel(record.baseModel);
      return `Loaded ${record.baseModel} without an adapter.`;
    });
  const saveAsPreset = () =>
    run("preset", async () => {
      const presets: OrvletEnginePreset[] = [...(settings?.orvletEnginePresets ?? [])];
      if (presets.some((preset) => preset.alias === record.id)) return `The preset "${record.id}" already exists.`;
      const next = [...presets, { model: record.baseModel, alias: record.id, adapter: record.id }];
      const problem = orvletEnginePresetProblems(next)[0];
      if (problem) throw new Error(problem);
      await update({ orvletEnginePresets: next });
      return `Saved the preset "${record.id}": a request for that model name loads ${record.baseModel} with this adapter.`;
    });
  const remove = async () => {
    const accepted = await confirm({
      title: `Delete the adapter ${record.name}?`,
      description: `This permanently deletes ${view.path} (${formatBytes(view.sizeBytes)}). Models already fused from it stay.`,
      confirmLabel: "Delete adapter",
      cancelLabel: "Cancel",
      confirmVariant: "destructive",
    });
    if (accepted) await run("delete", async () => void (await call({ op: "deleteAdapter", adapterId: record.id })));
  };

  return (
    <div className="space-y-2 border-t border-border px-4 py-3 first:border-t-0" data-testid="train-adapter" data-adapter-id={record.id}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-ui-sm font-medium text-foreground">{record.name}</span>
            <Badge variant="outline" data-testid="train-adapter-type">
              {isImported ? adapterFormatSummary(record) : adapterTypeLabel(record.hyperparameters)}
            </Badge>
            {record.sourceKind === "imported" ? <Badge variant="outline">Imported</Badge> : null}
            {record.sourceKind === "super-adapter" ? <Badge variant="outline">Super-adapter</Badge> : null}
            <Badge variant="outline">{formatBytes(view.sizeBytes)}</Badge>
          </div>
          <div className="truncate font-mono text-ui-xs text-foreground-subtle">{record.baseModel}</div>
          <LinkedPapersLine links={state.researchLinks} targetKind="adapter" targetId={record.id} />
          <div className="text-ui-xs text-foreground-subtle">
            {isImported ? (
              <>
                {record.datasetName} · SHA-256 {record.adapterSHA256.slice(0, 12)}…
                {record.weightFile ? ` · ${record.weightFile}` : ""}
                {record.targetModules?.length ? ` · ${record.targetModules.length} target modules` : ""}
                {isNativePeft ? " · Native MLX fold (no Python)" : ""}
              </>
            ) : (
              <>
                {record.datasetName} (SHA-256 {record.datasetSHA256.slice(0, 12)}…) · {record.trainExamples} examples · {record.iterations} iterations · train loss{" "}
                {loss(record.finalTrainLoss)} · validation loss {loss(record.finalValidLoss)}
                {record.peakMemoryBytes ? ` · peak ${formatBytes(record.peakMemoryBytes)}` : ""}
                {record.trainedSeconds ? ` · ${Math.round(record.trainedSeconds)} s` : ""}
                {record.mlxLm ? ` · mlx-lm ${record.mlxLm}` : ""}
              </>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {busy ? <Loader2Icon className="size-4 animate-spin text-foreground-subtle" aria-hidden="true" /> : null}
          <Button type="button" size="sm" variant="outline" disabled={busy !== null || !state.engineAvailable || Boolean(hotLoadDisabledReason)} title={hotLoadDisabledReason} data-testid="train-adapter-try" onClick={() => void tryInEngine()}>
            Try in engine
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy !== null || !state.engineAvailable} data-testid="train-adapter-base" onClick={() => void loadBaseModel()}>
            Use base model
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy !== null || Boolean(hotLoadDisabledReason)} title={hotLoadDisabledReason} onClick={() => void saveAsPreset()}>
            Save as preset
          </Button>
          <Button type="button" size="sm" variant="ghost" aria-label={`Show ${record.name} in Finder`} onClick={() => onReveal(view.path)}>
            <FolderOpenIcon aria-hidden="true" />
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void remove()}>
            Delete
          </Button>
        </div>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
          New model name
          <Input value={name} aria-label="New model name" className="w-56" onChange={(event) => setName(event.target.value)} />
        </label>
        {isNativePeft && mlxTargets.length > 0 ? (
          <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
            Target MLX model
            <Select value={targetBaseModel} onValueChange={setTargetBaseModel}>
              <SelectTrigger aria-label="Target MLX model" className="w-60">
                <SelectValue placeholder="Choose a local MLX model" />
              </SelectTrigger>
              <SelectContent>
                {mlxTargets.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy !== null || !name.trim() || (isNativePeft && !state.engineAvailable)}
          title={
            isNativePeft && !state.engineAvailable
              ? "This build does not include the Orvlet Engine required for native MLX folding."
              : undefined
          }
          data-testid="train-adapter-fuse"
          onClick={() =>
            void run("fuse", async () => {
              await call({
                op: "fuse",
                adapterId: record.id,
                name: name.trim(),
                ...(isNativePeft ? { fuseMode: "native" as const, ...(targetBaseModel && targetBaseModel !== record.baseModel ? { baseModel: targetBaseModel } : {}) } : {}),
              });
            })
          }
        >
          {isNativePeft ? "Fold into MLX (native)" : "Fuse into MLX model"}
        </Button>
        <Select value={quantization} onValueChange={(value) => setQuantization(value as GgufQuantization)}>
          <SelectTrigger aria-label="GGUF type" className="w-28">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {GGUF_QUANTIZATIONS.map((value) => (
              <SelectItem key={value} value={value}>
                {value}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy !== null || !name.trim() || !gguf?.ok || !state.converterAvailable || isGguf || isNativePeft}
          title={
            isGguf || isNativePeft
              ? "Direct GGUF export applies to MLX-trained adapters (adapters.safetensors)."
              : !gguf?.ok
                ? gguf?.reason
                : !state.converterAvailable
                  ? "This build does not include llama.cpp's GGUF converter."
                  : undefined
          }
          data-testid="train-adapter-gguf"
          onClick={() => void run("gguf", async () => void (await call({ op: "exportGguf", adapterId: record.id, name: name.trim(), quantization })))}
        >
          Export GGUF
        </Button>
      </div>
      <TrainAdapterSources view={view} call={call} disabled={busy !== null} />
      <TrainAdapterBundle view={view} call={call} disabled={busy !== null || !state.addon.assessment} />
      <TrainingEvaluationReports view={view} />
      {note ? <p className="text-ui-sm text-foreground-subtle">{note}</p> : null}
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
