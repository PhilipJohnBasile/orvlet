import type { OrvletBackgroundTaskControlItem } from "./background-task-controls.js";

export function mergeOrvletBackgroundTaskControlItems(
  current: readonly OrvletBackgroundTaskControlItem[],
  updates: readonly OrvletBackgroundTaskControlItem[],
): OrvletBackgroundTaskControlItem[] {
  const jobsById = new Map(current.map((job) => [job.jobId, job] as const));
  for (const job of updates) {
    jobsById.set(job.jobId, job);
  }
  return Array.from(jobsById.values());
}
