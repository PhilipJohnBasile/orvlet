import { useState, type FormEvent } from "react";
import type { ModelEvaluationRecord } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { TrainCall } from "./trainCall.js";
import type { useAction } from "./trainShared.js";

export function TrainRegistryEvaluation({
  adapterId, lineId, lastEvaluation, call, action, available,
}: {
  adapterId: string;
  lineId: string;
  lastEvaluation?: ModelEvaluationRecord;
  call: TrainCall;
  action: Pick<ReturnType<typeof useAction>, "busy" | "run">;
  available: boolean;
}) {
  const platform = usePlatform();
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState<string>();
  const [version, setVersion] = useState("");
  const operation = `evaluate-${adapterId}`;
  const busy = action.busy !== null;

  const pickFile = () => action.run(`pick-${operation}`, async () => {
    const next = await platform.selectFile();
    if (next) setPath(next);
  });

  const evaluate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!path || !version.trim() || !available || busy) return;
    void action.run(operation, async () => {
      const result = await call({
        op: "evaluateAdapterOnSet",
        adapterId,
        lineId,
        evaluationSetPath: path,
        evaluationSetVersion: version.trim(),
      });
      if (!result.ok || !result.modelEvaluation) throw new Error(result.error ?? "Main did not return an evaluation.");
      setOpen(false);
      setPath(undefined);
      setVersion("");
      return "Held-out evaluation saved.";
    });
  };

  return (
    <div className="space-y-2">
      {lastEvaluation?.metric.status === "measured" ? (
        <p className="break-words text-ui-sm text-foreground-subtle">
          Held-out mean token loss {lastEvaluation.metric.value.toFixed(4)} · {lastEvaluation.evaluationSetVersion}
          {" · "}SHA-256 <span className="break-all font-mono">{lastEvaluation.evaluationSetSHA256}</span>
        </p>
      ) : null}
      {open ? (
        <form className="flex flex-wrap items-end gap-2 rounded-md border border-[var(--color-card-border)] p-3" onSubmit={evaluate}>
          <Button type="button" size="sm" variant="outline" disabled={busy || !available} onClick={() => void pickFile()}>
            {path ? "Choose another JSONL file…" : "Choose JSONL file…"}
          </Button>
          {path ? <span className="break-all text-ui-sm text-foreground-subtle">{path.split("/").at(-1)}</span> : null}
          <label className="space-y-1 text-ui-sm">
            <span>Evaluation set version</span>
            <Input value={version} maxLength={128} disabled={busy} onChange={(event) => setVersion(event.currentTarget.value)} />
          </label>
          <Button type="submit" size="sm" disabled={busy || !available || !path || !version.trim()}>
            {action.busy === operation ? "Evaluating…" : "Run evaluation"}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>Close</Button>
        </form>
      ) : (
        <Button type="button" size="sm" variant="outline" disabled={busy || !available} onClick={() => setOpen(true)}>
          Evaluate on a held-out set…
        </Button>
      )}
      {!available ? <p className="text-ui-sm text-foreground-subtle">Set up the Python training add-on to evaluate an adapter.</p> : null}
    </div>
  );
}
