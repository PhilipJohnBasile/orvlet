// Bulk, guarded and undoable sidebar task actions (specs/sidebar-organization.md, "Task triage").
// Every mutation goes through taskMutations (the task's own workspace services); this hook adds the
// confirmations, result toasts, undo toasts and the window's closed-task stack.
import { useDeleteMode } from "@/hooks/useDeleteMode.js";
import { useCallback, useMemo } from "react";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl, type IntlInstance } from "@/i18n/IntlProvider.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { logger } from "@/logger.js";
import { useTaskCollectionStore } from "@/store/taskCollectionStore.js";
import { runBulkTaskAction } from "@/sidebar-tasks/bulkTaskActions.js";
import { useClosedTaskStackStore } from "@/sidebar-tasks/closedTaskStack.js";
import { TASK_UNDO_WINDOW_MS, useTaskRestStore } from "@/sidebar-tasks/taskRest.js";
import { afterTaskSettled, readPinPlace, restorePinPlace } from "@/sidebar-tasks/taskRestEvents.js";
import { showSidebarUndoToast } from "@/sidebar-tasks/sidebarUndo.js";
import {
  confirmArchiveRisks,
  type ArchiveConfirmation,
} from "@/sidebar-tasks/taskArchiveGuardPrompt.js";
export { confirmArchiveRisks, type ArchiveConfirmation };
import {
  archiveTaskTarget,
  deleteTaskTarget,
  setTaskTargetCollection,
  setTaskTargetPinned,
  setTaskTargetUnread,
  unarchiveTaskTarget,
  type TaskMutationTarget,
} from "@/sidebar-tasks/taskMutations.js";
import { runMoveTargetsToProject } from "@/sidebar-tasks/taskProjectMoveAction.js";

/** Most tasks one grid action opens together; the pane layout also enforces its own limit. */
export const GRID_MAX_TASKS = 4;
export interface GridTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sessionId: string;
}

function titleOf(task: OrvletTaskMeta, intl: IntlInstance): string {
  return task.title || intl.formatMessage({ id: "taskList.untitled" });
}

function countMessage(intl: IntlInstance, oneId: string, manyId: string, targets: readonly TaskMutationTarget[]) {
  const first = targets[0];
  return targets.length === 1 && first
    ? intl.formatMessage({ id: oneId }, { title: titleOf(first.task, intl) })
    : intl.formatMessage({ id: manyId }, { count: String(targets.length) });
}

function reportFailures(intl: IntlInstance, succeeded: number, failed: number): void {
  if (failed > 0) {
    toast(
      intl.formatMessage(
        { id: "taskList.bulkPartialFailure" },
        { succeeded: String(succeeded), failed: String(failed) },
      ),
    );
  }
}

export function useSidebarTaskActions() {
  const { intl } = useOrvletIntl();
  const confirm = useConfirmDialog();
  const baseServices = useBaseWorkspaceServices();
  const platform = useOptionalPlatform();
  const deleteMode = useDeleteMode();

  /** Archive already confirmed tasks: record them for Reopen and offer Undo. */
  const afterArchived = useCallback(
    (archived: readonly TaskMutationTarget[], options?: { message?: string }) => {
      if (archived.length === 0) return;
      const stack = useClosedTaskStackStore.getState();
      for (const target of archived) {
        stack.push({
          taskId: target.task.taskId,
          title: titleOf(target.task, intl),
          workspacePath: target.task.workspacePath,
          ...(target.task.workspaceIdentity?.trim()
            ? { workspaceIdentity: target.task.workspaceIdentity }
            : {}),
          ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
          task: target.task,
        });
      }
      showSidebarUndoToast({
        kind: "archive",
        message:
          options?.message ?? countMessage(intl, "taskList.archivedOne", "taskList.archivedMany", archived),
        undoLabel: intl.formatMessage({ id: "taskList.undo" }),
        undoFailedMessage: intl.formatMessage({ id: "taskList.undoFailed" }),
        inverse: async () => {
          const result = await runBulkTaskAction(archived, (target) =>
            unarchiveTaskTarget(target, baseServices),
          );
          for (const target of result.succeeded) {
            useClosedTaskStackStore.getState().forget(buildTaskEntityKey(target.task));
          }
          if (result.failed.length > 0) throw new Error("Some tasks could not be restored");
        },
        redo: async () => {
          const again = await runBulkTaskAction(archived, (target) => archiveTaskTarget(target, baseServices));
          if (again.failed.length > 0) throw new Error("Some tasks could not be archived again");
        },
      });
    },
    [baseServices, intl],
  );

  /** Guard check for a single archive whose mutation the caller performs (existing row paths). */
  const confirmArchive = useCallback(
    (tasks: readonly OrvletTaskMeta[], scopeConfirmation?: ArchiveConfirmation) =>
      confirmArchiveRisks({ tasks, baseServices, intl, confirm, scopeConfirmation }),
    [baseServices, confirm, intl],
  );

  const archiveTargets = useCallback(
    async (targets: readonly TaskMutationTarget[], scopeConfirmation?: ArchiveConfirmation) => {
      if (targets.length === 0) return false;
      if (!(await confirmArchive(targets.map((target) => target.task), scopeConfirmation))) {
        return false;
      }
      const result = await runBulkTaskAction(
        targets,
        (target) => archiveTaskTarget(target, baseServices),
        (target, error) => logger.warn("[SidebarTasks] Archive failed", { taskId: target.task.taskId, error }),
      );
      afterArchived(result.succeeded);
      reportFailures(intl, result.succeeded.length, result.failed.length);
      return true;
    },
    [afterArchived, baseServices, confirmArchive, intl],
  );

  const setPinnedTargets = useCallback(
    async (targets: readonly TaskMutationTarget[], pinned: boolean) => {
      const result = await runBulkTaskAction(targets, (target) =>
        setTaskTargetPinned(target, pinned, baseServices),
      );
      reportFailures(intl, result.succeeded.length, result.failed.length);
      if (result.succeeded.length === 0) return true;
      showSidebarUndoToast({
        kind: "pin",
        message: countMessage(
          intl,
          pinned ? "taskList.pinnedOne" : "taskList.unpinnedOne",
          pinned ? "taskList.pinnedMany" : "taskList.unpinnedMany",
          result.succeeded,
        ),
        undoLabel: intl.formatMessage({ id: "taskList.undo" }),
        undoFailedMessage: intl.formatMessage({ id: "taskList.undoFailed" }),
        inverse: async () => {
          const undo = await runBulkTaskAction(result.succeeded, (target) =>
            setTaskTargetPinned(target, !pinned, baseServices),
          );
          if (undo.failed.length > 0) throw new Error("Some tasks could not be restored");
        },
        redo: async () => {
          const again = await runBulkTaskAction(result.succeeded, (target) =>
            setTaskTargetPinned(target, pinned, baseServices),
          );
          if (again.failed.length > 0) throw new Error("Some tasks could not be changed again");
        },
      });
      return true;
    },
    [baseServices, intl],
  );

  /**
   * Settle or snooze the selected tasks together (row 3179): each task rests and loses its pin, a
   * settle runs the one settle side-effect path per task, and one Undo restores every previous rest
   * entry and pin (at its remembered Space position). Unpinning goes through the mutation directly,
   * not setPinnedTargets, so the selection sees one rest toast instead of a second pin toast.
   */
  const restTargets = useCallback(
    async (
      targets: readonly (TaskMutationTarget & { pinned: boolean })[],
      mode: { kind: "settle" } | { kind: "snooze"; until: number },
    ) => {
      if (targets.length === 0) return false;
      const store = useTaskRestStore.getState();
      const previous = new Map<string, ReturnType<typeof store.settle>>();
      const pinPlaces = new Map<string, ReturnType<typeof readPinPlace>>();
      for (const target of targets) {
        const key = buildTaskEntityKey(target.task);
        pinPlaces.set(key, target.pinned ? readPinPlace(target.task) : null);
        previous.set(key, mode.kind === "settle" ? store.settle(key) : store.snooze(key, mode.until, "time"));
      }
      const pinnedTargets = targets.filter((target) => target.pinned);
      const unpinned = await runBulkTaskAction(pinnedTargets, (target) =>
        setTaskTargetPinned(target, false, baseServices),
      );
      if (mode.kind === "settle") {
        for (const target of targets) afterTaskSettled(target.task, baseServices.environmentService);
      }
      reportFailures(intl, targets.length - unpinned.failed.length, unpinned.failed.length);
      showSidebarUndoToast({
        kind: mode.kind === "settle" ? "task-settle" : "task-snooze",
        message:
          targets.length === 1
            ? intl.formatMessage(
                { id: mode.kind === "settle" ? "taskRest.settledToast" : "taskRest.snoozedToast" },
                mode.kind === "snooze" ? { time: new Date(mode.until).toLocaleString() } : undefined,
              )
            : intl.formatMessage(
                { id: mode.kind === "settle" ? "taskRest.settledManyToast" : "taskRest.snoozedManyToast" },
                mode.kind === "snooze"
                  ? { count: String(targets.length), time: new Date(mode.until).toLocaleString() }
                  : { count: String(targets.length) },
              ),
        undoLabel: intl.formatMessage({ id: "taskRest.undo" }),
        undoFailedMessage: intl.formatMessage({ id: "taskRest.undoFailed" }),
        windowMs: TASK_UNDO_WINDOW_MS,
        inverse: async () => {
          for (const target of targets) {
            const key = buildTaskEntityKey(target.task);
            useTaskRestStore.getState().setEntry(key, previous.get(key));
          }
          const undo = await runBulkTaskAction(unpinned.succeeded, (target) =>
            setTaskTargetPinned(target, true, baseServices),
          );
          for (const target of undo.succeeded) {
            restorePinPlace(target.task, pinPlaces.get(buildTaskEntityKey(target.task)) ?? null);
          }
          if (undo.failed.length > 0) throw new Error("Some tasks could not be restored");
        },
      });
      return true;
    },
    [baseServices, intl],
  );

  const deleteTargets = useCallback(
    async (targets: readonly TaskMutationTarget[]) => {
      if (targets.length === 0) return false;
      const confirmed = await confirm({
        title: intl.formatMessage({ id: "taskList.bulkDeleteTitle" }, { count: String(targets.length) }),
        description: intl.formatMessage({
          id: deleteMode === "trash" ? "taskList.bulkDeleteDescriptionTrash" : "taskList.bulkDeleteDescription",
        }),
        confirmLabel: intl.formatMessage({ id: "taskList.bulkDeleteConfirm" }),
        confirmVariant: "destructive",
        testId: "sidebar-bulk-delete-dialog",
      });
      if (!confirmed) return false;
      const result = await runBulkTaskAction(targets, (target) => deleteTaskTarget(target, baseServices, platform, deleteMode));
      for (const target of result.succeeded) {
        useClosedTaskStackStore.getState().forget(buildTaskEntityKey(target.task));
      }
      toast(
        result.failed.length > 0
          ? intl.formatMessage(
              { id: "taskList.bulkPartialFailure" },
              { succeeded: String(result.succeeded.length), failed: String(result.failed.length) },
            )
          : intl.formatMessage({ id: "taskList.deletedMany" }, { count: String(result.succeeded.length) }),
      );
      return true;
    },
    [baseServices, confirm, deleteMode, intl, platform],
  );

  /** Marks the selected tasks read after one confirmation (specs/sidebar-organization.md, "Multi-select and bulk actions"). */
  const markReadTargets = useCallback(
    async (targets: readonly TaskMutationTarget[]) => {
      const unread = targets.filter((target) => typeof target.task.unreadAt === "number");
      if (unread.length === 0) return false;
      const confirmed = await confirm({
        title: intl.formatMessage({ id: "taskList.bulkMarkReadTitle" }, { count: String(unread.length) }),
        description: intl.formatMessage({ id: "taskList.bulkMarkReadDescription" }),
        confirmLabel: intl.formatMessage({ id: "taskList.bulkMarkReadConfirm" }),
        testId: "sidebar-bulk-mark-read-dialog",
      });
      if (!confirmed) return false;
      const result = await runBulkTaskAction(unread, (target) => setTaskTargetUnread(target, false, baseServices));
      reportFailures(intl, result.succeeded.length, result.failed.length);
      if (result.succeeded.length > 0) {
        toast(intl.formatMessage({ id: "taskList.markedReadMany" }, { count: String(result.succeeded.length) }));
      }
      return true;
    },
    [baseServices, confirm, intl],
  );

  /** Opens up to `max` selected tasks together in split panes after one confirmation. */
  const openTargetsInGrid = useCallback(
    async (
      targets: readonly TaskMutationTarget[],
      entry: { canOpen(target: GridTarget): boolean; open(target: GridTarget): void },
      workspacePathOf: (target: TaskMutationTarget) => GridTarget,
      max = GRID_MAX_TASKS,
    ) => {
      const openable = targets.map(workspacePathOf).filter((target) => entry.canOpen(target)).slice(0, max);
      if (openable.length < 2) return false;
      const confirmed = await confirm({
        title: intl.formatMessage({ id: "taskList.bulkGridTitle" }, { count: String(openable.length) }),
        description: intl.formatMessage({ id: "taskList.bulkGridDescription" }, { max: String(max) }),
        confirmLabel: intl.formatMessage({ id: "taskList.bulkGridConfirm" }),
        testId: "sidebar-bulk-grid-dialog",
      });
      if (!confirmed) return false;
      for (const target of openable) entry.open(target);
      toast(intl.formatMessage({ id: "taskList.gridOpenedMany" }, { count: String(openable.length) }));
      return true;
    },
    [confirm, intl],
  );

  /** Moves local tasks to a collection (or out of one); Undo restores each previous collection. */
  const moveTargetsToCollection = useCallback(
    async (targets: readonly TaskMutationTarget[], groupId: string | null) => {
      const membership = useTaskCollectionStore.getState().collectionIdByTaskKey;
      const previous = new Map(
        targets.map((target) => [target, membership[buildTaskEntityKey(target.task)] ?? null]),
      );
      const result = await runBulkTaskAction(targets, (target) =>
        setTaskTargetCollection(target, groupId, baseServices),
      );
      reportFailures(intl, result.succeeded.length, result.failed.length);
      if (result.succeeded.length === 0) return true;
      showSidebarUndoToast({
        kind: "collection",
        message: intl.formatMessage(
          { id: groupId ? "taskList.movedToCollection" : "taskList.removedFromCollection" },
          { count: String(result.succeeded.length) },
        ),
        undoLabel: intl.formatMessage({ id: "taskList.undo" }),
        undoFailedMessage: intl.formatMessage({ id: "taskList.undoFailed" }),
        inverse: async () => {
          const undo = await runBulkTaskAction(result.succeeded, (target) =>
            setTaskTargetCollection(target, previous.get(target) ?? null, baseServices),
          );
          if (undo.failed.length > 0) throw new Error("Some tasks could not be restored");
        },
        redo: async () => {
          const again = await runBulkTaskAction(result.succeeded, (target) =>
            setTaskTargetCollection(target, groupId, baseServices),
          );
          if (again.failed.length > 0) throw new Error("Some tasks could not be moved again");
        },
      });
      return true;
    },
    [baseServices, intl],
  );

  /** Moves one or several local tasks to another open local project (row 1836); Undo restores each original project. */
  const moveTargetsToProject = useCallback(
    (
      targets: readonly TaskMutationTarget[],
      destination: { workspacePath: string; label: string; workspaceIdentity?: string; remoteSessionId?: string },
    ) => runMoveTargetsToProject({ targets, destination, baseServices, intl }),
    [baseServices, intl],
  );

  return useMemo(
    () => ({
      afterArchived,
      confirmArchive,
      archiveTargets,
      setPinnedTargets,
      restTargets,
      deleteTargets,
      moveTargetsToCollection,
      moveTargetsToProject,
      markReadTargets,
      openTargetsInGrid,
    }),
    [
      afterArchived,
      archiveTargets,
      confirmArchive,
      deleteTargets,
      markReadTargets,
      moveTargetsToCollection,
      moveTargetsToProject,
      openTargetsInGrid,
      restTargets,
      setPinnedTargets,
    ],
  );
}
