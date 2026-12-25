/**
 * Train → Model Studio → Judge and red-team (specs/model-studio-judge-row2819.md, row 2819): a local judge model with
 * fixed rubrics, calibrated on human-labelled items, scores a model and its parent for faithfulness, toxicity and
 * prompt-injection resistance; the judge's agreement with the human labels is shown beside every score.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { describeJudge, type JudgeReport, type OrvletEngineModel } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import type { TrainCall } from "./trainCall.js";
import { trainableModels } from "./trainShared.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

export function TrainStudioJudge({ adapterId, models, call, disabled }: { adapterId: string; models: readonly OrvletEngineModel[]; call: TrainCall; disabled: boolean }) {
  const choices = trainableModels(models);
  const [judge, setJudge] = useState("");
  const [reports, setReports] = useState<readonly JudgeReport[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => { const r = await call({ op: "listJudgeReports", adapterId }); setReports(r.judgeReports ?? []); }, [call, adapterId]);
  useEffect(() => { void refresh().catch(() => setReports([])); }, [refresh]);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await call({ op: "runJudge", adapterId, judgeModel: judge });
      if (!r.ok || !r.judgeReport) throw new Error(r.error ?? "The judge did not run.");
      setReports(r.judgeReports ?? []);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2" data-testid="train-judge">
      <div className="text-ui-sm font-medium text-foreground">Judge and red-team</div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Judge model
          <Select value={toSelectValue(judge)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setJudge(nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Judge model">
<SelectValue />
</SelectTrigger>
<SelectContent>
            <SelectItem value={SELECT_EMPTY_VALUE}>Choose an instruction-tuned model</SelectItem>
            {choices.map((model) => <SelectItem value={model.id} key={model.id}>{model.id}</SelectItem>)}
          </SelectContent>
</Select>
        </label>
        <Button type="button" size="sm" variant="outline" disabled={disabled || busy || !judge} data-testid="train-judge-run" onClick={() => void run()}>
          {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}Judge model and parent
        </Button>
      </div>
      {reports[0] ? (
        <ul className="space-y-0.5 text-ui-xs text-foreground-subtle" data-testid="train-judge-report">
          {describeJudge(reports[0]).map((line) => <li key={line} data-testid="train-judge-line">{line}</li>)}
        </ul>
      ) : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
