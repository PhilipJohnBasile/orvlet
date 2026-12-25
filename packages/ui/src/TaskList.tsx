/* eslint-disable max-lines -- TaskList At the same time accepted workspace List rendering, line-in operations and external data sources are compatible, first focusing on receipt to avoid UI The structure moves. */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Settings2 } from "lucide-react";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { TID_TASK_LIST, TID_TASK_EMPTY, TID_TASK_SETTINGS_BUTTON } from "@orvlet/shared";
import { TaskListShowMore } from "@/TaskListShowMore.js";
import { Button } from "@/components/ui/button.js";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import { NewTaskButtonGroup } from "@/NewTaskButtonGroup.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { MemoTaskItem, TaskListItemContextMenuContent } from "@/TaskListItem.js";
import { TaskListLoadingHint } from "@/TaskListLoadingHint.js";
import { TaskRenameDialog } from "@/TaskRenameDialog.js";
import { compareOrvletTaskListItems } from "@/lib/taskListOrdering.js";
import { logger } from "@/logger.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { showSidebarUndoToast } from "@/sidebar-tasks/sidebarUndo.js";
import { arrangeSidebarTasks, useSidebarTaskArrangementStore } from "@/sidebar-tasks/taskArrangement.js";
import { useSnoozedTaskKeys } from "@/pull-request-watch/pullRequestWatchStore.js";
import {
  buildManualOrderScopeKey,
  selectManualOrder,
  useManualTaskOrderStore,
} from "@/sidebar-tasks/taskManualOrder.js";
import { TaskTriageScope } from "@/sidebar-tasks/TaskTriageScope.js";
import {
  TaskBulkContextMenuContent,
  useIsBulkContextTarget,
} from "@/sidebar-tasks/TaskTriageMenuItems.js";
import { useSidebarTaskActions } from "@/sidebar-tasks/useSidebarTaskActions.js";
import { useTaskHierarchyExpansionStore } from "@/sidebar-tasks/taskHierarchyState.js";
import { nestTaskRows } from "@/sidebar-tasks/taskNesting.js";
import { useTaskTreeMove } from "@/sidebar-tasks/useTaskTreeMove.js";
import { partitionWorkingTasks } from "@/sidebar-tasks/taskWorking.js";
import { useWorkingFoldStore } from "@/sidebar-tasks/workingFoldStore.js";
import { usePullRequestWatchStore } from "@/pull-request-watch/pullRequestWatchStore.js";
import { resolvePullRequestWatchWorkspaceKey } from "@orvlet/shared";

export { deriveTaskLeadingIndicator } from "@/lib/taskListItemPresentation.js";

// Under the parameters [] will be every time TaskList render Create a new number group;
// This will increase during the upgrade of the task memo Equal value data of the subcomponents determine the cost.
const EMPTY_PINNED_TASKS: OrvletTaskMeta[] = [];

// The Father App/Shell Maybe because of stream Status update rendered, but the list props Not changed in itself.
// TaskList First of all memo, Avoid the Father render Recover the task and trigger it MemoTaskItem props The calculation.
export const TaskList = memo(function TaskList({
  workspacePath,
  remoteSessionId,
  workspaceIdentity,
  tasks,
  pinnedTasks = EMPTY_PINNED_TASKS,
  activeTaskId,
  sortBy = "manual",
  isWorkspaceActive = true,
  onSelectTask,
  showCreateButton = true,
  showFooter = true,
  showEmptyState = true,
  loading: inputLoading,
  hasMore = false,
  onShowMore,
  onRenameTask,
  onSetTaskPinned,
  onArchiveTask,
  onSetTaskUnread,
  readOnlyReason,
}: {
  workspacePath: string;
  remoteSessionId?: string;
  workspaceIdentity?: string;
  tasks: OrvletTaskMeta[];
  pinnedTasks?: OrvletTaskMeta[];
  activeTaskId: string | null;
  sortBy?: "manual" | "created" | "updated";
  isWorkspaceActive?: boolean;
  onSelectTask: (taskId: string) => void;
  showCreateButton?: boolean;
  showFooter?: boolean;
  showEmptyState?: boolean;
  loading?: boolean;
  hasMore?: boolean;
  onShowMore?: () => void;
  onRenameTask: (taskId: string, title: string) => Promise<OrvletTaskMeta | null>;
  onSetTaskPinned: (taskId: string, pinned: boolean) => Promise<OrvletTaskMeta | null>;
  onArchiveTask: (taskId: string) => Promise<OrvletTaskMeta | null>;
  onSetTaskUnread: (taskId: string, unread: boolean) => Promise<OrvletTaskMeta | null>;
  readOnlyReason?: string;
}) {
  const { intl } = useOrvletIntl();
  const pinnedTaskIdSet = useMemo(
    () => new Set(pinnedTasks.map((task) => task.taskId)),
    [pinnedTasks],
  );
  const taskLookup = useMemo(() => [...tasks, ...pinnedTasks], [pinnedTasks, tasks]);
  const startDraft = useOrvletSessionStore((state) => state.startDraft);
  const openSettingsTab = useTabStore((state) => state.openSettingsTab);
  const [pendingArchiveTaskId, setPendingArchiveTaskId] = useState<string | null>(null);
  const [renamingTaskId, setRenamingTaskId] = useState<string | null>(null);
  const [contextMenuTaskId, setContextMenuTaskId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const pendingArchiveTaskIdRef = useRef<string | null>(pendingArchiveTaskId);
  const renamingTaskIdRef = useRef<string | null>(renamingTaskId);
  const onSelectTaskRef = useRef(onSelectTask);
  const onSetTaskPinnedRef = useRef(onSetTaskPinned);
  const onArchiveTaskRef = useRef(onArchiveTask);
  const onSetTaskUnreadRef = useRef(onSetTaskUnread);
  pendingArchiveTaskIdRef.current = pendingArchiveTaskId;
  renamingTaskIdRef.current = renamingTaskId;
  onSelectTaskRef.current = onSelectTask;
  onSetTaskPinnedRef.current = onSetTaskPinned;
  onArchiveTaskRef.current = onArchiveTask;
  onSetTaskUnreadRef.current = onSetTaskUnread;
  const handleCancelArchiveConfirm = useCallback(() => {
    setPendingArchiveTaskId(null);
  }, []);

  const handleCancelRenameTask = useCallback(() => {
    setRenamingTaskId(null);
    setRenameDraft("");
  }, []);

  const handleSelectTaskItem = useCallback((taskId: string) => {
    onSelectTaskRef.current(taskId);
  }, []);
  const handleOpenTaskContextMenu = useCallback((taskId: string) => {
    // Previously each task row Always in one Radix ContextMenu root/trigger.
    // now row Reporting the target task, The real menu tree is mounted by a list level single instance to avoid a large session zooming in line Popper/MenuProvider The cost.
    if (pendingArchiveTaskIdRef.current === taskId) {
      setPendingArchiveTaskId(null);
    }
    setContextMenuTaskId(taskId);
  }, []);

  const handleCreateTask = useCallback(() => {
    if (readOnlyReason) {
      return;
    }
    // The new session is immediately when you click on the button createTask, sets"The empty task"Also permanent in the list
    // Users just want to open the input box first, but the side bar will be more clear than a record without any message.
    // Change to entry workspace Level draft mode, as soon as users really send the first message, it is automatically created task.
    startDraft(workspacePath, undefined, workspaceIdentity, { createSource: "project" });
  }, [readOnlyReason, startDraft, workspaceIdentity, workspacePath]);

  const handleArchiveTaskFromInline = useCallback(
    async (e: React.MouseEvent, taskId: string) => {
      e.stopPropagation();
      if (readOnlyReason) {
        return;
      }
      if (renamingTaskIdRef.current) {
        handleCancelRenameTask();
      }

      if (pendingArchiveTaskIdRef.current !== taskId) {
        // The sidebar hover action archives the task, which removes it from the active list.
        // To prevent accidental archiving on a single misclick, the first click requires confirmation,
        // and the second click confirms the action in place.
        setPendingArchiveTaskId(taskId);
        return;
      }

      setPendingArchiveTaskId(null);
      await archiveWithGuardRef.current(taskId);
    },
    [handleCancelRenameTask, readOnlyReason],
  );

  const handleStartRenameTask = useCallback(
    (taskId: string, currentTitle: string) => {
      if (readOnlyReason) {
        return;
      }
      logger.info("[TaskList] rename start", {
        taskId,
        workspacePath,
        workspaceIdentity,
        titleLength: currentTitle.length,
      });
      setPendingArchiveTaskId(null);
      setRenamingTaskId(taskId);
      setRenameDraft(currentTitle ?? "");
    },
    [readOnlyReason, workspaceIdentity, workspacePath],
  );

  const handleTogglePinTask = useCallback(
    async (taskId: string, pinned: boolean) => {
      if (readOnlyReason) {
        return;
      }
      const updatedTask = await onSetTaskPinnedRef.current(taskId, pinned);
      if (!updatedTask) {
        return;
      }
      // specs/sidebar-organization.md, "Undo": the inverse is the same pin call.
      showSidebarUndoToast({
        kind: "pin",
        message: intl.formatMessage(
          { id: pinned ? "taskList.pinnedOne" : "taskList.unpinnedOne" },
          { title: updatedTask.title || intl.formatMessage({ id: "taskList.untitled" }) },
        ),
        undoLabel: intl.formatMessage({ id: "taskList.undo" }),
        undoFailedMessage: intl.formatMessage({ id: "taskList.undoFailed" }),
        inverse: async () => {
          await onSetTaskPinnedRef.current(taskId, !pinned);
        },
      });
    },
    [intl, readOnlyReason],
  );

  const handleArchiveTask = useCallback(
    async (taskId: string) => {
      if (readOnlyReason) {
        return;
      }
      setPendingArchiveTaskId(null);
      handleCancelRenameTask();
      await archiveWithGuardRef.current(taskId);
    },
    [handleCancelRenameTask, readOnlyReason],
  );

  const handleSubmitRenameTask = useCallback(
    async (taskId: string) => {
      if (readOnlyReason) {
        return;
      }
      logger.info("[TaskList] rename submit entered", {
        taskId,
        workspacePath,
        workspaceIdentity,
        draftLength: renameDraft.length,
        trimmedLength: renameDraft.trim().length,
        taskCount: taskLookup.length,
      });
      const task = taskLookup.find((candidate) => candidate.taskId === taskId);
      if (!task) {
        logger.warn("[TaskList] rename submit task missing", {
          taskId,
          workspacePath,
          workspaceIdentity,
        });
        handleCancelRenameTask();
        return;
      }

      const normalizedTitle = renameDraft.trim();
      if (normalizedTitle === task.title.trim()) {
        logger.info("[TaskList] rename submit unchanged", {
          taskId,
          workspacePath,
          workspaceIdentity,
          titleLength: normalizedTitle.length,
        });
        handleCancelRenameTask();
        return;
      }

      // Trim leading/trailing whitespace before submission so task titles remain consistent between display and persistence.
      logger.info("[TaskList] rename submit calling onRenameTask", {
        taskId,
        workspacePath,
        workspaceIdentity,
        previousTitleLength: task.title.length,
        nextTitleLength: normalizedTitle.length,
      });
      let renamedTask: OrvletTaskMeta | null;
      try {
        renamedTask = await onRenameTask(taskId, normalizedTitle);
      } catch (error) {
        logger.error("[TaskList] rename submit onRenameTask rejected", {
          taskId,
          workspacePath,
          workspaceIdentity,
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
      logger.info("[TaskList] rename submit onRenameTask resolved", {
        taskId,
        workspacePath,
        workspaceIdentity,
        resolved: Boolean(renamedTask),
        resolvedTitleLength: renamedTask?.title.length,
      });
      if (!renamedTask) {
        logger.warn("[TaskList] rename submit returned empty meta", {
          taskId,
          workspacePath,
          workspaceIdentity,
        });
        toast(intl.formatMessage({ id: "taskList.renameFailed" }));
        return;
      }

      handleCancelRenameTask();
      const previousTitle = task.title;
      showSidebarUndoToast({
        kind: "rename",
        message: intl.formatMessage({ id: "taskList.renamedOne" }, { title: normalizedTitle }),
        undoLabel: intl.formatMessage({ id: "taskList.undo" }),
        undoFailedMessage: intl.formatMessage({ id: "taskList.undoFailed" }),
        inverse: async () => {
          if (!(await onRenameTask(taskId, previousTitle))) throw new Error("Rename undo failed");
        },
      });
      logger.info("[TaskList] rename submit dialog closed", {
        taskId,
        workspacePath,
        workspaceIdentity,
      });
    },
    [
      handleCancelRenameTask,
      intl,
      onRenameTask,
      readOnlyReason,
      renameDraft,
      taskLookup,
      workspaceIdentity,
      workspacePath,
    ],
  );

  const handleMarkTaskAsUnread = useCallback(
    (taskId: string) => {
      if (readOnlyReason) {
        return;
      }
      void onSetTaskUnreadRef.current(taskId, true);
    },
    [readOnlyReason],
  );

  useEffect(() => {
    if (!renamingTaskId) {
      return;
    }

    renameInputRef.current?.focus();
    renameInputRef.current?.select();
  }, [renamingTaskId]);

  // specs/sidebar-organization.md, "Sort modes and the Needs attention filter".
  const sortMode = useSidebarTaskArrangementStore((state) => state.sortMode);
  const attentionOnly = useSidebarTaskArrangementStore((state) => state.attentionOnly);
  const projectFilter = useSidebarTaskArrangementStore((state) => state.projectFilter);
  const snoozedTaskKeys = useSnoozedTaskKeys();
  const manualScopeKey = buildManualOrderScopeKey(workspacePath, workspaceIdentity);
  const manualOrder = useManualTaskOrderStore((state) => selectManualOrder(state, manualScopeKey));
  const orderedSourceTasks = useMemo(() => {
    const orderedTasks =
      sortBy === "manual"
        ? tasks
        : [...tasks].sort((left, right) => compareOrvletTaskListItems(left, right, sortBy));
    return orderedTasks;
  }, [sortBy, tasks]);
  const arrangedSourceTasks = useMemo(
    () => arrangeSidebarTasks(orderedSourceTasks, { sortMode, attentionOnly, manualOrder, projectFilter, snoozedTaskKeys }),
    [attentionOnly, manualOrder, orderedSourceTasks, projectFilter, snoozedTaskKeys, sortMode],
  );
  // Tasks started by another task's agent nest below it (specs/nested-sessions-hierarchy.md).
  const collapsedParentIds = useTaskHierarchyExpansionStore((state) => state.collapsedParentIds);
  const toggleNestedParent = useTaskHierarchyExpansionStore((state) => state.toggleExpanded);
  const nestedRows = useMemo(
    () => nestTaskRows(arrangedSourceTasks, (taskId) => collapsedParentIds.has(taskId)),
    [arrangedSourceTasks, collapsedParentIds],
  );
  const visibleSourceTasks = useMemo(() => nestedRows.map((row) => row.task), [nestedRows]);
  const nestingByTaskId = useMemo(
    () =>
      new Map(
        nestedRows.map((row) => [
          row.task.taskId,
          { depth: row.depth, childCount: row.childCount, expanded: row.expanded, onToggle: toggleNestedParent },
        ]),
      ),
    [nestedRows, toggleNestedParent],
  );
  // Rows 3143 and 3208: tasks that are working or waiting on delegated work fold into a collapsed Working
  // section below the active ones, unless this device turned the fold off.
  const workingFoldEnabled = useWorkingFoldStore((state) => state.enabled);
  const workingFoldExpanded = useWorkingFoldStore((state) => state.expanded);
  const setWorkingFoldExpanded = useWorkingFoldStore((state) => state.setExpanded);
  const pullRequestWatches = usePullRequestWatchStore((state) => state.watches);
  const watchedTaskIds = useMemo(() => {
    const workspaceKey = resolvePullRequestWatchWorkspaceKey({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    });
    return new Set(
      Object.values(pullRequestWatches)
        .filter((view) => view.workspaceKey === workspaceKey)
        .map((view) => view.taskId),
    );
  }, [pullRequestWatches, workspaceIdentity, workspacePath]);
  const foldedTasks = useMemo(
    () =>
      workingFoldEnabled
        ? partitionWorkingTasks(visibleSourceTasks, watchedTaskIds)
        : { active: visibleSourceTasks, working: [] as typeof visibleSourceTasks },
    [visibleSourceTasks, watchedTaskIds, workingFoldEnabled],
  );
  const manualScopeForTree = sortMode === "manual" && !readOnlyReason ? manualScopeKey : null;
  const arrangedTaskIds = useMemo(
    () =>
      sortMode === "manual"
        ? arrangeSidebarTasks(orderedSourceTasks, { sortMode, attentionOnly: false, manualOrder }).map(
            (task) => task.taskId,
          )
        : undefined,
    [manualOrder, orderedSourceTasks, sortMode],
  );
  const onMoveInTree = useTaskTreeMove({
    tasks: arrangedSourceTasks,
    manualScopeKey: manualScopeForTree,
    arrangedTaskIds,
    remoteSessionId,
    enabled: !readOnlyReason && !workspaceIdentity,
  });
  const sidebarTaskActions = useSidebarTaskActions();
  // Archive guard + Undo + Reopen for the row archive paths (specs/sidebar-organization.md).
  const archiveWithGuardRef = useRef(async (_taskId: string) => {});
  archiveWithGuardRef.current = async (taskId: string) => {
    const task = taskLookup.find((candidate) => candidate.taskId === taskId);
    if (task && !(await sidebarTaskActions.confirmArchive([task]))) {
      return;
    }
    const meta = await onArchiveTaskRef.current(taskId);
    if (task && meta) {
      sidebarTaskActions.afterArchived([
        { task, ...(remoteSessionId ? { remoteSessionId } : {}) },
      ]);
    }
  };
  useEffect(() => {
    if (!pendingArchiveTaskId) {
      return;
    }

    const stillExists = visibleSourceTasks.some((task) => task.taskId === pendingArchiveTaskId);
    if (!stillExists) {
      setPendingArchiveTaskId(null);
    }
  }, [pendingArchiveTaskId, visibleSourceTasks]);

  useEffect(() => {
    if (!renamingTaskId) {
      return;
    }

    const stillExists = visibleSourceTasks.some((task) => task.taskId === renamingTaskId);
    if (!stillExists) {
      handleCancelRenameTask();
    }
  }, [handleCancelRenameTask, renamingTaskId, visibleSourceTasks]);

  useEffect(() => {
    if (!contextMenuTaskId) {
      return;
    }

    const stillExists = visibleSourceTasks.some((task) => task.taskId === contextMenuTaskId);
    if (!stillExists) {
      setContextMenuTaskId(null);
    }
  }, [contextMenuTaskId, visibleSourceTasks]);

  const contextMenuTask = useMemo(
    () =>
      contextMenuTaskId
        ? (taskLookup.find((task) => task.taskId === contextMenuTaskId) ?? null)
        : null,
    [contextMenuTaskId, taskLookup],
  );
  const isBulkContextMenu = useIsBulkContextTarget(contextMenuTask);

  function renderTaskItem(task: (typeof visibleSourceTasks)[number]) {
    const isPinned = pinnedTaskIdSet.has(task.taskId);
    return (
      <MemoTaskItem
        key={task.taskId}
        workspacePath={workspacePath}
        remoteSessionId={remoteSessionId}
        task={task}
        isPinned={isPinned}
        isActive={isWorkspaceActive && task.taskId === activeTaskId}
        onSelectTask={handleSelectTaskItem}
        onArchiveTaskInline={handleArchiveTaskFromInline}
        onCancelArchiveConfirm={handleCancelArchiveConfirm}
        isArchiveConfirming={pendingArchiveTaskId === task.taskId}
        onTogglePinTask={handleTogglePinTask}
        onStartRenameTask={handleStartRenameTask}
        onArchiveTask={handleArchiveTask}
        onMarkTaskAsUnread={handleMarkTaskAsUnread}
        onOpenTaskContextMenu={handleOpenTaskContextMenu}
        actionsDisabled={Boolean(readOnlyReason)}
        actionsDisabledReason={readOnlyReason}
        intl={intl}
        nesting={nestingByTaskId.get(task.taskId)}
      />
    );
  }

  return (
    <div data-testid={TID_TASK_LIST} className={"flex flex-col gap-2"}>
      {renamingTaskId !== null ? (
        <TaskRenameDialog
          open
          value={renameDraft}
          inputRef={renameInputRef}
          intl={intl}
          onOpenChange={(open) => {
            if (!open) {
              handleCancelRenameTask();
            }
          }}
          onChange={setRenameDraft}
          onCancel={handleCancelRenameTask}
          onConfirm={() => {
            logger.info("[TaskList] rename confirm dispatched", {
              renamingTaskId,
              workspacePath,
              workspaceIdentity,
              draftLength: renameDraft.length,
            });
            if (!renamingTaskId) {
              return;
            }
            void handleSubmitRenameTask(renamingTaskId);
          }}
        />
      ) : null}

      {showCreateButton ? (
        <div className="border-b p-3">
          <ControlHintTooltip
            title={readOnlyReason ?? intl.formatMessage({ id: "taskList.newThread" })}
          >
            <div>
              <NewTaskButtonGroup
                onCreateTask={handleCreateTask}
                disabled={Boolean(readOnlyReason)}
              />
            </div>
          </ControlHintTooltip>
        </div>
      ) : null}

      {/* Task list */}
      <div>
        <div className="space-y-1">
          {Boolean(inputLoading) && visibleSourceTasks.length === 0 ? (
            <TaskListLoadingHint />
          ) : visibleSourceTasks.length === 0 ? (
            showEmptyState ? (
              <div
                data-testid={TID_TASK_EMPTY}
                // Compact one-line hint so empty projects do not push tasks down (specs/sidebar-organization.md).
                className="pl-7 pr-2.5 py-1 text-ui-sm text-foreground-subtlest"
              >
                {intl.formatMessage({
                  id:
                    attentionOnly && tasks.length > 0
                      ? "workspaceSidebar.noAttentionTasks"
                      : "taskList.noTasks",
                })}
              </div>
            ) : null
          ) : (
            <TaskTriageScope
              tasks={visibleSourceTasks}
              remoteSessionId={remoteSessionId}
              pinnedTaskIds={pinnedTaskIdSet}
              manualScopeKey={sortMode === "manual" && !readOnlyReason ? manualScopeKey : null}
              arrangedTaskIds={arrangedTaskIds}
              onMoveInTree={onMoveInTree}
            >
            <ContextMenu
              onOpenChange={(open) => {
                if (!open) {
                  setContextMenuTaskId(null);
                }
              }}
            >
              <ContextMenuTrigger asChild>
                <div>
                  <ul className="space-y-0.5">{foldedTasks.active.map(renderTaskItem)}</ul>
                  {foldedTasks.working.length > 0 ? (
                    <div data-testid="sidebar-working-section" data-expanded={workingFoldExpanded ? "true" : "false"} className="mt-1">
                      <button
                        type="button"
                        data-testid="sidebar-working-toggle"
                        aria-expanded={workingFoldExpanded}
                        className="flex w-full items-center gap-1 px-8.5 py-0.5 text-left text-ui-sm text-foreground-subtle hover:text-foreground"
                        onClick={() => setWorkingFoldExpanded(!workingFoldExpanded)}
                      >
                        <span aria-hidden="true">{workingFoldExpanded ? "\u25BE" : "\u25B8"}</span>
                        <span>Working</span>
                        <span data-testid="sidebar-working-count" className="tabular-nums">
                          {foldedTasks.working.length}
                        </span>
                      </button>
                      {workingFoldExpanded ? (
                        <ul className="space-y-0.5" data-testid="sidebar-working-list">
                          {foldedTasks.working.map(renderTaskItem)}
                        </ul>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </ContextMenuTrigger>
              {contextMenuTask && isBulkContextMenu ? (
                <TaskBulkContextMenuContent />
              ) : contextMenuTask ? (
                <TaskListItemContextMenuContent
                  workspacePath={workspacePath}
                  remoteSessionId={remoteSessionId}
                  task={contextMenuTask}
                  isPinned={pinnedTaskIdSet.has(contextMenuTask.taskId)}
                  intl={intl}
                  onTogglePinTask={handleTogglePinTask}
                  onStartRenameTask={handleStartRenameTask}
                  onArchiveTask={handleArchiveTask}
                  onMarkTaskAsUnread={handleMarkTaskAsUnread}
                  onRenameTaskTitle={onRenameTask}
                  disableTaskActions={Boolean(readOnlyReason)}
                  disabledReason={readOnlyReason}
                />
              ) : null}
            </ContextMenu>
            </TaskTriageScope>
          )}
        </div>
        {hasMore && onShowMore ? (
          <TaskListShowMore
            label={intl.formatMessage({ id: "taskList.showMore" })}
            onShowMore={onShowMore}
          />
        ) : null}
      </div>

      {showFooter ? (
        <div className="border-t border-outline/40 p-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={openSettingsTab}
            data-testid={TID_TASK_SETTINGS_BUTTON}
            className="w-full justify-center"
          >
            <Settings2 className="h-3.5 w-3.5" />
            {intl.formatMessage({ id: "taskList.openSettings" })}
          </Button>
        </div>
      ) : null}
    </div>
  );
});

TaskList.displayName = "TaskList";
