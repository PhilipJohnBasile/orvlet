import {
  collectVisibleOrvletBackgroundTaskControlItems,
  getOrvletBackgroundTaskControlItemElapsedMs,
  isActiveOrvletBackgroundTaskControlItem,
  parseOrvletBackgroundTaskControlItems,
  type OrvletBackgroundTaskControlItem,
  type OrvletBackgroundTaskControlStatus,
} from "./background-task-controls.js";

export type OrvletBackgroundBashJobStatus = OrvletBackgroundTaskControlStatus;
export type OrvletBackgroundBashJob = OrvletBackgroundTaskControlItem & {
  taskKind: "bash";
};

export function parseOrvletBackgroundBashJobs(value: unknown): OrvletBackgroundBashJob[] {
  return parseOrvletBackgroundTaskControlItems(value).filter(isBackgroundBashJob);
}

export function isActiveOrvletBackgroundBashJob(job: OrvletBackgroundBashJob): boolean {
  return isActiveOrvletBackgroundTaskControlItem(job);
}

export function getOrvletBackgroundBashJobElapsedMs(
  job: OrvletBackgroundBashJob,
  now = Date.now(),
): number {
  return getOrvletBackgroundTaskControlItemElapsedMs(job, now);
}

export function collectVisibleOrvletBackgroundBashJobs(
  jobs: readonly OrvletBackgroundBashJob[],
  now = Date.now(),
  thresholdMs = 30_000,
): Array<OrvletBackgroundBashJob & { elapsedMs: number }> {
  return collectVisibleOrvletBackgroundTaskControlItems(jobs, now, thresholdMs) as Array<
    OrvletBackgroundBashJob & { elapsedMs: number }
  >;
}

function isBackgroundBashJob(job: OrvletBackgroundTaskControlItem): job is OrvletBackgroundBashJob {
  return job.taskKind === "bash";
}
