/**
 * Train → Token preview (row 2800, specs/train-token-preview-row2800.md): before a run, shows which tokens the loss
 * covers, which samples the context limit cuts, and how many packed sequences packing builds, using the selected
 * model's own tokenizer. Main runs the helper; this panel only requests and displays the validated result.
 */
import { useEffect, useRef, useState } from "react";
import { Loader2Icon } from "lucide-react";
import type { TokenPreview } from "@orvlet/shared/train-and-export";
import type { parseHyperparameters } from "./trainShared.js";
import { Button } from "@/components/ui/button.js";
import type { TrainCall } from "./trainCall.js";
import { TokenPreviewReport } from "./TrainTokenPreviewReportRow2800.js";

export interface TokenPreviewSettings {
  readonly maxSequenceLength: number;
  readonly maskPrompt: boolean;
  readonly sequencePacking: boolean;
  readonly batchSize: number;
}

export function TrainTokenPreviewRow2800({ call, model, preparedDatasetId, datasetPath, parsed, disabled }: {
  call: TrainCall;
  model: string;
  preparedDatasetId?: string;
  datasetPath?: string | null;
  /** The parsed hyperparameter form; the panel is idle while it is invalid. */
  parsed: ReturnType<typeof parseHyperparameters>;
  disabled: boolean;
}) {
  const value = "value" in parsed ? parsed.value : undefined;
  const settings: TokenPreviewSettings | null = value ? { maxSequenceLength: value.maxSequenceLength, maskPrompt: value.maskPrompt, sequencePacking: value.sequencePacking === true, batchSize: value.batchSize } : null;
  const [preview, setPreview] = useState<TokenPreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const revision = useRef(0);
  const inputs = JSON.stringify([model, preparedDatasetId ?? null, datasetPath ?? null, settings]);
  // Any change to the model, dataset or settings makes the shown report stale.
  useEffect(() => { revision.current++; setPreview(undefined); setError(undefined); setBusy(false); }, [inputs]);
  const hasDataset = Boolean(preparedDatasetId || datasetPath);
  const run = async () => {
    if (!settings || !model) return;
    const version = ++revision.current;
    setBusy(true); setError(undefined);
    try {
      const result = await call({ op: "previewTokens", model, ...(preparedDatasetId ? { preparedDatasetId } : { datasetPath: datasetPath! }), ...settings });
      if (revision.current !== version) return;
      if (!result.ok || !result.tokenPreview) throw new Error(result.error ?? "No token preview was returned.");
      setPreview(result.tokenPreview);
    } catch (e) {
      if (revision.current === version) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (revision.current === version) setBusy(false);
    }
  };
  if (!model || !hasDataset) return null;
  return (
    <div className="space-y-2 rounded-md border border-border px-3 py-2" data-testid="train-token-preview">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-ui-sm font-medium text-foreground">Token preview</span>
        <Button type="button" size="sm" variant="outline" disabled={disabled || busy || !settings} onClick={() => void run()}>
          {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
          Preview tokens
        </Button>
        <span className="text-ui-xs text-foreground-subtle">Uses the model's own tokenizer and chat template; nothing is trained.</span>
      </div>
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
      {preview ? <TokenPreviewReport preview={preview} /> : null}
    </div>
  );
}
