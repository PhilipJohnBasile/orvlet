/**
 * Model library → Engine: the running fine-tune's live GPU utilization (specs/train-and-export.md,
 * "Memory profiler", row 1108). Fine-tunes run in the Python add-on, not in the Orvlet Engine, so the
 * Engine's own utilization timeline (row 1289) does not cover them. This card reads Main's training
 * state, whose running fine-tune carries Main's in-memory `Device Utilization %` sample, and shows it
 * next to the job's memory now and peak. It reads every 2 s while a fine-tune runs (every 5 s
 * otherwise), only while the Engine tab is shown and the window is visible; it never starts a job.
 */
import { useCallback, useEffect, useState } from "react";
import type { TrainingJob, TrainingStateView } from "@orvlet/shared";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { formatBytes } from "./modelLibraryShared.js";

export const FINE_TUNE_GPU_ACTIVE_INTERVAL_MS = 2_000;
export const FINE_TUNE_GPU_IDLE_INTERVAL_MS = 5_000;

export interface FineTuneGpuReadout {
  /** The running fine-tune, if any. */
  job?: TrainingJob;
  /** "37%" or a plain reason when no figure is shown. */
  value: string;
  detail: string;
}

/** What the card shows for Main's current jobs. Only a running `train` job has a GPU figure. */
export function fineTuneGpuReadout(jobs: readonly TrainingJob[] | undefined): FineTuneGpuReadout {
  const job = jobs?.find((item) => item.kind === "train" && item.state === "running");
  if (!job) return { value: "No fine-tune running", detail: "Start one in Train; its GPU utilization appears here and on the job." };
  const memory = [
    job.activeMemoryBytes ? `memory ${formatBytes(job.activeMemoryBytes)} now` : undefined,
    job.peakMemoryBytes ? `peak ${formatBytes(job.peakMemoryBytes)}` : undefined,
    job.iteration !== undefined && job.iterations ? `iteration ${job.iteration} of ${job.iterations}` : undefined,
  ].filter(Boolean).join(" · ");
  const name = job.name;
  if (job.gpuUtilization === undefined) {
    return { job, value: "Waiting for a GPU reading", detail: [name, memory].filter(Boolean).join(" · ") };
  }
  return { job, value: `${Math.round(job.gpuUtilization)}%`, detail: [name, memory].filter(Boolean).join(" · ") };
}

export function EngineFineTuneGpuPanel({ readout, error }: { readout: FineTuneGpuReadout; error?: string }) {
  return (
    <SettingsGroupCard>
      <div className="space-y-1 px-4 py-3" data-testid="engine-fine-tune-gpu" data-running={readout.job ? "true" : "false"}>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-ui-base font-medium text-foreground">Fine-tune GPU utilization</span>
          <span className="text-ui-lg font-medium text-foreground" data-testid="engine-fine-tune-gpu-value">
            {readout.value}
          </span>
        </div>
        <p className="text-ui-sm text-foreground-subtle" data-testid="engine-fine-tune-gpu-detail">
          {readout.detail}
        </p>
        {error ? (
          <p className="text-ui-xs text-destructive" role="alert">
            {error}
          </p>
        ) : null}
        <p className="text-ui-xs text-foreground-subtle">
          Whole-GPU Device Utilization % from IOKit's accelerator statistics (best effort, all processes),
          sampled by Orvlet every 5 s while a fine-tune runs. It is never saved.
        </p>
      </div>
    </SettingsGroupCard>
  );
}

export function EngineFineTuneGpuCard({ active, visible }: { active: boolean; visible: boolean }) {
  const platform = usePlatform();
  const [jobs, setJobs] = useState<readonly TrainingJob[]>();
  const [error, setError] = useState<string>();
  const trainAndExport = platform.trainAndExport;

  const read = useCallback(async () => {
    if (!trainAndExport) return;
    try {
      const result = await trainAndExport({ op: "state" });
      const state: TrainingStateView | undefined = result.state;
      setJobs(state?.jobs ?? []);
      setError(result.ok ? undefined : (result.error ?? "Reading the training state failed."));
    } catch (readError) {
      logger.warn("[ModelLibrary] Reading the training state for the Engine monitor failed", readError);
      setError(readError instanceof Error ? readError.message : String(readError));
    }
  }, [trainAndExport]);

  const running = jobs?.some((job) => job.kind === "train" && job.state === "running") ?? false;
  useEffect(() => {
    if (active && visible && trainAndExport) void read();
  }, [active, visible, trainAndExport, read]);
  useEffect(() => {
    if (!active || !visible || !trainAndExport) return;
    const timer = setInterval(() => void read(), running ? FINE_TUNE_GPU_ACTIVE_INTERVAL_MS : FINE_TUNE_GPU_IDLE_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [active, visible, trainAndExport, running, read]);

  if (!trainAndExport || (jobs === undefined && error === undefined)) return null;
  return <EngineFineTuneGpuPanel readout={fineTuneGpuReadout(jobs)} {...(error ? { error } : {})} />;
}
