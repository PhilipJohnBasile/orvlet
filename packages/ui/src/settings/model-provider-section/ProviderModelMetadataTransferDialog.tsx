import { useMemo, useState } from "react";
import { Download, FileInput, Upload } from "lucide-react";
import type { ProviderModelMetadataEntry, ProviderModelMetadataImport } from "@orvlet/provider";
import {
  PROVIDER_MODEL_METADATA_FILE_MAX_BYTES,
  parseProviderModelMetadataFile,
  serializeProviderModelMetadataFile,
} from "@orvlet/provider";
import type { ProviderSettingsFormModel } from "@/lib/providerSettingsFormTypes.js";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { readLocalFileText } from "@/lib/readLocalFileText.js";
import {
  buildProviderModelMetadataExportEntries,
  buildProviderModelMetadataPreview,
  providerModelMetadataValueText,
} from "./ProviderModelMetadataTransferModel.js";

function baseName(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;
}

export function ProviderModelMetadataTransferDialog({
  providerId,
  providerName,
  models,
  settingsRevision,
  open,
  onOpenChange,
  onApply,
}: {
  providerId: string;
  providerName: string;
  models: readonly ProviderSettingsFormModel[];
  settingsRevision: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onApply: (
    entries: readonly ProviderModelMetadataEntry[],
    basedOnRevision: number,
  ) => Promise<unknown>;
}) {
  const platform = usePlatform();
  const { fileService } = useServices();
  const [metadata, setMetadata] = useState<{
    readonly data: ProviderModelMetadataImport;
    readonly providerId: string;
    readonly basedOnRevision: number;
    readonly modelIds: string;
  } | null>(null);
  const [sourceProviderId, setSourceProviderId] = useState("");
  const [fileName, setFileName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const modelIds = JSON.stringify(models.map((model) => model.modelId).sort());
  const previewIsCurrent = Boolean(
    metadata && metadata.providerId === providerId &&
    metadata.basedOnRevision === settingsRevision && metadata.modelIds === modelIds,
  );
  const displayedError = error ?? (metadata && !previewIsCurrent
    ? "Provider settings changed after this selection. Choose the metadata file again to preview the current settings."
    : null);
  const sourceProvider = previewIsCurrent
    ? metadata?.data.providers.find((provider) => provider.providerId === sourceProviderId) ??
      metadata?.data.providers[0] ?? null
    : null;
  const preview = useMemo(
    () => buildProviderModelMetadataPreview(models, sourceProvider?.models ?? []),
    [models, sourceProvider],
  );

  const handleOpenChange = (nextOpen: boolean) => {
    if (busy) return;
    if (!nextOpen) {
      setMetadata(null);
      setSourceProviderId("");
      setFileName("");
      setError(null);
    }
    onOpenChange(nextOpen);
  };

  const chooseFile = async () => {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const path = await platform.selectFile();
      if (!path) return;
      const text = await readLocalFileText(
        fileService,
        path,
        PROVIDER_MODEL_METADATA_FILE_MAX_BYTES,
      );
      const parsed = parseProviderModelMetadataFile(text);
      setMetadata({ data: parsed, providerId, basedOnRevision: settingsRevision, modelIds });
      setSourceProviderId(parsed.providers[0]?.providerId ?? "");
      setFileName(baseName(path));
    } catch (readError) {
      setMetadata(null);
      setSourceProviderId("");
      setFileName("");
      setError(readError instanceof Error ? readError.message : String(readError));
    } finally {
      setBusy(false);
    }
  };

  const exportFile = async () => {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const exportModels = buildProviderModelMetadataExportEntries(models);
      if (exportModels.length === 0) {
        throw new Error("This provider has no supported model metadata to export.");
      }
      const text = serializeProviderModelMetadataFile({
        providerId,
        providerName,
        models: exportModels,
      });
      const bytes = new TextEncoder().encode(text);
      const data = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(data).set(bytes);
      if (!platform.saveFile) throw new Error("Exporting metadata is not available in this app.");
      const result = await platform.saveFile({
        data,
        suggestedName: "provider-model-metadata.json",
      });
      if (!result.success && !result.canceled)
        throw new Error(result.error ?? "The metadata file could not be saved.");
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (busy || !metadata || !previewIsCurrent || preview.entries.length === 0) return;
    setError(null);
    setBusy(true);
    try {
      await onApply(preview.entries, metadata.basedOnRevision);
      setMetadata(null);
      setSourceProviderId("");
      setFileName("");
      onOpenChange(false);
    } catch (applyError) {
      setError(applyError instanceof Error ? applyError.message : String(applyError));
    } finally {
      setBusy(false);
    }
  };

  const selectSourceProvider = (value: string) => setSourceProviderId(value);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-h-[min(44rem,calc(100vh-4rem))] max-w-2xl grid-rows-[auto_minmax(0,1fr)_auto] gap-4 overflow-hidden">
        <DialogHeader>
          <DialogTitle>Transfer model metadata</DialogTitle>
          <DialogDescription>
            Import Orvlet metadata JSON or a models.dev api.json file, or export this provider's
            supported metadata. Import previews exact model ID matches before applying one local
            settings update. Endpoints and credentials are never included.
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-4 overflow-y-auto pr-1">
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => void chooseFile()}
              disabled={busy}
              data-testid="provider-model-metadata-import"
            >
              <FileInput data-icon="inline-start" aria-hidden="true" />
              {busy ? "Reading file…" : "Choose metadata file"}
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() => void exportFile()}
              disabled={busy || models.length === 0}
              data-testid="provider-model-metadata-export"
            >
              <Download data-icon="inline-start" aria-hidden="true" />
              Export metadata
            </Button>
          </div>
          {fileName ? (
            <p className="text-ui-sm text-foreground-subtle">Selected: {fileName}</p>
          ) : null}
          {metadata && previewIsCurrent && metadata.data.providers.length > 1 ? (
            <div className="space-y-1">
              <label className="text-ui-sm text-foreground-subtle">Source provider in file</label>
              <Select value={sourceProvider?.providerId ?? ""} onValueChange={selectSourceProvider}>
                <SelectTrigger aria-label="Source provider in file">
                  <SelectValue placeholder="Choose provider" />
                </SelectTrigger>
                <SelectContent>
                  {metadata.data.providers.map((provider) => (
                    <SelectItem key={provider.providerId} value={provider.providerId}>
                      {provider.providerName} ({provider.providerId})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          {metadata && previewIsCurrent ? (
            <section
              aria-label="Import preview"
              className="space-y-3 rounded-lg border border-border p-3"
              data-testid="provider-model-metadata-preview"
            >
              <div>
                <p className="text-ui-base font-medium">
                  {sourceProvider?.providerName ?? "Selected provider"} → {providerName}
                </p>
                <p className="text-ui-sm text-foreground-subtle">
                  {preview.matchedCount} exact model ID matches; {preview.entries.length} models
                  have changes; {preview.unmatchedModelIds.length} file models are unmatched.
                  Unmatched models are never added.
                </p>
              </div>
              {preview.rows.length > 0 ? (
                <ul className="max-h-56 space-y-2 overflow-y-auto text-ui-sm">
                  {preview.rows.map((row) => (
                    <li key={row.modelId} className="rounded-md bg-muted/40 p-2">
                      <p className="break-all font-mono">{row.modelId}</p>
                      <ul className="mt-1 space-y-0.5 text-foreground-subtle">
                        {row.fields.map((field) => (
                          <li key={field.field}>
                            {field.field}: {providerModelMetadataValueText(field.current)} →{" "}
                            {providerModelMetadataValueText(field.imported)}
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-ui-sm text-foreground-subtle">
                  There are no changed metadata fields to apply.
                </p>
              )}
              {preview.unmatchedModelIds.length > 0 ? (
                <p className="text-ui-sm text-foreground-subtle">
                  Unmatched examples: {preview.unmatchedModelIds.slice(0, 5).join(", ")}
                  {preview.unmatchedModelIds.length > 5
                    ? ` and ${preview.unmatchedModelIds.length - 5} more`
                    : ""}
                </p>
              ) : null}
            </section>
          ) : (
            <p className="text-ui-sm text-foreground-subtle">
              Supported metadata includes context and output limits, token prices, image/video/PDF
              input, and text output. Other file fields are ignored.
            </p>
          )}
          {displayedError ? (
            <p role="alert" className="break-words text-ui-sm text-destructive">
              {displayedError}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => handleOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => void apply()}
            disabled={busy || !previewIsCurrent || preview.entries.length === 0}
            data-testid="provider-model-metadata-apply"
          >
            <Upload data-icon="inline-start" aria-hidden="true" />
            {busy
              ? "Applying…"
              : `Apply ${preview.entries.length} model${preview.entries.length === 1 ? "" : "s"}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
