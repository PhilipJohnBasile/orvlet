/**
 * Train → Model Studio → Cross-tokenizer distillation (specs/model-studio-xtok-row2820.md, row 2820): a teacher and a
 * student with different tokenizers are distilled by aligning their outputs, and the aligned-loss run is compared with
 * sequence distillation on the same data.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { describeXtok, type OrvletEngineModel, type XtokReport } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { TrainCall } from "./trainCall.js";
import { trainableModels } from "./trainShared.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

export function TrainStudioXtok({ models, call, disabled }: { models: readonly OrvletEngineModel[]; call: TrainCall; disabled: boolean }) {
  const platform = usePlatform();
  const choices = trainableModels(models);
  const [teacher, setTeacher] = useState("");
  const [student, setStudent] = useState("");
  const [train, setTrain] = useState("");
  const [held, setHeld] = useState("");
  const [reports, setReports] = useState<readonly XtokReport[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => { const r = await call({ op: "listXtokReports" }); setReports(r.xtokReports ?? []); }, [call]);
  useEffect(() => { void refresh().catch(() => undefined); }, [refresh]);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await call({ op: "distillCrossTokenizer", teacherModel: teacher, studentModel: student, trainPath: train, heldOutPath: held, iterations: 150 });
      if (!r.ok || !r.xtokReport) throw new Error(r.error ?? "The distillation did not run.");
      setReports(r.xtokReports ?? []);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  const select = (label: string, value: string, set: (value: string) => void) => (
    <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">{label}
      <Select value={toSelectValue(value)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return set(nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label={label}>
<SelectValue />
</SelectTrigger>
<SelectContent>
        <SelectItem value={SELECT_EMPTY_VALUE}>Choose a model</SelectItem>
        {choices.map((model) => <SelectItem value={model.id} key={model.id}>{model.id}</SelectItem>)}
      </SelectContent>
</Select>
    </label>
  );
  return (
    <div className="space-y-2" data-testid="train-xtok">
      <div className="text-ui-sm font-medium text-foreground">Cross-tokenizer distillation</div>
      <div className="flex flex-wrap items-end gap-2">
        {select("Teacher model", teacher, setTeacher)}
        {select("Student model", student, setStudent)}
        <Button type="button" size="sm" variant="outline" data-testid="train-xtok-choose-train" onClick={() => void platform.selectFile().then((path) => path && setTrain(path))}>{train ? train.split("/").at(-1) : "Choose training prompts…"}</Button>
        <Button type="button" size="sm" variant="outline" data-testid="train-xtok-choose-held" onClick={() => void platform.selectFile().then((path) => path && setHeld(path))}>{held ? held.split("/").at(-1) : "Choose held-out prompts…"}</Button>
        <Button type="button" size="sm" variant="outline" disabled={disabled || busy || !teacher || !student || !train || !held} data-testid="train-xtok-run" onClick={() => void run()}>
          {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}Distill and compare
        </Button>
      </div>
      {reports[0] ? <ul className="space-y-0.5 text-ui-xs text-foreground-subtle" data-testid="train-xtok-report">{describeXtok(reports[0]).map((line) => <li key={line} data-testid="train-xtok-line">{line}</li>)}</ul> : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
