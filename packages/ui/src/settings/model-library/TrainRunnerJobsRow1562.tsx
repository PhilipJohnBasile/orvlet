/**
 * Train → Runner training jobs (specs/runner-training-jobs-row-1562.md): train a Library model on a
 * runner environment the user configured (an SSH host they own), after approving the exact upload.
 * The runner enforces the wall-clock and CPU limits; outputs are imported only after their SHA-256
 * match the runner's manifest. Everything goes through Main (`trainAndExport`).
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import type { OrvletEngineModel } from "@orvlet/shared";
import {
  RUNNER_TRAINING_RETENTION_LABELS,
  isRunnerTrainingFollowed,
  isRunnerTrainingTerminal,
  presetHyperparameters,
  type RunnerTrainingJob,
  type RunnerTrainingRetention,
  type RunnerTrainingReview,
  type RunnerTrainingView,
} from "@orvlet/shared/train-and-export";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import type { TrainCall } from "./trainCall.js";
import { EvaluationLine, ImageWorkloadFields, useImageWorkload } from "./TrainRunnerImageWorkloadRow1559.js";

const STATE_LABELS: Record<RunnerTrainingJob["state"], string> = {
  submitting: "Sending to the runner",
  "submission-unconfirmed": "Start not confirmed",
  running: "Running on the runner",
  cancelling: "Cancelling",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
  "timed-out": "Stopped at the time limit",
  "cpu-limit": "Stopped at the CPU limit",
  lost: "Lost on the runner",
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

function AdmitForm({ job, disabled, onAdmit }: { job: RunnerTrainingJob; disabled: boolean; onAdmit: (adapterId: string, name: string) => void }) {
  const [adapterId, setAdapterId] = useState("");
  const [name, setName] = useState("");
  const valid = /^[a-z0-9][a-z0-9-]{0,63}$/u.test(adapterId) && /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/u.test(name);
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid={`runner-admit-${job.id}`}>
      <Input aria-label="Adapter ID" placeholder="adapter-id" value={adapterId} onChange={(event) => setAdapterId(event.target.value)} className="w-48" />
      <Input aria-label="Adapter name" placeholder="Name" value={name} onChange={(event) => setName(event.target.value)} className="w-48" />
      <Button size="sm" disabled={disabled || !valid} onClick={() => onAdmit(adapterId, name)}>
        Add to adapter Library
      </Button>
    </div>
  );
}

export function TrainRunnerJobsRow1562({ call, models, disabled }: { call: TrainCall; models: readonly OrvletEngineModel[]; disabled: boolean }) {
  const platform = usePlatform();
  const chat = models.filter((model) => model.kind === "chat" && (model.format === "mlx" || model.format === "safetensors"));
  const [view, setView] = useState<RunnerTrainingView>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [environment, setEnvironment] = useState("");
  const [workloadKind, setWorkloadKind] = useState<"sft-lora" | "diffusion-lora">("sft-lora");
  const [model, setModel] = useState("");
  const [dataset, setDataset] = useState<string | null>(null);
  const image = useImageWorkload();
  const [iterations, setIterations] = useState("100");
  const [rank, setRank] = useState("8");
  const [learningRate, setLearningRate] = useState("0.0002");
  const [review, setReview] = useState<RunnerTrainingReview>();
  const [confirmIdentity, setConfirmIdentity] = useState("");
  const [approve, setApprove] = useState(false);
  const [maxMinutes, setMaxMinutes] = useState("60");
  const [maxCpuMinutes, setMaxCpuMinutes] = useState("");
  const [retention, setRetention] = useState<RunnerTrainingRetention>("keep-on-runner");

  const refresh = useCallback(async () => {
    const result = await call({ op: "listRunnerTraining" });
    if (result.runnerTraining) setView(result.runnerTraining);
  }, [call]);
  useEffect(() => {
    void refresh().catch((loadError: unknown) => setError(errorText(loadError)));
  }, [refresh]);
  const anyFollowed = view?.jobs.some((job) => isRunnerTrainingFollowed(job.state)) ?? false;
  useEffect(() => {
    if (!anyFollowed) return undefined;
    const timer = setInterval(() => void refresh().catch(() => undefined), 5_000);
    return () => clearInterval(timer);
  }, [anyFollowed, refresh]);

  const run = async (name: string, work: () => Promise<void>) => {
    setBusy(name);
    setError(undefined);
    setNotice(undefined);
    try {
      await work();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(undefined);
    }
  };
  const send = async (request: Parameters<TrainCall>[0]) => {
    const result = await call(request);
    if (!result.ok) throw new Error(result.error ?? "The request failed.");
    if (result.runnerTraining) setView(result.runnerTraining);
    if (result.runnerTrainingMessage) setNotice(result.runnerTrainingMessage);
    return result;
  };

  if (view && view.environments.length === 0 && view.jobs.length === 0) {
    return (
      <SettingsGroupCard>
        <div className="space-y-1 p-3" data-testid="runner-training-jobs">
          <div className="text-ui-sm font-medium">Runner training jobs</div>
          <p className="text-ui-xs text-foreground-subtle">
            Add a runner environment (an SSH host you own) in Settings → Environments or with <span className="font-mono">orvlet env add</span> to train on it.
            {view.environmentsError ? ` ${view.environmentsError}` : ""}
          </p>
        </div>
      </SettingsGroupCard>
    );
  }

  const lock = disabled || busy !== undefined;
  const chosen = view?.environments.find((item) => item.name === environment);
  const hyperparameters = () => ({ ...presetHyperparameters("quick"), iterations: Number(iterations), rank: Number(rank), learningRate: Number(learningRate), saveEvery: Math.max(1, Number(iterations)), stepsPerEval: Math.max(1, Number(iterations)) });
  const canReview = workloadKind === "diffusion-lora"
    ? Boolean(chosen && image.ready)
    : Boolean(chosen && model && dataset && Number.isInteger(Number(iterations)) && Number(iterations) >= 1 && Number.isInteger(Number(rank)) && Number(learningRate) > 0);
  const reviewUpload = () =>
    run("review", async () => {
      const workload = workloadKind === "diffusion-lora" ? image.workload() : { kind: "sft-lora" as const, model, datasetPath: dataset ?? "", hyperparameters: hyperparameters() };
      const result = await send({ op: "reviewRunnerTrainingUpload", environment, workload });
      const newest = result.runnerTraining?.reviews[0];
      if (!newest) throw new Error("Main returned no upload review.");
      setReview(newest);
      setApprove(false);
      setConfirmIdentity("");
    });
  const minutes = Number(maxMinutes);
  const cpu = maxCpuMinutes.trim() ? Number(maxCpuMinutes) : undefined;
  const canSubmit = Boolean(review && approve && confirmIdentity.trim() === review.identity && Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440 && (cpu === undefined || (Number.isInteger(cpu) && cpu >= 1)));
  const submit = () =>
    run("submit", async () => {
      if (!review) return;
      await send({ op: "submitRunnerTrainingJob", reviewId: review.id, uploadSHA256: review.uploadSHA256, confirmIdentity: confirmIdentity.trim(), approveUpload: true, budget: { maxMinutes: minutes, ...(cpu !== undefined ? { maxCpuMinutes: cpu } : {}) }, retention });
      setReview(undefined);
      setApprove(false);
      setNotice("Sent. The runner verified the files and started the job.");
    });
  const act = (op: "refreshRunnerTrainingJob" | "cancelRunnerTrainingJob" | "importRunnerTrainingOutputs" | "removeRunnerTrainingRemote" | "evaluateRunnerTrainingAdapter", jobId: string) => run(op, async () => { await send({ op, jobId }); });

  return (
    <SettingsGroupCard>
      <div className="space-y-4 p-3" data-testid="runner-training-jobs">
        <div className="text-ui-sm font-medium">Runner training jobs</div>
        <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
          Train a LoRA adapter on a machine you own, reached over SSH with its pinned host key. Nothing is sent until you approve the exact files and the runner identity.
          The runner's own Python (with mlx-lm) runs Orvlet's train worker; outputs are kept only after every SHA-256 matches the runner's manifest.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Select value={environment} onValueChange={(value) => { setEnvironment(value); setReview(undefined); }}>
            <SelectTrigger className="w-72" aria-label="Runner" data-testid="runner-training-environment">
              <SelectValue placeholder="Runner" />
            </SelectTrigger>
            <SelectContent>
              {(view?.environments ?? []).map((item) => (
                <SelectItem key={item.name} value={item.name}>
                  {item.name} ({item.identity})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={workloadKind} onValueChange={(value) => { setWorkloadKind(value as typeof workloadKind); setReview(undefined); }}>
            <SelectTrigger className="w-64" aria-label="What to train" data-testid="runner-training-workload">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="sft-lora">Language model LoRA (SFT)</SelectItem>
              <SelectItem value="diffusion-lora">FLUX.2 Klein image adapter</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {workloadKind === "diffusion-lora" ? <ImageWorkloadFields state={image} disabled={lock} onChange={() => setReview(undefined)} /> : null}
        <div className={workloadKind === "diffusion-lora" ? "hidden" : "flex flex-wrap items-center gap-2"}>
          <Select value={model} onValueChange={(value) => { setModel(value); setReview(undefined); }}>
            <SelectTrigger className="w-64" aria-label="Model" data-testid="runner-training-model">
              <SelectValue placeholder="Model" />
            </SelectTrigger>
            <SelectContent>
              {chat.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button type="button" size="sm" variant="outline" disabled={lock} data-testid="runner-training-dataset" onClick={() => void platform.selectFile().then((path) => { if (path) { setDataset(path); setReview(undefined); } })}>
            Dataset (.jsonl)
          </Button>
          <span className="truncate font-mono text-ui-xs text-foreground-subtle">{dataset ?? "None"}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {workloadKind === "sft-lora" ? (
            <>
              <Input aria-label="Iterations" value={iterations} onChange={(event) => setIterations(event.target.value)} className="w-24" inputMode="numeric" />
              <Input aria-label="LoRA rank" value={rank} onChange={(event) => setRank(event.target.value)} className="w-20" inputMode="numeric" />
              <Input aria-label="Learning rate" value={learningRate} onChange={(event) => setLearningRate(event.target.value)} className="w-28" inputMode="decimal" />
            </>
          ) : null}
          <Button size="sm" variant="outline" disabled={lock || !canReview} data-testid="runner-training-review" onClick={() => void reviewUpload()}>
            Review upload
          </Button>
          {chosen ? <span className="text-ui-xs text-foreground-subtle">Runner Python: <span className="font-mono">{chosen.python}</span></span> : null}
        </div>

        {review ? (
          <div className="space-y-2 rounded border border-border p-3" data-testid="runner-training-approval">
            <div className="text-ui-sm font-medium">Review upload</div>
            <p className="text-ui-xs">
              {review.files.length} files, {mib(review.totalBytes)}, to <span className="font-mono">{review.identity}</span> · {review.trainExamples} training and {review.validExamples} validation examples
            </p>
            <p className="break-all font-mono text-ui-xs">Upload digest {review.uploadSHA256}</p>
            <details className="text-ui-xs">
              <summary>Files</summary>
              <ul className="mt-1 max-h-48 space-y-0.5 overflow-auto font-mono">
                {review.files.map((file) => (
                  <li key={file.name}>
                    {file.name} · {file.bytes.toLocaleString("en-US")} bytes · {file.sha256.slice(0, 16)}…
                  </li>
                ))}
              </ul>
            </details>
            <div className="flex flex-wrap items-center gap-2">
              <Input aria-label="Wall-clock limit (minutes)" value={maxMinutes} onChange={(event) => setMaxMinutes(event.target.value)} className="w-28" inputMode="numeric" />
              <Input aria-label="CPU-time limit (minutes, optional)" placeholder="CPU minutes (optional)" value={maxCpuMinutes} onChange={(event) => setMaxCpuMinutes(event.target.value)} className="w-44" inputMode="numeric" />
              <Select value={retention} onValueChange={(value) => setRetention(value as RunnerTrainingRetention)}>
                <SelectTrigger className="w-[30rem]" aria-label="Runner copy">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(RUNNER_TRAINING_RETENTION_LABELS) as RunnerTrainingRetention[]).map((key) => (
                    <SelectItem key={key} value={key}>
                      {RUNNER_TRAINING_RETENTION_LABELS[key]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Input aria-label="Type the runner identity to approve" placeholder={review.identity} value={confirmIdentity} onChange={(event) => setConfirmIdentity(event.target.value)} className="w-[30rem] font-mono" data-testid="runner-training-confirm" />
            <label className="flex items-center gap-2 text-ui-xs">
              <input type="checkbox" aria-label="Approve upload" checked={approve} disabled={lock} onChange={(event) => setApprove(event.target.checked)} />
              I approve sending exactly these files to {review.identity}.
            </label>
            <Button size="sm" disabled={lock || !canSubmit} data-testid="runner-training-submit" onClick={() => void submit()}>
              {busy === "submit" ? "Sending…" : "Send and start"}
            </Button>
          </div>
        ) : null}

        {view && view.jobs.length > 0 ? (
          <div className="space-y-2">
            {view.jobs.map((entry) => (
              <article key={entry.id} className="space-y-1 rounded border border-border p-3" data-testid={`runner-job-${entry.id}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-ui-sm font-medium">{entry.modelId}</span>
                  <Badge variant={entry.state === "succeeded" ? "secondary" : entry.state === "failed" || entry.state === "lost" ? "destructive" : "outline"} data-testid="runner-job-state">
                    {STATE_LABELS[entry.state]}
                  </Badge>
                  {isRunnerTrainingFollowed(entry.state) ? <Loader2Icon className="size-3 animate-spin" aria-hidden /> : null}
                </div>
                <p className="text-ui-xs text-foreground-subtle">
                  {entry.identity} · job {entry.remoteId} · {entry.datasetName} · limit {entry.budget.maxMinutes} min{entry.budget.maxCpuMinutes ? `, ${entry.budget.maxCpuMinutes} CPU min` : ""}
                  {entry.remote?.wallSeconds !== undefined ? ` · ran ${entry.remote.wallSeconds} s (CPU ${entry.remote.cpuSeconds ?? "?"} s)` : ""}
                </p>
                {entry.progress ? (
                  <p className="text-ui-xs" data-testid="runner-job-progress">
                    Iteration {entry.progress.iteration ?? 0}{entry.progress.iterations ? ` of ${entry.progress.iterations}` : ""}
                    {typeof entry.progress.trainLoss === "number" ? ` · train loss ${entry.progress.trainLoss.toFixed(3)}` : ""}
                    {entry.progress.validLoss !== undefined ? ` · validation loss ${entry.progress.validLoss.toFixed(3)}` : ""}
                  </p>
                ) : null}
                {entry.error ? <p className="text-ui-xs text-destructive">{entry.error}</p> : null}
                {entry.imported ? (
                  <p className="break-all text-ui-xs" data-testid="runner-job-imported">
                    Imported {entry.imported.files.length} verified files · adapter SHA-256 <span className="font-mono">{entry.imported.adapterSHA256}</span>
                  </p>
                ) : null}
                {entry.evaluation ? <EvaluationLine evaluation={entry.evaluation} /> : null}
                {entry.remoteRemovedAt ? <p className="text-ui-xs text-foreground-subtle">The runner's copy was removed.</p> : null}
                <div className="flex flex-wrap gap-2">
                  {!isRunnerTrainingTerminal(entry.state) ? <Button size="sm" variant="outline" disabled={lock} onClick={() => void act("refreshRunnerTrainingJob", entry.id)}>Refresh</Button> : null}
                  {!isRunnerTrainingTerminal(entry.state) && entry.state !== "submitting" ? <Button size="sm" variant="outline" disabled={lock || entry.state === "cancelling"} onClick={() => void act("cancelRunnerTrainingJob", entry.id)}>Cancel</Button> : null}
                  {entry.state === "succeeded" && !entry.imported && !entry.remoteRemovedAt ? <Button size="sm" disabled={lock} data-testid="runner-job-import" onClick={() => void act("importRunnerTrainingOutputs", entry.id)}>Import outputs</Button> : null}
                  {entry.imported && entry.workload.kind === "diffusion-lora" ? (
                    <Button size="sm" disabled={lock} data-testid="runner-job-evaluate" onClick={() => void act("evaluateRunnerTrainingAdapter", entry.id)}>
                      {entry.evaluation ? "Evaluate again on this Mac" : "Evaluate on this Mac"}
                    </Button>
                  ) : null}
                  {entry.imported && entry.workload.kind === "sft-lora" && !entry.admittedAdapterId ? <AdmitForm job={entry} disabled={lock} onAdmit={(adapterId, name) => void run("admit", async () => { await send({ op: "admitRunnerTrainingAdapter", jobId: entry.id, adapterId, name, approveAdmission: true }); })} /> : null}
                  {entry.admittedAdapterId ? <p className="text-ui-xs">In the adapter Library as <span className="font-mono">{entry.admittedAdapterId}</span>.</p> : null}
                  {isRunnerTrainingTerminal(entry.state) && !entry.remoteRemovedAt ? <Button size="sm" variant="outline" disabled={lock} onClick={() => void act("removeRunnerTrainingRemote", entry.id)}>Remove from runner</Button> : null}
                </div>
                <details className="text-ui-xs text-foreground-subtle">
                  <summary>History ({entry.events.length})</summary>
                  <ul className="mt-1 space-y-0.5">
                    {entry.events.map((event, index) => (
                      <li key={`${event.at}-${index}`}>
                        {new Date(event.at).toLocaleString("en-US")} · {event.message}
                      </li>
                    ))}
                  </ul>
                </details>
              </article>
            ))}
          </div>
        ) : null}
        {notice ? <p role="status" className="text-ui-xs text-success">{notice}</p> : null}
        {error ? <p role="alert" className="text-ui-xs text-destructive" data-testid="runner-training-error">{error}</p> : null}
      </div>
    </SettingsGroupCard>
  );
}
