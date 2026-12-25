import { useMemo, useState } from "react";
import { FileInput, Plus } from "lucide-react";
import {
  PROVIDER_MODEL_METADATA_FILE_MAX_BYTES,
  parseProviderCatalogFile,
  type ProviderCatalogApiType,
  type ProviderCatalogFile,
  type ProviderCatalogRecord,
  type ProviderTemplateLocale,
} from "@orvlet/provider";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { readLocalFileText } from "@/lib/readLocalFileText.js";

// "Add a provider from a catalog file" (specs/custom-model-catalog.md): the user chooses a models.dev
// api.json; its records are listed and one becomes a custom provider. Nothing is fetched. As for
// metadata import, the file is chosen with the native open panel (IPlatformService.selectFile) and
// read in ranges through the Local Host's file service, with the size limit checked first.

const API_FORMAT_LABELS: Readonly<Record<ProviderCatalogApiType, string>> = {
  "openai-chat-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
  "bedrock-converse": "Amazon Bedrock Converse",
};

export function providerCatalogApiFormatLabel(apiType: ProviderCatalogApiType | undefined): string {
  return apiType ? API_FORMAT_LABELS[apiType] : "Not set: choose it in the provider card";
}

/** Records whose name or ID contains every word of the query, in file order. */
export function filterProviderCatalogRecords(
  records: readonly ProviderCatalogRecord[],
  query: string,
): readonly ProviderCatalogRecord[] {
  const words = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return records;
  return records.filter((record) => {
    const text = `${record.providerName} ${record.providerId}`.toLocaleLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** The provider-service request that adds one catalog record as a custom provider. */
export function providerCatalogCreateInput(record: ProviderCatalogRecord, locale: ProviderTemplateLocale) {
  const api = {
    ...(record.apiType ? { type: record.apiType } : {}),
    ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
  };
  return {
    providerName: record.providerName,
    locale,
    ...(Object.keys(api).length > 0 ? { initialConfig: { api } } : {}),
    initialModels: record.models,
  };
}

function baseName(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;
}

function plural(count: number, noun: string): string {
  return `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;
}

export function ProviderCatalogFileDialog({
  open,
  onOpenChange,
  onAdd,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdd: (record: ProviderCatalogRecord) => Promise<void>;
}) {
  const platform = usePlatform();
  const { fileService } = useServices();
  const [catalog, setCatalog] = useState<ProviderCatalogFile | null>(null);
  const [fileName, setFileName] = useState("");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const visible = useMemo(
    () => (catalog ? filterProviderCatalogRecords(catalog.records, query) : []),
    [catalog, query],
  );
  const selected = catalog?.records.find((record) => record.providerId === selectedId) ?? null;
  const availableCount = catalog?.records.filter((record) => !record.unavailableReason).length ?? 0;

  const reset = () => {
    setCatalog(null);
    setFileName("");
    setQuery("");
    setSelectedId(null);
    setError(null);
  };
  const handleOpenChange = (nextOpen: boolean) => {
    if (busy) return;
    if (!nextOpen) reset();
    onOpenChange(nextOpen);
  };

  const chooseFile = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const path = await platform.selectFile();
      if (!path) return;
      const text = await readLocalFileText(fileService, path, PROVIDER_MODEL_METADATA_FILE_MAX_BYTES);
      const parsed = parseProviderCatalogFile(text);
      setCatalog(parsed);
      setFileName(baseName(path));
      setQuery("");
      setSelectedId(null);
    } catch (readError) {
      reset();
      setError(readError instanceof Error ? readError.message : String(readError));
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    if (busy || !selected || selected.unavailableReason) return;
    setBusy(true);
    setError(null);
    try {
      await onAdd(selected);
      reset();
      onOpenChange(false);
    } catch (addError) {
      setError(addError instanceof Error ? addError.message : String(addError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="max-h-[min(46rem,calc(100vh-4rem))] max-w-2xl grid-rows-[auto_minmax(0,1fr)_auto] gap-4 overflow-hidden"
        data-testid="provider-catalog-file-dialog"
      >
        <DialogHeader>
          <DialogTitle>Add a provider from a catalog file</DialogTitle>
          <DialogDescription>
            Choose a models.dev api.json file on this Mac, then pick one of its providers. Orvlet
            reads only the file you choose and contacts no server. Credentials and environment
            variable names in the file are never imported.
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-4 overflow-y-auto pr-1">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              data-testid="provider-catalog-file-choose"
              onClick={() => void chooseFile()}
            >
              <FileInput data-icon="inline-start" aria-hidden="true" />
              {busy && !catalog ? "Reading file…" : catalog ? "Choose another file" : "Choose catalog file"}
            </Button>
            {fileName ? (
              <span className="min-w-0 truncate text-ui-sm text-foreground-subtle">{fileName}</span>
            ) : null}
          </div>
          {catalog ? (
            <section className="space-y-2" aria-label="Providers in the catalog file">
              <p className="text-ui-base font-medium" data-testid="provider-catalog-file-summary">
                {plural(catalog.records.length, "provider")} in this file
                {availableCount < catalog.records.length
                  ? ` (${(catalog.records.length - availableCount).toLocaleString("en-US")} unavailable)`
                  : ""}
              </p>
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search providers"
                aria-label="Search providers"
                data-testid="provider-catalog-file-search"
              />
              <ul
                className="max-h-64 space-y-1 overflow-y-auto rounded-lg border border-border p-1"
                data-testid="provider-catalog-file-list"
                aria-label="Catalog providers"
              >
                {visible.map((record) => {
                  const isSelected = record.providerId === selectedId;
                  return (
                    <li key={record.providerId}>
                      <button
                        type="button"
                        aria-pressed={isSelected}
                        data-testid="provider-catalog-file-record"
                        data-provider-id={record.providerId}
                        onClick={() => setSelectedId(record.providerId)}
                        className={`w-full rounded-md px-3 py-2 text-left outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/20 ${isSelected ? "bg-hover" : ""}`}
                      >
                        <span className="block text-ui-base font-medium">
                          {record.providerName}{" "}
                          <span className="font-normal text-foreground-subtle">({record.providerId})</span>
                        </span>
                        <span className="block truncate text-ui-sm text-foreground-subtle">
                          {record.unavailableReason
                            ? `Unavailable: ${record.unavailableReason}`
                            : `${plural(record.models.length, "model")} · ${record.baseUrl ?? "endpoint not in file"}`}
                        </span>
                      </button>
                    </li>
                  );
                })}
                {visible.length === 0 ? (
                  <li className="px-3 py-2 text-ui-sm text-foreground-subtle">No provider matches.</li>
                ) : null}
              </ul>
            </section>
          ) : (
            <p className="text-ui-sm text-foreground-subtle">
              Any models.dev api.json works, for example one you downloaded or the copy OpenCode
              keeps at ~/.cache/opencode/models.json.
            </p>
          )}
          {selected ? (
            <section
              aria-label="Provider to add"
              className="space-y-1 rounded-lg border border-border p-3 text-ui-sm"
              data-testid="provider-catalog-file-preview"
            >
              <p className="text-ui-base font-medium">{selected.providerName}</p>
              {selected.unavailableReason ? (
                <p className="text-destructive">This provider cannot be added: {selected.unavailableReason}</p>
              ) : (
                <>
                  <p>Endpoint: {selected.baseUrl ?? "Not in the file: enter it in the provider card"}</p>
                  <p>API format: {providerCatalogApiFormatLabel(selected.apiType)}</p>
                  <p>
                    Models: {plural(selected.models.length, "model")} added and enabled;{" "}
                    {selected.modelsWithMetadata.toLocaleString("en-US")} with context, output,
                    price or modality metadata
                    {selected.deprecatedModelCount > 0
                      ? `; ${plural(selected.deprecatedModelCount, "deprecated model")} skipped`
                      : ""}
                    {selected.nonChatModelCount > 0
                      ? `; ${plural(selected.nonChatModelCount, "image, audio or embedding model")} skipped`
                      : ""}
                    .
                  </p>
                  <p className="text-foreground-subtle">
                    No key is imported. Enter one in the provider card after adding it.
                  </p>
                </>
              )}
            </section>
          ) : null}
          {error ? (
            <p role="alert" className="break-words text-ui-sm text-destructive">
              {error}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => handleOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => void add()}
            disabled={busy || !selected || Boolean(selected.unavailableReason)}
            data-testid="provider-catalog-file-add"
          >
            <Plus data-icon="inline-start" aria-hidden="true" />
            {busy && catalog ? "Adding…" : "Add provider"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
