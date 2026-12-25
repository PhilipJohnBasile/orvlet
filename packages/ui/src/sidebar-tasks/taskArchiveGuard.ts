// Archive guards (specs/sidebar-organization.md, "Archive guards"): archiving never stops a run,
// discards changes or deletes an automation, so the user confirms first when a task is at risk.
import type { IGitService } from "@orvlet/services";
import {
  isCronTask,
  type GitWorktreeListResult,
  type OrvletTaskMeta,
  type PullRequestAutoArchiveOutcome,
} from "@orvlet/shared";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { logger } from "@/logger.js";
import { isTaskListRowActive } from "@/v4/taskListRowActivity.js";

export type TaskArchiveRisk = "running" | "uncommittedChanges" | "scheduled";

export interface TaskArchiveRiskSummary {
  running: number;
  uncommittedChanges: number;
  scheduled: number;
  /** Tasks with at least one risk. */
  total: number;
}

export function resolveTaskArchiveRisks(
  task: OrvletTaskMeta,
  facts: { hasUncommittedChanges: boolean },
): TaskArchiveRisk[] {
  const risks: TaskArchiveRisk[] = [];
  if (isTaskListRowActive(task)) risks.push("running");
  if (facts.hasUncommittedChanges) risks.push("uncommittedChanges");
  if (isCronTask(task)) risks.push("scheduled");
  return risks;
}

export function summarizeTaskArchiveRisks(risksPerTask: readonly TaskArchiveRisk[][]): TaskArchiveRiskSummary {
  const summary: TaskArchiveRiskSummary = { running: 0, uncommittedChanges: 0, scheduled: 0, total: 0 };
  for (const risks of risksPerTask) {
    if (risks.length > 0) summary.total += 1;
    for (const risk of risks) summary[risk] += 1;
  }
  return summary;
}

/**
 * True when an Orvlet-managed worktree belonging to this task (created for it, or the checkout the
 * task runs in) reports uncommitted changes. Only the Host's answer counts; an unknown dirty state
 * is not a risk.
 */
export function isTaskWorktreeDirty(
  task: Pick<OrvletTaskMeta, "taskId" | "workspacePath">,
  list: GitWorktreeListResult,
): boolean {
  return list.worktrees.some(
    (entry) =>
      entry.isManaged &&
      entry.isDirty === true &&
      (entry.metadata?.taskId === task.taskId || (entry.isCurrent && !entry.isMain)),
  );
}

/**
 * Task entity keys with uncommitted worktree changes. Asks the local Host once per project; remote
 * tasks are not checked (their Host owns their files).
 */
export async function findTasksWithUncommittedChanges(
  tasks: readonly OrvletTaskMeta[],
  gitService: Pick<IGitService, "listWorktrees"> | null | undefined,
): Promise<Set<string>> {
  const dirty = new Set<string>();
  if (!gitService) return dirty;
  const localByPath = new Map<string, OrvletTaskMeta[]>();
  for (const task of tasks) {
    if (task.workspaceIdentity?.trim()) continue;
    localByPath.set(task.workspacePath, [...(localByPath.get(task.workspacePath) ?? []), task]);
  }
  await Promise.all(
    [...localByPath.entries()].map(async ([workspacePath, projectTasks]) => {
      try {
        const list = await gitService.listWorktrees({ workspacePath, includeDirtyState: true });
        for (const task of projectTasks) {
          if (isTaskWorktreeDirty(task, list)) dirty.add(buildTaskEntityKey(task));
        }
      } catch (error) {
        // Not a Git folder, or Git unavailable: no warning rather than a false one.
        logger.debug("[SidebarTasks] Worktree dirty check failed", {
          workspacePath,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }),
  );
  return dirty;
}

/** PR auto-archive (specs/task-quick-actions.md §2) never asks: any archive risk skips the task (the first risk names the reason). */
export function resolveAutoArchiveDecision(
  risks: readonly TaskArchiveRisk[],
): Extract<PullRequestAutoArchiveOutcome, "skipped-running" | "skipped-dirty" | "skipped-scheduled"> | "archive" {
  if (risks.includes("running")) return "skipped-running";
  if (risks.includes("uncommittedChanges")) return "skipped-dirty";
  if (risks.includes("scheduled")) return "skipped-scheduled";
  return "archive";
}

