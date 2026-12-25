import type { IOrvletTaskService } from "@orvlet/services";
import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { logger } from "@/logger.js";

export interface ArchivedTaskDeletionTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
  /** For the Trash file name (specs/recoverable-deletes.md). */
  title?: string;
}

export interface ArchivedTaskDeletionWorkspace {
  workspacePath: string;
  workspaceIdentity?: string;
  label: string;
  service?: Pick<IOrvletTaskService, "listArchivedTasks" | "deleteArchivedTasks">;
}

export async function collectArchivedTaskDeletion(workspaces: ArchivedTaskDeletionWorkspace[]) {
  const unique = new Map(
    workspaces.map((workspace) => [
      buildTaskWorkspaceKey(workspace.workspacePath, workspace.workspaceIdentity),
      workspace,
    ]),
  );
  const results = await Promise.all(
    [...unique.values()].map(async (workspace) => {
      if (!workspace.service) return { workspace, targets: null };
      try {
        // Reads the full archive collection; UI-folded or filtered items cannot be used.
        const tasks = await workspace.service.listArchivedTasks({
          workspacePath: workspace.workspacePath,
          workspaceIdentity: workspace.workspaceIdentity,
        });
        const titles = new Map(tasks.map((task) => [task.taskId, task.title]));
        const targets = [...new Set(tasks.map((task) => task.taskId))].map((taskId) => ({
          taskId,
          workspacePath: workspace.workspacePath,
          workspaceIdentity: workspace.workspaceIdentity,
          ...(titles.get(taskId) ? { title: titles.get(taskId) } : {}),
        }));
        return { workspace, targets };
      } catch (error) {
        logger.warn("[ArchivedTaskDeletion] Read Archive Project Failure", {
          workspaceKey: buildTaskWorkspaceKey(workspace.workspacePath, workspace.workspaceIdentity),
          error,
        });
        return { workspace, targets: null };
      }
    }),
  );
  return {
    groups: results.filter((result) => result.targets !== null),
    count: results.reduce((count, result) => count + (result.targets?.length ?? 0), 0),
    unavailableWorkspaces: results
      .filter((result) => result.targets === null)
      .map((result) => result.workspace.label),
  };
}

export async function deleteArchivedTaskSelection(
  selection: Awaited<ReturnType<typeof collectArchivedTaskDeletion>>,
  onDeleted: (target: ArchivedTaskDeletionTarget) => void,
  /**
   * Recoverable deletes (specs/recoverable-deletes.md): saves the task to the Trash first, one at a time. A task it
   * returns false for is left as it is and counted as failed; the rest go on to the batch delete.
   */
  recover?: (target: ArchivedTaskDeletionTarget) => Promise<boolean>,
) {
  let deleted = 0;
  let skipped = 0;
  let failed = 0;
  // One RPC at a time per workspace; the original source keeps event ordering consistent, while independent sources can run in parallel.
  await Promise.all(
    selection.groups.map(async ({ workspace, targets: allTargets }) => {
      if (!allTargets?.length) return;
      let targets: ArchivedTaskDeletionTarget[] = allTargets;
      if (recover) {
        const recovered: ArchivedTaskDeletionTarget[] = [];
        for (const target of allTargets) {
          if (await recover(target).catch(() => false)) recovered.push(target);
          else failed += 1;
        }
        targets = recovered;
        if (targets.length === 0) return;
      }
      let result: Awaited<ReturnType<IOrvletTaskService["deleteArchivedTasks"]>>;
      try {
        result = await workspace.service!.deleteArchivedTasks({
          workspacePath: workspace.workspacePath,
          workspaceIdentity: workspace.workspaceIdentity,
          taskIds: targets.map((target) => target.taskId),
        });
      } catch (error) {
        failed += targets.length;
        logger.warn("[ArchivedTaskDeletion] Workspace batch deletion failed", {
          workspacePath: workspace.workspacePath,
          workspaceIdentity: workspace.workspaceIdentity,
          error,
        });
        return;
      }
      const deletedIds = new Set(result.deletedTaskIds);
      const skippedIds = new Set(result.skippedTaskIds);
      for (const target of targets) {
        if (deletedIds.has(target.taskId)) {
          deleted += 1;
          onDeleted(target);
        } else if (skippedIds.has(target.taskId)) {
          skipped += 1;
        } else {
          failed += 1;
        }
      }
    }),
  );
  return { deleted, skipped, failed, unavailableWorkspaces: selection.unavailableWorkspaces };
}
