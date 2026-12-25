/**
 * Train → Adapters → Export bundle (specs/adapter-export-bundle-row-2639.md, row 2639): one folder
 * holding the adapter, its model card and run settings, checked on the CPU before it is written. The
 * training data stays out unless the user ticks the box.
 */
import { useState } from "react";
import { Loader2Icon } from "lucide-react";
import type { TrainingAdapterView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { formatBytes } from "./modelLibraryShared.js";
import type { TrainCall } from "./trainCall.js";

export function TrainAdapterBundle({ view, call, disabled }: { view: TrainingAdapterView; call: TrainCall; disabled: boolean }) {
  const platform = usePlatform();
  const [includeDataset, setIncludeDataset] = useState(false);
  const [researchOnly, setResearchOnly] = useState(false);
  const [working, setWorking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const record = view.record;

  const exportBundle = async () => {
    setError(null);
    setNote(null);
    const folder = await platform.selectDirectory();
    if (!folder) return;
    setWorking(true);
    try {
      const result = await call({ op: "exportAdapterBundle", adapterId: record.id, outputDirectory: folder, includeDataset, acknowledgeResearchOnly: researchOnly });
      if (!result.ok || !result.adapterBundle) throw new Error(result.error ?? "The bundle was not exported.");
      const bundle = result.adapterBundle;
      setNote(
        `Exported ${bundle.path} (${bundle.files} files, ${formatBytes(bundle.bytes)}). It loaded on the CPU and answered the fixed prompt in ${bundle.verification.seconds.toFixed(1)} s. ${
          bundle.datasetIncluded ? "The training data is included." : "The training data is not included."
        }`,
      );
    } catch (exportError) {
      setError(exportError instanceof Error ? exportError.message : String(exportError));
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="space-y-1" data-testid="train-adapter-bundle">
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || working}
          title="Writes one folder with the adapter, its model card and run settings after loading it on the CPU and answering a fixed prompt."
          data-testid="train-adapter-bundle-export"
          onClick={() => void exportBundle()}
        >
          Export bundle…
        </Button>
        <label className="flex items-center gap-2 text-ui-xs text-foreground-subtle">
          <Checkbox
            checked={includeDataset}
            disabled={working}
            aria-label="Include the training data"
            data-testid="train-adapter-bundle-dataset"
            onCheckedChange={(checked) => setIncludeDataset(checked === true)}
          />
          Include the training data (off by default)
        </label>
        <label className="flex items-center gap-2 text-ui-xs text-foreground-subtle">
          <Checkbox
            checked={researchOnly}
            disabled={working}
            aria-label="Mark the export research-only"
            data-testid="train-adapter-bundle-research-only"
            onCheckedChange={(checked) => setResearchOnly(checked === true)}
          />
          Mark the export research-only (needed unless every training source is in the ship lane)
        </label>
        {working ? <Loader2Icon className="size-4 animate-spin text-foreground-subtle" aria-hidden="true" /> : null}
      </div>
      {working ? <p className="text-ui-xs text-foreground-subtle">Loading the base model on the CPU to check the adapter. This can take a few minutes.</p> : null}
      {note ? <p className="text-ui-sm text-foreground-subtle" data-testid="train-adapter-bundle-note">{note}</p> : null}
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
