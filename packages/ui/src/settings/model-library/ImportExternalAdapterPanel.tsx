/**
 * Inline local external LoRA adapter importer (specs/train-and-export.md, "External adapter import";
 * specs/studio.md, "Combine models"). Uses native OS pickers through `IPlatformService` to inspect
 * and import local PEFT LoRA folders (`adapter_config.json` + `adapter_model.safetensors` /
 * `adapters.safetensors`, including rank-96+ super-adapters) or standalone `.gguf` LoRA files.
 * Zero vendor catalogs, zero network calls.
 */
import { useMemo, useState } from "react";
import { AlertTriangleIcon, FileIcon, FolderOpenIcon, Loader2Icon, UploadIcon, XIcon } from "lucide-react";
import {
  adapterFormatSummary,
  formatModelDisplayName,
  type ExternalAdapterInspection,
  type OrvletEngineModel,
  type TrainingAdapterView,
  type TrainingRequest,
  type TrainingResult,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { formatBytes } from "./modelLibraryShared.js";

type Call = (request: TrainingRequest) => Promise<TrainingResult>;

function matchLocalBaseModel(
  suggested: string | undefined,
  candidates: readonly OrvletEngineModel[],
): string {
  if (!suggested) return candidates[0]?.id ?? "";
  const normalized = suggested.trim().toLowerCase();
  const exact = candidates.find((model) => model.id.toLowerCase() === normalized);
  if (exact) return exact.id;
  const leaf = normalized.split("/").at(-1)?.replace(/[-_]?4bit$/u, "") ?? normalized;
  const byLeaf = candidates.find((model) => {
    const candidateLeaf = model.id.toLowerCase().split("/").at(-1) ?? model.id.toLowerCase();
    return candidateLeaf === leaf || candidateLeaf.includes(leaf) || leaf.includes(candidateLeaf.replace(/[-_]?4bit$/u, ""));
  });
  return byLeaf?.id ?? suggested;
}

export function ImportExternalAdapterPanel({
  models,
  call,
  onImported,
  onClose,
}: {
  models: readonly OrvletEngineModel[];
  call: Call;
  onImported?: (adapter: TrainingAdapterView) => void;
  onClose?: () => void;
}) {
  const platform = usePlatform();
  const [inspection, setInspection] = useState<ExternalAdapterInspection | null>(null);
  const [name, setName] = useState("");
  const [baseModel, setBaseModel] = useState("");
  const [busy, setBusy] = useState<"inspect" | "import" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const compatibleModels = useMemo(() => {
    const chatModels = models.filter((item) => item.kind === "chat");
    if (inspection?.adapterFormat === "gguf") {
      const ggufs = chatModels.filter((item) => item.format === "gguf");
      return (ggufs.length > 0 ? ggufs : chatModels).sort((a, b) => a.id.localeCompare(b.id));
    }
    const mlxOrSafetensors = chatModels.filter((item) => item.format === "mlx" || item.format === "safetensors");
    return (mlxOrSafetensors.length > 0 ? mlxOrSafetensors : chatModels).sort((a, b) => a.id.localeCompare(b.id));
  }, [inspection?.adapterFormat, models]);

  const baseChoices = useMemo(() => {
    const list = compatibleModels.map((item) => ({
      id: item.id,
      label: `${formatModelDisplayName(item.name || item.id)} · ${item.format.toUpperCase()} · ${formatBytes(item.sizeBytes)}`,
    }));
    const suggested = inspection?.suggestedBaseModel?.trim();
    if (suggested && !list.some((item) => item.id === suggested)) {
      list.unshift({ id: suggested, label: `${suggested} (from adapter config)` });
    }
    return list;
  }, [compatibleModels, inspection?.suggestedBaseModel]);

  const inspectPath = async (chosenPath: string | null) => {
    if (!chosenPath) return;
    setBusy("inspect");
    setError(null);
    setInspection(null);
    try {
      const result = await call({ op: "inspectExternalAdapter", path: chosenPath });
      const info = result.adapterInspection;
      if (!info) throw new Error("Could not inspect the selected path.");
      setInspection(info);
      if (!info.ok) {
        setError(info.error ?? "The selected path is not a supported LoRA adapter.");
        return;
      }
      setName(info.suggestedName ?? "");
      const chatCandidates = models.filter((item) =>
        item.kind === "chat" && (info.adapterFormat === "gguf" ? item.format === "gguf" : item.format === "mlx" || item.format === "safetensors"),
      );
      setBaseModel(matchLocalBaseModel(info.suggestedBaseModel, chatCandidates.length > 0 ? chatCandidates : models.filter((m) => m.kind === "chat")));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(null);
    }
  };

  const handleImport = async () => {
    if (!inspection?.ok) return;
    setBusy("import");
    setError(null);
    try {
      const result = await call({
        op: "importExternalAdapter",
        path: inspection.sourcePath,
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(baseModel.trim() ? { baseModel: baseModel.trim() } : {}),
      });
      if (result.importedAdapter) onImported?.(result.importedAdapter);
      setInspection(null);
      setName("");
      setBaseModel("");
      onClose?.();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(null);
    }
  };

  const canImport = Boolean(inspection?.ok && name.trim() && baseModel.trim() && busy === null);

  return (
    <div className="space-y-3 rounded-lg border border-border bg-surface p-3.5" data-testid="import-external-adapter-panel">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="text-ui-sm font-medium text-foreground">Import local PEFT or GGUF LoRA adapter</div>
          <p className="text-ui-xs text-foreground-subtle">
            Select a local PEFT LoRA folder (adapter_config.json + adapter_model.safetensors, including rank-96 super-adapters) or a standalone .gguf LoRA file. Validated weights are copied into your Adapter Library with SHA-256 verification.
          </p>
        </div>
        {onClose ? (
          <Button type="button" size="icon-xs" variant="ghost" aria-label="Close adapter importer" onClick={onClose}>
            <XIcon className="size-3.5" aria-hidden="true" />
          </Button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy !== null}
          data-testid="import-adapter-pick-folder"
          onClick={() => void platform.selectDirectory().then(inspectPath)}
        >
          <FolderOpenIcon className="size-3.5" aria-hidden="true" />
          Choose PEFT folder…
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy !== null}
          data-testid="import-adapter-pick-gguf"
          onClick={() => void platform.selectFile().then(inspectPath)}
        >
          <FileIcon className="size-3.5" aria-hidden="true" />
          Choose .gguf LoRA…
        </Button>
        {busy === "inspect" ? (
          <span className="inline-flex items-center gap-1.5 text-ui-xs text-foreground-subtle">
            <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
            Inspecting adapter…
          </span>
        ) : null}
      </div>

      {inspection?.ok ? (
        <div className="space-y-3 border-t border-border pt-3" data-testid="import-adapter-inspection">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" data-testid="import-adapter-summary">
              {adapterFormatSummary({
                adapterFormat: inspection.adapterFormat,
                rank: inspection.rank,
                loraAlpha: inspection.loraAlpha,
                hyperparameters: { fineTuneType: inspection.useDora ? "dora" : "lora" },
              })}
            </Badge>
            {inspection.sizeBytes ? <Badge variant="outline">{formatBytes(inspection.sizeBytes)}</Badge> : null}
            {inspection.useRslora ? <Badge variant="outline">rsLoRA</Badge> : null}
            {inspection.targetModules?.length ? (
              <Badge variant="outline">{inspection.targetModules.length} target modules</Badge>
            ) : null}
            {inspection.ggufArchitecture ? <Badge variant="outline">{inspection.ggufArchitecture}</Badge> : null}
          </div>

          <div className="truncate font-mono text-ui-xs text-foreground-subtle" title={inspection.sourcePath}>
            {inspection.sourcePath}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex min-w-0 flex-col gap-1 text-ui-xs font-medium text-foreground">
              Adapter name
              <Input
                value={name}
                aria-label="Imported adapter name"
                placeholder="e.g. qwen3-8-27b-super-adapter"
                data-testid="import-adapter-name"
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label className="flex min-w-0 flex-col gap-1 text-ui-xs font-medium text-foreground">
              Compatible base model
              {baseChoices.length > 0 ? (
                <Select value={baseModel} onValueChange={setBaseModel}>
                  <SelectTrigger aria-label="Compatible base model" className="w-full" data-testid="import-adapter-base-model">
                    <SelectValue placeholder="Choose a local base model" />
                  </SelectTrigger>
                  <SelectContent>
                    {baseChoices.map((choice) => (
                      <SelectItem key={choice.id} value={choice.id}>
                        {choice.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  value={baseModel}
                  aria-label="Compatible base model"
                  placeholder="Base model catalog ID"
                  data-testid="import-adapter-base-model"
                  onChange={(event) => setBaseModel(event.target.value)}
                />
              )}
            </label>
          </div>

          {inspection.warnings?.length ? (
            <div className="space-y-1 text-ui-xs text-foreground-subtle">
              {inspection.warnings.map((warning) => (
                <p key={warning} className="flex items-start gap-1.5">
                  <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-[var(--color-warning)]" aria-hidden="true" />
                  <span>{warning}</span>
                </p>
              ))}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              disabled={!canImport}
              data-testid="import-adapter-submit"
              onClick={() => void handleImport()}
            >
              {busy === "import" ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" /> : <UploadIcon className="size-3.5" aria-hidden="true" />}
              {busy === "import" ? "Importing & hashing…" : "Import into library"}
            </Button>
            {!baseModel.trim() ? (
              <span className="text-ui-xs text-foreground-subtle">Assign a compatible base model to continue.</span>
            ) : null}
          </div>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-ui-sm text-destructive" data-testid="import-adapter-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}
