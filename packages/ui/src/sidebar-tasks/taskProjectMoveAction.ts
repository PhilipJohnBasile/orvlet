// Execution, feedback toasts, and Undo/Redo wiring for Row #1836 "Move to project…"
// (specs/sidebar-organization.md, "Move one or several selected tasks to a project").
import type { IServiceAccessor } from "@orvlet/services";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { showSidebarUndoToast } from "@/sidebar-tasks/sidebarUndo.js";
import {
  moveTaskTargetsToProject,
  type TaskMutationTarget,
} from "@/sidebar-tasks/taskMutations.js";
import {
  groupMovedItemsByOriginalProject,
  validateProjectMoveSelection,
} from "@/sidebar-tasks/taskProjectMove.js";

function titleOf(task: OrvletTaskMeta, intl: IntlInstance): string {
  return task.title || intl.formatMessage({ id: "taskList.untitled" });
}

export async function runMoveTargetsToProject(params: {
  targets: readonly TaskMutationTarget[];
  destination: {
    workspacePath: string;
    label: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
  };
  baseServices: IServiceAccessor;
  intl: IntlInstance;
}): Promise<boolean> {
  const { targets, destination, baseServices, intl } = params;
  const validation = validateProjectMoveSelection(targets, destination);
  if (!validation.ok) {
    if (validation.kind === "empty") return false;
    if (validation.kind === "already-in-destination") {
      toast(intl.formatMessage({ id: "taskList.alreadyInProject" }, { project: destination.label }));
      return false;
    }
    toast(validation.message, { variant: "warning" });
    return false;
  }
  let result: Awaited<ReturnType<typeof moveTaskTargetsToProject>>;
  try {
    result = await moveTaskTargetsToProject(targets, destination, baseServices);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn("[SidebarTasks] Move to project failed", {
      destination: destination.workspacePath,
      count: targets.length,
      message,
    });
    toast(
      message ||
        intl.formatMessage({ id: "taskList.moveToProjectFailed" }, { project: destination.label }),
      { variant: "warning" },
    );
    return false;
  }
  if (result.moved.length === 0) {
    if (result.failed.length > 0) {
      toast(
        result.failed[0]?.error ||
          intl.formatMessage({ id: "taskList.moveToProjectFailed" }, { project: destination.label }),
        { variant: "warning" },
      );
      return false;
    }
    if (result.skipped.length > 0) {
      toast(intl.formatMessage({ id: "taskList.alreadyInProject" }, { project: destination.label }));
    }
    return false;
  }
  if (result.failed.length > 0) {
    const summary = intl.formatMessage(
      { id: "taskList.moveToProjectPartialFailure" },
      { succeeded: String(result.moved.length), failed: String(result.failed.length) },
    );
    const firstReason = result.failed[0]?.error;
    toast(firstReason ? `${summary}: ${firstReason}` : summary, { variant: "warning" });
  }
  const movedEntries = result.moved;
  const movedTargets: TaskMutationTarget[] = movedEntries.map((entry) => {
    const original = targets.find(
      (candidate) =>
        candidate.task.taskId === entry.taskId &&
        candidate.task.workspacePath === entry.source.workspacePath &&
        (candidate.task.workspaceIdentity?.trim() || undefined) ===
          (entry.source.workspaceIdentity?.trim() || undefined),
    );
    return {
      task: entry.meta,
      ...(original?.pinned !== undefined ? { pinned: original.pinned } : {}),
    };
  });
  const firstMoved = movedEntries[0];
  const successMessage =
    movedEntries.length === 1 && firstMoved
      ? intl.formatMessage(
          { id: "taskList.movedToProjectOne" },
          { title: titleOf(firstMoved.meta, intl), project: destination.label },
        )
      : intl.formatMessage(
          { id: "taskList.movedToProjectMany" },
          { count: String(movedEntries.length), project: destination.label },
        );
  showSidebarUndoToast({
    kind: "move-project",
    message: successMessage,
    undoLabel: intl.formatMessage({ id: "taskList.undo" }),
    undoFailedMessage: intl.formatMessage({ id: "taskList.undoFailed" }),
    inverse: async () => {
      const groups = groupMovedItemsByOriginalProject(
        movedEntries.map((entry, index) => ({
          source: entry.source,
          target: movedTargets[index]!,
        })),
      );
      for (const group of groups) {
        const undoResult = await moveTaskTargetsToProject(
          group.items.map((item) => item.target),
          { workspacePath: group.workspacePath },
          baseServices,
        );
        if (undoResult.failed.length > 0) {
          throw new Error(undoResult.failed[0]?.error ?? "Some tasks could not be restored");
        }
      }
    },
    redo: async () => {
      const originalTargets: TaskMutationTarget[] = movedEntries.map((entry, index) => ({
        task: {
          ...entry.meta,
          workspacePath: entry.source.workspacePath,
          workspaceIdentity: entry.source.workspaceIdentity,
        },
        ...(movedTargets[index]?.pinned !== undefined ? { pinned: movedTargets[index]!.pinned } : {}),
      }));
      const redoResult = await moveTaskTargetsToProject(originalTargets, destination, baseServices);
      if (redoResult.failed.length > 0) {
        throw new Error(redoResult.failed[0]?.error ?? "Some tasks could not be moved again");
      }
    },
  });
  return true;
}
