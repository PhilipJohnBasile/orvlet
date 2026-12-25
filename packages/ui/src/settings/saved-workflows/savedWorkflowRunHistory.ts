// Aggregation and presentation of history.
// Match only by `dwf_run.name === job name`; a run with another name does not belong to any workflow, so do not guess.
import type { OrvletSavedWorkflowRun, OrvletSavedWorkflowRunStatus } from "@orvlet/shared";

/** Under each name, the line with the latest `updatedAt` (server-side `time_updated`, only visible here). */
export function lastRunByWorkflowName(
  runs: readonly OrvletSavedWorkflowRun[],
): Map<string, OrvletSavedWorkflowRun> {
  const byName = new Map<string, OrvletSavedWorkflowRun>();
  const sorted = [...runs].sort((left, right) => right.updatedAt - left.updatedAt);
  for (const run of sorted) {
    if (run.name === undefined || byName.has(run.name)) continue;
    byName.set(run.name, run);
  }
  return byName;
}

type SavedWorkflowRunBadgeKind = "completed" | "errored" | "running" | "stopped" | "never";

/**
 * Card "First Run" badge + "Not yet run."; pending and running are rendered as activity.
 * Terminal states are errored / stopped; old CLI may still be
 * `failed` / `cancelled`, normalized to the same wording so the badge is never missing.
 */
export function savedWorkflowRunBadgeKind(
  status: OrvletSavedWorkflowRunStatus | "errored" | "stopped" | "failed" | "cancelled" | undefined,
): SavedWorkflowRunBadgeKind {
  switch (status) {
    case undefined:
      return "never";
    case "pending":
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "errored":
    case "failed":
      return "errored";
    case "stopped":
    case "cancelled":
      return "stopped";
  }
}

/** The run history chip: `key=value`, with the value JSON-encoded and compressed. */
export function formatSavedWorkflowRunArgs(args: Record<string, unknown> | undefined): string[] {
  if (!args) return [];
  return Object.entries(args).map(
    ([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`,
  );
}

/** once run The length of time (milliseconds); the non-final now and count. */
export function savedWorkflowRunDurationMs(run: OrvletSavedWorkflowRun, now: number): number {
  const end = run.status === "pending" || run.status === "running" ? now : run.updatedAt;
  return Math.max(0, end - run.createdAt);
}

export function formatSavedWorkflowTokens(spent: number): string {
  if (!Number.isFinite(spent)) return "—";
  if (spent >= 1_000_000) return `${(spent / 1_000_000).toFixed(1)}M`;
  if (spent >= 1_000) return `${(spent / 1_000).toFixed(1)}k`;
  return String(Math.round(spent));
}
