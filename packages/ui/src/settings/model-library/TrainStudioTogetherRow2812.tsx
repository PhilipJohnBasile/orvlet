/**
 * Train → Model Studio → Train together (specs/model-studio-multi-lora-row2812.md, row 2812): compatible LoRA jobs on one
 * base model train in one batch, each with its own data, adapter and Stop; optionally each is also run alone and compared.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { describeTogether, presetHyperparameters, type OrvletEngineModel, type TogetherRecord } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { TrainCall } from "./trainCall.js";
import { trainableModels, lossPath } from "./trainShared.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

interface Pending { name: string; path: string }

export function TrainStudioTogether({ models, call, disabled }: { models: readonly OrvletEngineModel[]; call: TrainCall; disabled: boolean }) {
  const platform = usePlatform();
  const choices = trainableModels(models);
  const [model, setModel] = useState("");
  const [jobs, setJobs] = useState<Pending[]>([]);
  const [iterations, setIterations] = useState("100");
  const [compare, setCompare] = useState(true);
  const [records, setRecords] = useState<readonly TogetherRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => { const r = await call({ op: "listTogether" }); setRecords(r.together ?? []); }, [call]);
  useEffect(() => { void refresh().catch(() => undefined); }, [refresh]);
  const running = records.some((record) => record.state === "running");
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void refresh().catch(() => undefined), 1500);
    return () => clearInterval(timer);
  }, [running, refresh]);
  const addJob = async () => {
    const path = await platform.selectFile();
    if (!path) return;
    const base = (path.split("/").at(-1) ?? "job").replace(/\.jsonl?$/u, "").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 30) || "job";
    setJobs((current) => [...current, { name: base, path }].slice(0, 4));
  };
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await call({ op: "startTogether", model, jobs: jobs.map((job) => ({ name: job.name, datasetPath: job.path })), hyperparameters: { ...presetHyperparameters("quick"), iterations: Number(iterations) || 100, batchSize: 2, maxSequenceLength: 128, stepsPerEval: 25 }, compareSolo: compare });
      if (!r.ok) throw new Error(r.error ?? "The batch did not start.");
      setRecords(r.together ?? []);
      setJobs([]);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  const latest = records[0];
  return (
    <div className="space-y-2" data-testid="train-together">
      <div className="text-ui-sm font-medium text-foreground">Train together</div>
      <p className="text-ui-xs text-foreground-subtle">Two to four LoRA jobs on one base model share one pass through the model: each keeps its own data, adapter and Stop button, and each result equals what it would get training alone.</p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Base model
          <Select value={toSelectValue(model)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setModel(nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Together base model">
<SelectValue />
</SelectTrigger>
<SelectContent>
            <SelectItem value={SELECT_EMPTY_VALUE}>Choose a model</SelectItem>
            {choices.map((item) => <SelectItem value={item.id} key={item.id}>{item.id}</SelectItem>)}
          </SelectContent>
</Select>
        </label>
        <Button type="button" size="sm" variant="outline" disabled={jobs.length >= 4} data-testid="train-together-add" onClick={() => void addJob()}>Add a dataset…</Button>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Iterations<Input value={iterations} aria-label="Together iterations" className="w-20" onChange={(event) => setIterations(event.target.value)} /></label>
        <label className="flex items-center gap-2 pb-1 text-ui-xs text-foreground-subtle"><Checkbox checked={compare} aria-label="Compare each with its solo run" onCheckedChange={(on) => setCompare(on === true)} />Also run each alone and compare</label>
        <Button type="button" size="sm" variant="outline" disabled={disabled || busy || running || !model || jobs.length < 2} data-testid="train-together-start" onClick={() => void start()}>
          {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}Train {jobs.length || ""} together
        </Button>
      </div>
      {jobs.length > 0 ? (
        <ul className="space-y-1 text-ui-xs text-foreground-subtle">
          {jobs.map((job, index) => (
            <li key={job.path + index} className="flex items-center gap-2">
              <Input value={job.name} aria-label={`Together job ${index + 1} name`} className="h-7 w-40" onChange={(event) => setJobs((current) => current.map((item, i) => (i === index ? { ...item, name: event.target.value.toLowerCase().replace(/[^a-z0-9-]/gu, "-").slice(0, 40) } : item)))} />
              <span>{job.path.split("/").at(-1)}</span>
              <Button type="button" size="sm" variant="ghost" onClick={() => setJobs((current) => current.filter((_, i) => i !== index))}>Remove</Button>
            </li>
          ))}
        </ul>
      ) : null}
      {latest ? (
        <div className="space-y-1" data-testid="train-together-record" data-state={latest.state} data-solo-ok={latest.solo ? String(latest.solo.ok) : ""}>
          <ul className="space-y-0.5 text-ui-xs text-foreground-subtle">
            {latest.members.map((member) => (
              <li key={member.name} data-testid="train-together-member" data-name={member.name} data-state={member.state}>
                {member.name}: {member.state}, {member.iteration}/{member.iterations} steps{member.trainLoss != null ? `, loss ${member.trainLoss.toFixed(3)}` : ""}
                {latest.state === "running" && member.state === "running" ? <> <Button type="button" size="sm" variant="ghost" data-testid="train-together-stop" onClick={() => void call({ op: "stopTogetherJob", batchId: latest.id, name: member.name }).then(refresh)}>Stop {member.name}</Button></> : null}
              </li>
            ))}
          </ul>
          {(() => {
            const curves = latest.members.filter((member) => (member.lossCurve?.length ?? 0) >= 2);
            if (curves.length === 0) return null;
            const all = curves.flatMap((member) => member.lossCurve!.map((point) => point.loss));
            const last = Math.max(...curves.map((member) => member.lossCurve!.at(-1)!.iteration));
            const bounds = { min: Math.min(...all), max: Math.max(...all), last };
            return (
              <div className="flex flex-wrap gap-3" data-testid="train-together-curves">
                {curves.map((member) => {
                  const curve = member.lossCurve!;
                  return (
                    <figure key={member.name} className="space-y-0.5">
                      <svg
                        width={160}
                        height={36}
                        viewBox="0 0 160 36"
                        role="img"
                        aria-label={`${member.name} loss from ${curve[0]!.loss.toFixed(2)} to ${curve.at(-1)!.loss.toFixed(2)}`}
                        className="rounded border border-border"
                        data-testid="train-together-loss-chart"
                        data-name={member.name}
                      >
                        <polyline points={lossPath(curve, 160, 36, bounds)} fill="none" stroke="currentColor" strokeWidth={1.5} className="text-foreground" />
                      </svg>
                      <figcaption className="text-ui-xs text-foreground-subtle">{member.name}</figcaption>
                    </figure>
                  );
                })}
              </div>
            );
          })()}
          {latest.state !== "running" ? <ul className="space-y-0.5 text-ui-xs text-foreground" data-testid="train-together-report">{describeTogether(latest).map((line) => <li key={line}>{line}</li>)}</ul> : null}
        </div>
      ) : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
