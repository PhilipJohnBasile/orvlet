/**
 * Controls and hardware plan of one run in Studio's Runs tab (specs/studio.md, S-3): Pause, Resume and Stop through the same requests the
 * Train tools use, Fork to start the same recipe again from as much of the run's settings as were kept, and the plan the run started
 * with (predicted peak memory and time) beside what it used so far.
 */
import { useState } from "react";
import { isTrainingJobActive, type TrainingJob, type TrainingRequest, type TrainingResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { formatBytes } from "@/settings/model-library/modelLibraryShared.js";
import { recipeForJob } from "./studioRecipes.js";

const seconds = (value: number) => (value < 90 ? `${Math.round(value)} s` : `${Math.round(value / 60)} min`);

export function StudioRunControls({ job, call, onFork }: { job: TrainingJob; call: (request: TrainingRequest) => Promise<TrainingResult>; onFork?: (job: TrainingJob) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = async (op: "pause" | "resume" | "stop") => {
    setBusy(true);
    setError(null);
    try { await call({ op, jobId: job.id }); } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); } finally { setBusy(false); }
  };
  const resumable = (job.kind === "train" || job.kind === "vlm") && ["paused", "interrupted", "failed", "stopped"].includes(job.state);
  const plan = job.plan;
  return (
    <div className="flex w-full flex-wrap items-center gap-2 text-ui-xs text-foreground-subtle" data-testid="studio-run-controls" data-state={job.state}>
      {plan ? <span data-testid="studio-run-plan">Plan: about {formatBytes(plan.predictedPeakBytes)} and {seconds(plan.predictedTotalSeconds)}{job.peakMemoryBytes ? `; used up to ${formatBytes(job.peakMemoryBytes)} so far` : ""}.</span> : null}
      {job.kind === "train" && job.state === "running" ? <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="studio-run-pause" onClick={() => void act("pause")}>Pause</Button> : null}
      {resumable ? <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="studio-run-resume" onClick={() => void act("resume")}>Resume</Button> : null}
      {isTrainingJobActive(job) && job.state !== "stopping" ? <Button type="button" size="sm" variant="ghost" disabled={busy} data-testid="studio-run-stop" onClick={() => void act("stop")}>Stop</Button> : null}
      {onFork && recipeForJob(job) ? <Button type="button" size="sm" variant="ghost" disabled={busy || isTrainingJobActive(job)} data-testid="studio-run-fork" onClick={() => onFork(job)}>Fork</Button> : null}
      {error ? <span role="alert" className="text-destructive">{error}</span> : null}
    </div>
  );
}
