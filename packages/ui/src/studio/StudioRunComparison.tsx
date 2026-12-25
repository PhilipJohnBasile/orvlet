/**
 * S-5: compare a completed fine-tune adapter against its base model on held-out examples.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { describeRunEval, type RunEvalRecord, type TrainingRequest, type TrainingResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";

export function StudioRunComparison({
  adapterId,
  call,
}: {
  adapterId: string;
  call: (request: TrainingRequest) => Promise<TrainingResult>;
}) {
  const platform = usePlatform();
  const [records, setRecords] = useState<readonly RunEvalRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(
    () => call({ op: "listRunEvals", adapterId }).then((result) => setRecords(result.runEvals ?? [])),
    [adapterId, call],
  );
  useEffect(() => {
    void refresh().catch(() => undefined);
  }, [refresh]);

  const compare = async () => {
    setBusy(true);
    setError(null);
    try {
      const path = await platform.selectFile();
      if (!path) return;
      const result = await call({ op: "evaluateAgainstBase", adapterId, rowsPath: path, count: 12, maxTokens: 96 });
      setRecords(result.runEvals ?? []);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  const latest = records[0];
  return (
    <div className="space-y-2 border-t border-border pt-3" data-testid="studio-compare">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy}
        data-testid="studio-compare-run"
        onClick={() => void compare()}
      >
        {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
        Compare with the base model…
      </Button>
      {latest ? (
        <div
          className="space-y-1.5 rounded-lg border border-border bg-surface p-3"
          data-testid="studio-compare-result"
          data-verdict={latest.verdict}
          data-base={latest.baseScore.toFixed(4)}
          data-adapter={latest.adapterScore.toFixed(4)}
        >
          <ul className="space-y-0.5 text-ui-sm text-foreground">
            {describeRunEval(latest).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          {latest.examples[0] ? (
            <details className="text-ui-xs text-foreground-subtle">
              <summary className="cursor-pointer font-medium text-foreground">First examples side by side</summary>
              {latest.examples.map((item) => (
                <div key={item.prompt} className="mt-2 space-y-0.5 border-t border-border pt-2">
                  <div className="font-medium text-foreground">{item.prompt}</div>
                  <div>Reference: {item.reference}</div>
                  <div>Base ({(item.baseScore * 100).toFixed(0)}): {item.base || "(no answer)"}</div>
                  <div>Adapter ({(item.adapterScore * 100).toFixed(0)}): {item.adapter || "(no answer)"}</div>
                </div>
              ))}
            </details>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
