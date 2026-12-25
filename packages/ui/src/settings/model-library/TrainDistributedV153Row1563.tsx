/**
 * Train → Distributed run (specs/train-distributed-orchestration-row-1563.md, "Train tab and IPC wiring"):
 * declare ranks (local processes or ssh hosts), pick a workload and run Main's coordinator. Nothing starts until
 * the user presses Run; every request goes through Main (`trainAndExport`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2Icon } from "lucide-react";
import type { OrvletEngineModel } from "@orvlet/shared";
import type { DistributedRunRequest, DistributedRunSummary } from "@orvlet/shared/train-and-export";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { trainableModels } from "./trainShared.js";
import type { TrainCall } from "./trainCall.js";

const STATUS_LABELS: Record<DistributedRunSummary["status"], string> = {
  running: "Running",
  completed: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

const formatLoss = (value: number | null) => (value === null ? "n/a" : value.toFixed(4));

/** Builds the validated request, or the reason the form is not ready. Exported for tests. */
export function buildDistributedRequest(form: {
  workload: "selfcheck" | "sft-lora";
  model: string;
  dataset: string | null;
  localRanks: string;
  hosts: string;
  remotePython: string;
  remoteScript: string;
  steps: string;
  learningRate: string;
  requestId: string;
}): { request: DistributedRunRequest } | { problem: string } {
  const localRanks = Number(form.localRanks);
  const hosts = form.hosts.split(/[\s,]+/u).filter(Boolean);
  if (!Number.isInteger(localRanks) || localRanks < 0 || localRanks > 16) return { problem: "Local ranks must be a whole number from 0 to 16." };
  if (localRanks + hosts.length < 2) return { problem: "A distributed run needs at least two ranks." };
  if (localRanks + hosts.length > 16) return { problem: "At most 16 ranks are supported." };
  const steps = Number(form.steps);
  if (!Number.isInteger(steps) || steps < 1 || steps > 100_000) return { problem: "Steps must be a whole number from 1 to 100000." };
  const learningRate = Number(form.learningRate);
  if (!Number.isFinite(learningRate) || learningRate <= 0 || learningRate > 100) return { problem: "Learning rate must be greater than 0." };
  if (hosts.length > 0 && (!form.remotePython.startsWith("/") || !form.remoteScript.startsWith("/"))) {
    return { problem: "Remote hosts need the absolute path of Python and of the rank module on those hosts." };
  }
  if (form.workload === "sft-lora" && (!form.model || !form.dataset)) return { problem: "Choose a base model and a dataset." };
  const ranks = [
    ...Array.from({ length: localRanks }, () => ({ route: "local" as const, host: null })),
    ...hosts.map((host) => ({ route: "ssh" as const, host })),
  ];
  return {
    request: {
      op: "runDistributedTraining",
      requestId: form.requestId,
      workload:
        form.workload === "selfcheck"
          ? { kind: "selfcheck" }
          : { kind: "sft-lora", model: form.model, datasetPath: form.dataset!, loraRank: 8, loraScale: 20, numLayers: 4, maxSequenceLength: 128, device: "cpu" },
      ranks,
      steps,
      learningRate,
      seed: 7,
      checkpointEvery: Math.max(0, Math.floor(steps / 2)),
      ...(hosts.length > 0 ? { remote: { python: form.remotePython, workerScript: form.remoteScript } } : {}),
    },
  };
}

export function TrainDistributedV153Row1563({ models, call, disabled }: { models: readonly OrvletEngineModel[]; call: TrainCall; disabled: boolean }) {
  const platform = usePlatform();
  const candidates = useMemo(() => trainableModels(models), [models]);
  const [workload, setWorkload] = useState<"selfcheck" | "sft-lora">("selfcheck");
  const [model, setModel] = useState("");
  const [dataset, setDataset] = useState<string | null>(null);
  const [localRanks, setLocalRanks] = useState("2");
  const [hosts, setHosts] = useState("");
  const [remotePython, setRemotePython] = useState("");
  const [remoteScript, setRemoteScript] = useState("");
  const [steps, setSteps] = useState("8");
  const [learningRate, setLearningRate] = useState("0.02");
  const [runs, setRuns] = useState<readonly DistributedRunSummary[]>([]);
  const [requestId, setRequestId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const result = await call({ op: "listDistributedRuns" });
      setRuns(result.distributedRuns ?? []);
    } catch (listError) {
      logger.warn("[Train] Listing distributed runs failed", listError);
    }
  }, [call]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!requestId) return;
    const timer = setInterval(() => void refresh(), 1_500);
    return () => clearInterval(timer);
  }, [requestId, refresh]);

  const running = requestId !== null;
  const run = async () => {
    const id = crypto.randomUUID();
    const built = buildDistributedRequest({ workload, model, dataset, localRanks, hosts, remotePython, remoteScript, steps, learningRate, requestId: id });
    if ("problem" in built) {
      setError(built.problem);
      return;
    }
    setError(null);
    requestRef.current = id;
    setRequestId(id);
    try {
      const result = await call(built.request);
      if (result.distributedRun && result.distributedRun.status === "failed" && result.distributedRun.reason) {
        setError(`The run failed: ${result.distributedRun.reason}`);
      }
    } catch (runError) {
      setError(runError instanceof Error ? runError.message : String(runError));
    } finally {
      requestRef.current = null;
      setRequestId(null);
      await refresh();
    }
  };
  const cancel = async () => {
    const id = requestRef.current;
    if (!id) return;
    try {
      await call({ op: "cancelDistributedTraining", requestId: id });
    } catch (cancelError) {
      setError(cancelError instanceof Error ? cancelError.message : String(cancelError));
    }
  };
  const chooseDataset = async () => {
    try {
      const path = await platform.selectFile();
      if (path) setDataset(path);
    } catch (pickError) {
      setError(pickError instanceof Error ? pickError.message : String(pickError));
    }
  };

  return (
    <SettingsGroupCard>
      <div className="space-y-4 px-4 py-3" data-testid="train-distributed">
        <div className="text-ui-sm font-medium text-foreground">Distributed run</div>
        <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
          Run one training job on several ranks. Each rank holds a shard of one declared dataset; Orvlet synchronizes the gradients, enforces leases and writes
          coordinated checkpoints. Local ranks are processes on this Mac. A remote host is reached over your own ssh setup and needs the same model and dataset
          files, a Python with MLX, and the rank module. Nothing runs until you press Run.
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Workload
            <Select value={workload} onValueChange={(value) => setWorkload(value as "selfcheck" | "sft-lora")}>
              <SelectTrigger aria-label="Distributed workload" className="w-64" data-testid="train-distributed-workload">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="selfcheck">Self-check (small synthetic model)</SelectItem>
                <SelectItem value="sft-lora">Fine-tune a Library model (LoRA)</SelectItem>
              </SelectContent>
            </Select>
          </label>
          {workload === "sft-lora" ? (
            <>
              <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                Base model
                <Select value={model} onValueChange={setModel}>
                  <SelectTrigger aria-label="Distributed base model" className="w-72" data-testid="train-distributed-model">
                    <SelectValue placeholder="Choose an MLX model" />
                  </SelectTrigger>
                  <SelectContent>
                    {candidates.map((item) => (
                      <SelectItem key={item.id} value={item.id}>
                        {item.id}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
              <div className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                Dataset
                <div className="flex items-center gap-2">
                  <Button type="button" size="sm" variant="outline" disabled={running} data-testid="train-distributed-dataset" onClick={() => void chooseDataset()}>
                    Choose dataset (JSONL)…
                  </Button>
                  {dataset ? <span className="break-all font-mono text-ui-xs">{dataset}</span> : null}
                </div>
              </div>
            </>
          ) : null}
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Local ranks
            <Input value={localRanks} aria-label="Local ranks" className="w-24" inputMode="numeric" disabled={running} onChange={(event) => setLocalRanks(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Remote hosts (ssh, separated by spaces or commas)
            <Input value={hosts} aria-label="Remote hosts" className="w-72" placeholder="user@host" disabled={running} onChange={(event) => setHosts(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Steps
            <Input value={steps} aria-label="Distributed steps" className="w-24" inputMode="numeric" disabled={running} onChange={(event) => setSteps(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Learning rate
            <Input value={learningRate} aria-label="Distributed learning rate" className="w-28" inputMode="decimal" disabled={running} onChange={(event) => setLearningRate(event.target.value)} />
          </label>
        </div>
        {hosts.trim() ? (
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Python on the remote hosts
              <Input value={remotePython} aria-label="Remote Python" className="w-72" placeholder="/opt/homebrew/bin/python3" disabled={running} onChange={(event) => setRemotePython(event.target.value)} />
            </label>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Rank module on the remote hosts
              <Input value={remoteScript} aria-label="Remote rank module" className="w-96" placeholder="/path/to/orvlet_distributed_rank_row1563.py" disabled={running} onChange={(event) => setRemoteScript(event.target.value)} />
            </label>
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive" data-testid="train-distributed-error">
            {error}
          </p>
        ) : null}
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" disabled={disabled || running} data-testid="train-distributed-run" onClick={() => void run()}>
            {running ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
            {running ? "Running…" : "Run distributed job"}
          </Button>
          {running ? (
            <Button type="button" size="sm" variant="outline" data-testid="train-distributed-cancel" onClick={() => void cancel()}>
              Cancel
            </Button>
          ) : null}
        </div>
        {runs.length > 0 ? (
          <ul className="space-y-2" data-testid="train-distributed-runs">
            {runs.slice(0, 5).map((item) => (
              <li key={item.jobId} className="space-y-1 rounded border border-border px-3 py-2 text-ui-sm" data-testid="train-distributed-run-row" data-status={item.status}>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={item.status === "completed" ? "secondary" : item.status === "running" ? "outline" : "destructive"}>{STATUS_LABELS[item.status]}</Badge>
                  <span className="font-mono text-ui-xs">{item.jobId}</span>
                  <span className="text-foreground-subtle">
                    {item.ranks.length} ranks ({item.ranks.filter((rank) => rank.route === "ssh").length} remote) · {item.workload === "sft-lora" ? `LoRA on ${item.modelId ?? "a model"}` : "self-check"} ·{" "}
                    {item.stepsApplied}/{item.steps} steps · loss {formatLoss(item.firstLoss)} → {formatLoss(item.lastLoss)} · {item.recoveries} recoveries
                  </span>
                </div>
                {item.reason && item.status !== "completed" ? <p className="text-ui-xs text-destructive">{item.reason}</p> : null}
                {item.finalParamsDigest ? <p className="break-all font-mono text-ui-xs text-foreground-subtle">Final parameters {item.finalParamsDigest}</p> : null}
                <details>
                  <summary className="cursor-pointer text-ui-xs text-foreground-subtle">Journal ({item.journal.length})</summary>
                  <ol className="mt-1 space-y-0.5 font-mono text-ui-xs text-foreground-subtle">
                    {item.journal.map((entry, index) => (
                      <li key={`${entry.at}-${index}`}>
                        epoch {entry.epoch} · {entry.kind}
                        {entry.rank !== null ? ` · rank ${entry.rank}` : ""}
                        {entry.step !== null ? ` · step ${entry.step}` : ""} · {entry.detail}
                      </li>
                    ))}
                  </ol>
                </details>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </SettingsGroupCard>
  );
}
