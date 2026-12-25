/**
 * Train → Jobs (specs/train-and-export.md): live loss and progress with Pause, Resume and Stop for
 * fine-tunes, and the steps of fuse, GGUF export and environment jobs.
 */
import { useState } from "react";
import { FolderOpenIcon, Loader2Icon } from "lucide-react";
import { isTrainingJobActive, trainingResumeLabel, type ResearchPaperLinkIndexEntry, type TrainingJob } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Progress } from "@/components/ui/progress.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { JOB_KIND_LABELS, JOB_STATE_LABELS, jobEarlyStopLine, jobMemoryProfileLines, jobPercent, jobProgressText, jobTrainingModeLine, lossPath } from "./trainShared.js";
import { gradientNormPath } from "./gradientNormPath.js";
import type { TrainCall } from "./trainCall.js";
import { LinkedPapersLine } from "./researchPaperLinks.js";

const CHART_WIDTH = 240;
const CHART_HEIGHT = 48;

function LossChart({ job }: { job: TrainingJob }) {
  const train = job.trainLoss ?? [];
  const valid = job.validLoss ?? [];
  if (train.length < 2) return null;
  const all = [...train, ...valid].map((point) => point.loss);
  const bounds = { min: Math.min(...all), max: Math.max(...all), last: job.iterations ?? train.at(-1)!.iteration };
  return (
    <div className="shrink-0 space-y-1">
      <div className="flex items-center gap-2 text-ui-xs text-foreground-subtle" data-testid="train-loss-legend">
        <span>Loss</span>
        <span className="flex items-center gap-1">
          <svg width={16} height={4} aria-hidden="true"><line x1={0} y1={2} x2={16} y2={2} stroke="currentColor" strokeWidth={1.5} className="text-foreground" /></svg>
          training
        </span>
        {valid.length >= 1 ? (
          <span className="flex items-center gap-1">
            <svg width={16} height={4} aria-hidden="true"><line x1={0} y1={2} x2={16} y2={2} stroke="currentColor" strokeWidth={1.5} strokeDasharray="4 3" className="text-foreground-subtle" /></svg>
            held-out
          </span>
        ) : null}
      </div>
      <svg
        width={CHART_WIDTH}
        height={CHART_HEIGHT}
        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        role="img"
        aria-label={`${job.hyperparameters?.method === "dpo" ? "DPO" : job.hyperparameters?.method === "grpo" ? "GRPO" : "Training"} loss from ${train[0]!.loss.toFixed(2)} to ${train.at(-1)!.loss.toFixed(2)}${valid.length ? `; held-out loss from ${valid[0]!.loss.toFixed(2)} to ${valid.at(-1)!.loss.toFixed(2)}` : ""}`}
        className="shrink-0 rounded border border-border"
        data-testid="train-loss-chart"
      >
        <polyline points={lossPath(train, CHART_WIDTH, CHART_HEIGHT, bounds)} fill="none" stroke="currentColor" strokeWidth={1.5} className="text-foreground" />
        {valid.length >= 2 ? (
          <polyline points={lossPath(valid, CHART_WIDTH, CHART_HEIGHT, bounds)} fill="none" stroke="currentColor" strokeWidth={1.5} strokeDasharray="4 3" className="text-foreground-subtle" />
        ) : null}
        {(job.stopReason === "earlyStop" || job.stopReason === "bestRestored") && job.bestIteration !== undefined ? (
          <line
            x1={((job.bestIteration - train[0]!.iteration) / Math.max(1, bounds.last - train[0]!.iteration)) * CHART_WIDTH}
            x2={((job.bestIteration - train[0]!.iteration) / Math.max(1, bounds.last - train[0]!.iteration)) * CHART_WIDTH}
            y1={0}
            y2={CHART_HEIGHT}
            stroke="currentColor"
            strokeWidth={1}
            className="text-primary"
            data-testid="train-loss-best-marker"
          />
        ) : null}
      </svg>
      {job.stopReason === "bestRestored" ? (
        <div className="text-ui-xs text-foreground-subtle" data-testid="train-best-restored-reason">
          Held-out loss bottomed out at iteration {job.bestIteration ?? "?"}; the saved adapter is that checkpoint, not the last one.
        </div>
      ) : null}
      {job.stopReason === "earlyStop" ? (
        <div className="text-ui-xs text-foreground-subtle" data-testid="train-early-stop-reason">
          Stopped early: held-out loss stopped improving. Kept the evaluation at iteration {job.bestIteration ?? "?"}.
        </div>
      ) : null}
    </div>
  );
}

function GradientNormChart({ job }: { job: TrainingJob }) {
  const points = job.gradientNorm ?? [];
  if (points.length < 2) return null;
  const first = points[0]!.value;
  const last = points.at(-1)!.value;
  return (
    <div className="shrink-0 space-y-1">
      <div className="text-ui-xs text-foreground-subtle">Gradient norm</div>
      <svg
        width={CHART_WIDTH}
        height={CHART_HEIGHT}
        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        role="img"
        aria-label={`Gradient norm from ${first.toFixed(2)} to ${last.toFixed(2)}`}
        className="rounded border border-border"
        data-testid="train-gradient-norm-chart"
      >
        <polyline
          points={gradientNormPath(points, CHART_WIDTH, CHART_HEIGHT, { last: job.iterations ?? points.at(-1)!.iteration })}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          className="text-primary"
        />
      </svg>
    </div>
  );
}

const pct = (value: number | null) => (value === null ? "–" : `${Math.round(value * 100)}%`);

/** Independent evaluation of a vision-language adapter: raw counts first, then the verdict (row 1557). */
function VisionLanguageEvaluation({ evaluation }: { evaluation: NonNullable<TrainingJob["visionLanguage"]> }) {
  const { base, adapter } = evaluation;
  return (
    <div className="space-y-0.5 text-ui-xs text-foreground-subtle" data-testid="train-vlm-evaluation" data-passed={evaluation.passed}>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={evaluation.passed ? "secondary" : "destructive"}>{evaluation.passed ? "Evaluation passed" : "Evaluation not passed"}</Badge>
        <span>{evaluation.modelType} · {evaluation.completedIterations} of {evaluation.requestedIterations} iterations · held-out records only</span>
      </div>
      <div>
        Image answers correct: base {base.imageCorrect}/{base.imageExamples} ({pct(base.imageAccuracy)}) → adapter {adapter.imageCorrect}/{adapter.imageExamples} ({pct(adapter.imageAccuracy)}) · with a
        different image: {adapter.controlCorrect}/{adapter.controlExamples} ({pct(adapter.controlAccuracy)})
      </div>
      <div>
        Text answers correct: base {base.textCorrect}/{base.textExamples} → adapter {adapter.textCorrect}/{adapter.textExamples} · text loss {base.textMeanNll?.toFixed(3) ?? "–"} → {adapter.textMeanNll?.toFixed(3) ?? "–"}
      </div>
    </div>
  );
}

function VisionLanguageGrpoEvaluation({ evaluation }: { evaluation: NonNullable<TrainingJob["visionLanguageGrpo"]> }) {
  const { base, adapter } = evaluation;
  return (
    <div className="space-y-0.5 text-ui-xs text-foreground-subtle" data-testid="train-vlm-grpo-evaluation" data-passed={evaluation.passed}>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={evaluation.passed ? "secondary" : "destructive"}>{evaluation.passed ? "Evaluation passed" : "Evaluation not passed"}</Badge>
        <span>
          GRPO · {evaluation.modelType} · {evaluation.completedIterations} of {evaluation.requestedIterations} iterations · {evaluation.appliedUpdates ?? 0} updates ·
          held-out questions only
        </span>
      </div>
      <div>
        Held-out reward: base {base.rewardSum}/{base.examples} ({pct(base.meanReward)}) → adapter {adapter.rewardSum}/{adapter.examples} ({pct(adapter.meanReward)})
      </div>
      <div>
        Image question after reload: “{evaluation.chatAnswer}” ({evaluation.chatCorrect ? "correct" : "not the expected answer"})
      </div>
    </div>
  );
}

function JobRow({ job, call, onReveal, researchLinks }: { job: TrainingJob; call: TrainCall; onReveal: (path: string) => void; researchLinks?: readonly ResearchPaperLinkIndexEntry[] }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const percent = jobPercent(job);
  const profileLines = jobMemoryProfileLines(job);
  const resumeLabel = trainingResumeLabel(job);
  const active = isTrainingJobActive(job);
  const act = async (op: "pause" | "resume" | "stop" | "removeJob") => {
    setBusy(true);
    setError(null);
    try {
      await call({ op, jobId: job.id });
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : String(actionError));
    } finally {
      setBusy(false);
    }
  };
  const resumable = (job.kind === "train" || job.kind === "vlm") && ["paused", "interrupted", "failed", "stopped"].includes(job.state);
  return (
    <div className="border-t border-border px-4 py-3 first:border-t-0" data-testid="train-job" data-job-id={job.id} data-state={job.state}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-ui-sm font-medium text-foreground">{job.name}</span>
            <Badge variant="outline">{JOB_KIND_LABELS[job.kind]}</Badge>
            <Badge variant={job.state === "failed" ? "destructive" : "secondary"} data-testid="train-job-state">
              {JOB_STATE_LABELS[job.state]}
            </Badge>
            {job.quantization ? <Badge variant="outline">{job.quantization}</Badge> : null}
          </div>
          {job.baseModel ? <div className="truncate font-mono text-ui-xs text-foreground-subtle">{job.baseModel}</div> : null}
          <LinkedPapersLine links={researchLinks} targetKind="training-job" targetId={job.id} />
          <div className="text-ui-sm text-foreground-subtle" data-testid="train-job-progress">
            {jobProgressText(job)}
          </div>
          {percent !== undefined && job.state !== "completed" ? <Progress value={percent} aria-label={`${job.name} progress`} className="h-1.5" /> : null}
          {job.dataset ? (
            <div className="text-ui-xs text-foreground-subtle">
              {job.dataset.trainExamples} training and {job.dataset.validExamples} validation examples · {job.dataset.trainTokens.toLocaleString("en-US")} training tokens
              (counted with the model's tokenizer) · longest {job.dataset.longestExampleTokens}
              {job.dataset.truncatedExamples > 0 ? ` · ${job.dataset.truncatedExamples} longer than the maximum sequence length are cut` : ""}
              {job.dataset.validExamples === 0 ? " · too few examples for validation" : ""}
            </div>
          ) : null}
          {jobTrainingModeLine(job) ? (
            <div className="text-ui-xs text-foreground-subtle" data-testid="train-job-mode">
              {jobTrainingModeLine(job)}
            </div>
          ) : null}
          {profileLines.length ? (
            <ul className="text-ui-xs text-foreground-subtle" data-testid="train-job-memory-profile" aria-label={`${job.name} memory profile`}>
              {profileLines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          ) : null}
          {jobEarlyStopLine(job) ? (
            <div className="flex flex-wrap items-center gap-1.5 text-ui-xs text-foreground-subtle" data-testid="train-job-stop-reason" data-stop-reason={job.stopReason ?? "none"}>
              {job.stopReason === "validationNoImprovement" ? <Badge variant="outline">Stopped early</Badge> : null}
              <span>{jobEarlyStopLine(job)}</span>
            </div>
          ) : null}
          {job.visionLanguage ? <VisionLanguageEvaluation evaluation={job.visionLanguage} /> : null}
          {job.visionLanguageGrpo ? <VisionLanguageGrpoEvaluation evaluation={job.visionLanguageGrpo} /> : null}
          {job.detail ? <p className={job.state === "failed" ? "text-ui-sm text-destructive" : "text-ui-xs text-foreground-subtle"}>{job.detail}</p> : null}
          {resumeLabel ? (
            <p className="text-ui-xs text-foreground-subtle" data-testid="train-job-resume-mode" data-resume-mode={resumeLabel.mode}>
              {resumeLabel.text}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {error}
            </p>
          ) : null}
        </div>
        {job.hyperparameters?.method === "dpo" ? <p className="text-ui-xs text-foreground-subtle">DPO loss</p> : null}
        {job.hyperparameters?.method === "grpo" ? <p className="text-ui-xs text-foreground-subtle" data-testid="train-grpo-reward">Mean exact-answer reward; train {job.trainReward?.toFixed(3) ?? "—"} · validation {job.validReward?.toFixed(3) ?? "—"}{job.skippedBatches ? ` · ${job.skippedBatches} ${job.skippedBatches === 1 ? "batch" : "batches"} skipped (every answer scored the same, no update)` : ""}</p> : null}
        <LossChart job={job} />
        <GradientNormChart job={job} />
        <div className="flex flex-wrap items-center justify-end gap-2">
          {busy ? <Loader2Icon className="size-4 animate-spin text-foreground-subtle" aria-hidden="true" /> : null}
          {job.kind === "train" && job.state === "running" ? (
            <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="train-job-pause" onClick={() => void act("pause")}>
              Pause
            </Button>
          ) : null}
          {resumable ? (
            <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="train-job-resume" onClick={() => void act("resume")}>
              Resume
            </Button>
          ) : null}
          {active && job.state !== "stopping" ? (
            <Button type="button" size="sm" variant="ghost" disabled={busy} data-testid="train-job-stop" onClick={() => void act("stop")}>
              Stop
            </Button>
          ) : null}
          {job.outputPath ? (
            <Button type="button" size="sm" variant="ghost" aria-label={`Show ${job.name} in Finder`} onClick={() => onReveal(job.outputPath!)}>
              <FolderOpenIcon aria-hidden="true" />
            </Button>
          ) : null}
          {!active ? (
            <Button type="button" size="sm" variant="ghost" disabled={busy} title="Remove from this list (a finished adapter or model stays)" onClick={() => void act("removeJob")}>
              Remove
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function TrainJobsCard({ jobs, call, onReveal, researchLinks }: { jobs: readonly TrainingJob[]; call: TrainCall; onReveal: (path: string) => void; researchLinks?: readonly ResearchPaperLinkIndexEntry[] }) {
  return (
    <div className="space-y-2">
      <div className="text-ui-sm font-medium text-foreground">Jobs</div>
      <SettingsGroupCard>
        {jobs.map((job) => (
          <JobRow key={job.id} job={job} call={call} onReveal={onReveal} researchLinks={researchLinks} />
        ))}
      </SettingsGroupCard>
    </div>
  );
}
