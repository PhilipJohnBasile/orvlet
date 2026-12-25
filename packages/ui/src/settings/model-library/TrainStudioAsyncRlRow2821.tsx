/**
 * Train → Model Studio → Asynchronous RL (specs/model-studio-async-rl-row2821.md, row 2821): the resident Orvlet Engine
 * generates rollouts for the next batch while the trainer updates a LoRA adapter on the previous one; each update is
 * hot-swapped into later rollouts. Shows which policy version generated each batch and the overlap that was measured.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { describeAsyncRl, type AsyncRlRecord, type OrvletEngineModel, type StoredAudit } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { TrainCall } from "./trainCall.js";
import { trainableModels } from "./trainShared.js";
import { labRequest } from "./trainVerifierLabModel.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

/** Mean reward of each finished batch, 0 to 1: the reward curve of the run (Studio S-7). */
function RewardCurve({ record }: { record: AsyncRlRecord }) {
  const points = record.rollouts.filter((batch) => batch.end && batch.meanReward !== undefined).sort((a, b) => a.batch - b.batch);
  if (points.length < 2) return null;
  const x = (index: number) => 8 + (index * 224) / (points.length - 1);
  const y = (value: number) => 52 - Math.max(0, Math.min(1, value)) * 44;
  return (
    <figure className="space-y-0.5" data-testid="train-async-rl-reward-curve" data-points={points.map((batch) => (batch.meanReward ?? 0).toFixed(3)).join(",")}>
      <svg viewBox="0 0 240 60" className="h-16 w-60 rounded border border-border" role="img" aria-label={`Mean reward per batch, from ${(points[0]!.meanReward ?? 0).toFixed(2)} to ${(points.at(-1)!.meanReward ?? 0).toFixed(2)}`}>
        <polyline fill="none" stroke="currentColor" strokeWidth="1.5" points={points.map((batch, index) => `${x(index)},${y(batch.meanReward ?? 0)}`).join(" ")} />
        {points.map((batch, index) => <circle key={batch.batch} cx={x(index)} cy={y(batch.meanReward ?? 0)} r="2" fill="currentColor" />)}
      </svg>
      <figcaption className="text-ui-xs text-foreground-subtle">Mean reward per batch ({record.reward?.kind === "verifier" ? "audited verifier: pass is 1" : "word overlap"}), 0 to 1.</figcaption>
    </figure>
  );
}

export function TrainStudioAsyncRl({ models, call, disabled }: { models: readonly OrvletEngineModel[]; call: TrainCall; disabled: boolean }) {
  const platform = usePlatform();
  const choices = trainableModels(models);
  const [model, setModel] = useState("");
  const [dataset, setDataset] = useState("");
  const [name, setName] = useState("rl-adapter");
  const [batches, setBatches] = useState("6");
  const [learningRate, setLearningRate] = useState("0.0003");
  const [pipelined, setPipelined] = useState(true);
  const [audits, setAudits] = useState<readonly StoredAudit[]>([]);
  const [auditId, setAuditId] = useState("");
  const loadAudits = useCallback(() => { void call(labRequest({ action: "list" })).then((r) => setAudits((r.verifierLab?.audits ?? []).filter((audit) => audit.report.usable)), () => undefined); }, [call]);
  useEffect(loadAudits, [loadAudits]);
  const [records, setRecords] = useState<readonly AsyncRlRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => { const r = await call({ op: "listAsyncRl" }); setRecords(r.asyncRl ?? []); }, [call]);
  useEffect(() => { void refresh().catch(() => undefined); }, [refresh]);
  const latest = records[0];
  const running = latest?.state === "running";
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void refresh().catch(() => undefined), 1500);
    return () => clearInterval(timer);
  }, [running, refresh]);
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await call({ op: "startAsyncRl", model, datasetPath: dataset, name, batches: Number(batches), promptsPerBatch: 4, groupSize: 4, learningRate: Number(learningRate), rank: 8, maxTokens: 16, temperature: 1, heldOutRows: 8, seed: 3, pipelined, ...(auditId ? { verifierAuditId: auditId } : {}) });
      if (!r.ok) throw new Error(r.error ?? "The run did not start.");
      setRecords(r.asyncRl ?? []);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2" data-testid="train-async-rl">
      <div className="text-ui-sm font-medium text-foreground">Asynchronous RL</div>
      <p className="text-ui-xs text-foreground-subtle">The Orvlet Engine writes answers for the next batch while the trainer improves a LoRA adapter on the last one. Each update is loaded into the Engine as a new adapter, so rollouts are at most one version behind. The reward is word overlap with the reference answer in your dataset. The Engine must be running with this model.</p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Base model
          <Select value={toSelectValue(model)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setModel(nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="RL base model">
<SelectValue />
</SelectTrigger>
<SelectContent>
            <SelectItem value={SELECT_EMPTY_VALUE}>Choose a model</SelectItem>
            {choices.map((item) => <SelectItem value={item.id} key={item.id}>{item.id}</SelectItem>)}
          </SelectContent>
</Select>
        </label>
        <Button type="button" size="sm" variant="outline" data-testid="train-async-rl-dataset" onClick={() => void platform.selectFile().then((path) => { if (path) setDataset(path); })}>{dataset ? dataset.split("/").at(-1) : "Choose prompts and answers…"}</Button>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Adapter name<Input value={name} aria-label="RL adapter name" className="w-36" onChange={(event) => setName(event.target.value)} /></label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Batches<Input value={batches} aria-label="RL batches" className="w-16" onChange={(event) => setBatches(event.target.value)} /></label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Learning rate<Input value={learningRate} aria-label="RL learning rate" className="w-20" onChange={(event) => setLearningRate(event.target.value)} /></label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Reward
          <Select value={toSelectValue(auditId)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setAuditId(nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="RL reward" onFocus={loadAudits} onMouseDown={loadAudits}>
<SelectValue />
</SelectTrigger>
<SelectContent>
            <SelectItem value={SELECT_EMPTY_VALUE}>Word overlap with the answers</SelectItem>
            {audits.map((audit) => <SelectItem value={audit.id} key={audit.id}>Verifier {audit.report.name} ({audit.id})</SelectItem>)}
          </SelectContent>
</Select>
        </label>
        <label className="flex items-center gap-2 pb-1 text-ui-xs text-foreground-subtle"><Checkbox checked={pipelined} aria-label="Overlap generation and training" onCheckedChange={(on) => setPipelined(on === true)} />Overlap generation and training</label>
        <Button type="button" size="sm" variant="outline" disabled={disabled || busy || running || !model || !dataset} data-testid="train-async-rl-start" onClick={() => void start()}>
          {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}Start
        </Button>
        {running && latest ? <Button type="button" size="sm" variant="ghost" data-testid="train-async-rl-stop" onClick={() => void call({ op: "stopAsyncRl", runId: latest.id }).then((r) => setRecords(r.asyncRl ?? []))}>Stop</Button> : null}
      </div>
      {latest ? (
        <ul className="space-y-0.5 text-ui-xs text-foreground" data-testid="train-async-rl-record" data-state={latest.state} data-pipelined={String(latest.pipelined)} data-overlap={latest.overlapSeconds?.toFixed(2) ?? ""} data-versions={latest.rollouts.map((item) => item.policyVersion).join(",")}>
          {describeAsyncRl(latest).map((line) => <li key={line}>{line}</li>)}
        </ul>
      ) : null}
      {latest ? <RewardCurve record={latest} /> : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
