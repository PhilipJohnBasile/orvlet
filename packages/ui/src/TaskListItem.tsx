import { TaskRowStatusLabel, taskRowStartupLabel, taskRowSubagentWaitLabel } from "@/sidebar-tasks/TaskRowStatusLabel.js";
import { taskDeleteForkNote } from "@/lib/taskDeleteForkNote.js";
import { resolveTaskRowStatusKind } from "@/lib/taskRowStatus.js";
import { buildTaskLink } from "@orvlet/shared/shortcuts-spotlight";
/* eslint-disable max-lines -- task item At the same time, the default list and timeline Sharing interaction between the two lines of layout, first keep the action link concentrated to avoid archiving/to put back. */
import { regenerateTaskTitle, resolveTitleInstructions, isRegeneratingTitle, subscribeTitleRegeneration } from "@/v4/taskTitleRegeneration.js";
import { useOrvletAgentService } from "@/hooks/useOrvletAgentService.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { moveSidebarRowFocus, resolveSidebarRowKey } from "@/lib/focusAreas.js";
import { PullRequestWatchBadge } from "@/pull-request-watch/PullRequestWatchBadge.js";
import { GitLabMergeRequestBadge } from "@/gitlab/GitLabMergeRequestBadge.js";
import { TaskRowForgeStatusAction } from "@/gitlab/TaskRowForgeStatusAction.js";
import { cn } from "@/components/lib/utils.js";
import { TaskTitleOverflowText } from "@/components/TaskTitleOverflowText.js";
import { Button } from "@/components/ui/button.js";
import { useDeleteMode } from "@/hooks/useDeleteMode.js";
import { deleteTaskRecoverably } from "@/lib/recoverableTaskDelete.js";
import { toast } from "@/components/ui/toast.js";
import { TaskWorkflowRunLines } from "@/components/workflow-run-line/TaskWorkflowRunLines.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useIssueReporter } from "@/hooks/useIssueReporter.js";
import { useTaskInteractionAutoResolutionSnooze } from "@/hooks/useTaskInteractionAutoResolutionSnooze.js";
import { getPathLeaf } from "@/lib/path.js";
import { formatTaskTitleWithChanges, getTaskChangeSummary } from "@/lib/taskChangeSummary.js";
import {
  deriveTaskLeadingIndicator,
  formatTaskRowStateText,
  formatTaskRelativeTime,
} from "@/lib/taskListItemPresentation.js";
import { buildTaskEntityKey, buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { createTaskWorkbenchDragPreview } from "@/lib/taskWorkbenchDragPreview.js";
import { useModelTrajectoryStore } from "@/store/modelTrajectoryStore.js";
import { useLastModelRequestStore } from "@/store/lastModelRequestStore.js";
import { isWorkspaceReadOnly, isWorkspaceTab } from "@/store/tabStore.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { TaskInteractionBadge } from "@/TaskInteractionBadge.js";
import { TaskListItemContextMenu } from "@/TaskListItemContextMenu.js";
import { isLocalAuthoringTarget, requestProjectAuthoring } from "@/project-authoring/projectAuthoringRequests.js";
import { requestEvidence } from "@/attempts/evidenceRequests.js";
import { requestTaskReplay } from "@/replay/replayRequests.js";
import { requestTerminalHandoff } from "@/terminal-handoff/terminalHandoffRequests.js";
import { requestMoveTaskBack, requestMoveTaskToRunner, useMoveTaskToRunnerAvailable } from "@/runner-handoff/moveToRunnerRequests.js";
import { useTaskListItemContextActions } from "@/useTaskListItemContextActions.js";
import { useV4SplitPaneEntry } from "@/v4/splitPaneEntryContext.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { buildOpenTaskInNewWindowHandler } from "@/lib/openTaskWindow.js";
import { getTaskListAttention, getTaskListRowActivity } from "@/v4/taskListRowActivity.js";
import {
  WORKBENCH_SESSION_DRAG_MIME,
  clearActiveWorkbenchSessionDragPayload,
  serializeWorkbenchSessionDragPayload,
  setActiveWorkbenchSessionDragPayload,
} from "@/v4/workbenchDragDrop.js";
import { SESSION_TAB_DRAG_MIME, serializeSessionTabDragPayload } from "@/lib/sessionTabDrag.js";
import { buildWorkbenchSessionKey, useWorkbenchGroupStore } from "@/v4/workbenchGroupStore.js";
import { TaskRowActionButton } from "@/workspace-grouped-tasks/task-row-action-button.js";
import { TaskCollectionChip } from "@/workspace-grouped-tasks/task-collection-chip.js";
import { TaskRestMenuItems } from "@/sidebar-tasks/TaskRestUi.js";
import { TaskTurnIntoProjectMenuItem } from "@/sidebar-tasks/TaskTurnIntoProjectMenuItem.js";
import { TaskProjectMenuItems } from "@/sidebar-tasks/TaskProjectMenuItems.js";
import { TaskCollectionMenuItems } from "@/workspace-grouped-tasks/task-collection-menu-items.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { removeTaskFromTaskCaches } from "@/lib/taskListMetaSync.js";
import { useThreadWorktreeRemoval } from "@/git-action-menu/useThreadWorktreeRemoval.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { useTaskCollectionStore } from "@/store/taskCollectionStore.js";
import { HostColorChip } from "@/sidebar-tasks/HostColorChip.js";
import { TaskRowHoverCard } from "@/sidebar-tasks/SidebarHoverCards.js";
import {
  TaskCompletedBadge,
  TaskColorBadge,
  TaskIconBadge,
  TaskTriageMenuItems,
} from "@/sidebar-tasks/TaskTriageMenuItems.js";
import { useTaskLifecycleActions } from "@/sidebar-tasks/useTaskLifecycleActions.js";
import { TaskParentFolderBadge } from "@/sidebar-tasks/TaskParentFolderBadge.js";
import { TaskNestInFolderMenuItems } from "@/sidebar-tasks/TaskNestInFolderMenuItems.js";
import { useSidebarTaskActions } from "@/sidebar-tasks/useSidebarTaskActions.js";
import { useTaskRowTriage } from "@/sidebar-tasks/useTaskRowTriage.js";
import {
  TID_TASK_ARCHIVE,
  TID_TASK_ITEM,
  isCronTask,
  testId,
  type OrvletTaskMeta,
} from "@orvlet/shared";
import {
  Archive,
  ChevronRight,
  Clock,
  CloudUpload,
  ListTree,
  Pin,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

type TaskListItemIntl = {
  formatMessage: (desc: { id: string }, values?: Record<string, string>) => string;
};

interface TaskListItemProps {
  workspacePath: string;
  remoteSessionId?: string;
  task: OrvletTaskMeta;
  isPinned: boolean;
  isActive: boolean;
  onSelectTask: (taskId: string) => void;
  onArchiveTaskInline: (e: React.MouseEvent, taskId: string) => void;
  onCancelArchiveConfirm: () => void;
  isArchiveConfirming: boolean;
  onTogglePinTask: (taskId: string, pinned: boolean) => void;
  onStartRenameTask: (taskId: string, currentTitle: string) => void;
  onArchiveTask: (taskId: string) => void;
  onMarkTaskAsUnread: (taskId: string) => void;
  onOpenTaskContextMenu?: (taskId: string) => void;
  onOpenFileTree?: (task: OrvletTaskMeta) => void;
  variant?: "default" | "timeline";
  showPinAction?: boolean;
  intl: TaskListItemIntl;
  actionsDisabled?: boolean;
  actionsDisabledReason?: string;
  /** Nested tasks (specs/nested-sessions-hierarchy.md): indentation and the parent's disclosure. */
  nesting?: TaskRowNesting;
}

export interface TaskRowNesting {
  depth: number;
  /** Tasks nested below this one (all levels). */
  childCount: number;
  expanded: boolean;
  onToggle: (taskId: string) => void;
}

function areNestingEqual(left: TaskRowNesting | undefined, right: TaskRowNesting | undefined) {
  if (!left || !right) return left === right;
  return (
    left.depth === right.depth &&
    left.childCount === right.childCount &&
    left.expanded === right.expanded &&
    left.onToggle === right.onToggle
  );
}

function areJsonFieldsEqual(left: unknown, right: unknown) {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function getTaskAutomationIdentity(task: OrvletTaskMeta): string | undefined {
  return task.cronAutomationId ?? (task as OrvletTaskMeta & { automationId?: string }).automationId;
}

function areTaskListItemTaskFieldsEqual(left: OrvletTaskMeta, right: OrvletTaskMeta) {
  if (left === right) {
    return true;
  }

  return (
    left.taskId === right.taskId &&
    left.workspacePath === right.workspacePath &&
    left.workspaceIdentity === right.workspaceIdentity &&
    left.provider === right.provider &&
    left.title === right.title &&
    left.forkedFromTaskId === right.forkedFromTaskId &&
    left.parentTaskId === right.parentTaskId &&
    left.updatedAt === right.updatedAt &&
    left.unreadAt === right.unreadAt &&
    // The done flag (specs/task-quick-actions.md §3) changes the row's badge.
    (left.completedAt || 0) === (right.completedAt || 0) &&
    getTaskAutomationIdentity(left) === getTaskAutomationIdentity(right) &&
    left.status === right.status &&
    left.providerBrand === right.providerBrand &&
    left.startupPhase === right.startupPhase &&
    left.parkedOnSubagents === right.parkedOnSubagents &&
    left.activeSubagentCount === right.activeSubagentCount &&
    areJsonFieldsEqual(left.pendingInteraction, right.pendingInteraction) &&
    areJsonFieldsEqual(getTaskListRowActivity(left), getTaskListRowActivity(right)) &&
    areJsonFieldsEqual(left.changeSummary, right.changeSummary)
  );
}

function areTaskListItemPropsEqual(left: TaskListItemProps, right: TaskListItemProps) {
  return (
    left.workspacePath === right.workspacePath &&
    left.remoteSessionId === right.remoteSessionId &&
    areTaskListItemTaskFieldsEqual(left.task, right.task) &&
    left.isPinned === right.isPinned &&
    left.isActive === right.isActive &&
    left.isArchiveConfirming === right.isArchiveConfirming &&
    left.variant === right.variant &&
    left.showPinAction === right.showPinAction &&
    left.intl === right.intl &&
    left.actionsDisabled === right.actionsDisabled &&
    left.actionsDisabledReason === right.actionsDisabledReason &&
    left.onSelectTask === right.onSelectTask &&
    left.onArchiveTaskInline === right.onArchiveTaskInline &&
    left.onCancelArchiveConfirm === right.onCancelArchiveConfirm &&
    left.onTogglePinTask === right.onTogglePinTask &&
    left.onStartRenameTask === right.onStartRenameTask &&
    left.onArchiveTask === right.onArchiveTask &&
    left.onMarkTaskAsUnread === right.onMarkTaskAsUnread &&
    left.onOpenTaskContextMenu === right.onOpenTaskContextMenu &&
    left.onOpenFileTree === right.onOpenFileTree &&
    areNestingEqual(left.nesting, right.nesting)
  );
}

export const MemoTaskItem = memo(function TaskListItem({
  workspacePath,
  remoteSessionId,
  task,
  isPinned,
  isActive,
  onSelectTask,
  onArchiveTaskInline,
  onCancelArchiveConfirm,
  isArchiveConfirming,
  onTogglePinTask,
  onStartRenameTask,
  onOpenTaskContextMenu,
  onOpenFileTree,
  variant = "default",
  showPinAction = true,
  intl,
  actionsDisabled = false,
  actionsDisabledReason,
  nesting,
}: TaskListItemProps) {
  const [hoverActionsVisible, setHoverActionsVisible] = useState(false);
  const [focusActionsVisible, setFocusActionsVisible] = useState(false);
  const [isHoverNone] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(hover: none)").matches,
  );
  const itemRef = useRef<HTMLLIElement | null>(null);
  const workspaceActionsDisabled = useOptionalTabStore(
    (state) =>
      actionsDisabled || isWorkspaceReadOnly(state, task.workspacePath, task.workspaceIdentity),
  );
  const workspaceActionsDisabledReason = workspaceActionsDisabled
    ? (actionsDisabledReason ??
      intl.formatMessage({ id: "workspaceSidebar.unavailableLocalDirectory" }))
    : undefined;
  const isNoProjectTask = useOptionalTabStore((state) =>
    Boolean(
      !task.workspaceIdentity?.trim() &&
      state.tabs.some(
        (tab) =>
          isWorkspaceTab(tab) &&
          tab.workspacePurpose === "conversation" &&
          tab.workspacePath === task.workspacePath,
      ),
    ),
  );
  const snoozeInteractionAutoResolution = useTaskInteractionAutoResolutionSnooze({
    workspacePath,
    ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
    sessionId: task.taskId,
  });

  useEffect(() => {
    if (!isArchiveConfirming) {
      return;
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        onCancelArchiveConfirm();
      }
    }

    function handlePointerDown(event: PointerEvent) {
      const target = event.target;
      if (target instanceof Node && itemRef.current?.contains(target)) {
        return;
      }
      onCancelArchiveConfirm();
    }

    // Confirmation of the overall timeline and top list key Included workspacePath, Windows
    // The reverse leaf CSS selector It will then be used as a conversion, confirming the button and therefore being erroneously defined as a click outside of the item.
    // Ensure the directly used ref determines event boundaries, avoiding mixing business keys with CSS language.
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("pointerdown", handlePointerDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("pointerdown", handlePointerDown, true);
    };
  }, [isArchiveConfirming, onCancelArchiveConfirm]);

  const splitPaneEntryEnabled = useV4SplitPaneEntry().enabled;
  const taskWorkspaceScope = useMemo(
    () => ({
      workspacePath,
      ...(task.workspaceIdentity?.trim() ? { workspaceIdentity: task.workspaceIdentity } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
    }),
    [remoteSessionId, task.workspaceIdentity, workspacePath],
  );
  const taskWorkbenchSessionKey = useMemo(
    () => buildWorkbenchSessionKey(taskWorkspaceScope, task.taskId),
    [task.taskId, taskWorkspaceScope],
  );
  const isSessionInWorkbenchGroup = useWorkbenchGroupStore((state) =>
    Boolean(state.sessionIndex[taskWorkbenchSessionKey]),
  );
  const canDragToWorkbench =
    !workspaceActionsDisabled && splitPaneEntryEnabled && !isSessionInWorkbenchGroup;

  // V4 runtime/interaction has been changed to sessions-index Projects; the old Zustand map no longer receives.
  // The background session delta row is consumed directly with the list item's activity sidecar, avoiding false spinner/attention stops.
  const taskActivity = getTaskListRowActivity(task);
  const taskAttention = getTaskListAttention(task);
  const hasPendingInteraction = Boolean(task.pendingInteraction) || taskAttention !== null;
  const taskAttentionLabel = taskAttention
    ? intl.formatMessage({
        id: taskAttention.kind === "userInput" ? "taskList.userInputTag" : "taskList.permissionTag",
      })
    : null;
  const taskAttentionDisplay =
    taskAttention && taskAttentionLabel && taskAttention.count > 1
      ? intl.formatMessage(
          { id: "taskList.attentionCount" },
          { label: taskAttentionLabel, count: String(taskAttention.count) },
        )
      : taskAttentionLabel;
  const taskTitle =
    task.title ||
    intl.formatMessage({
      id: task.forkedFromTaskId ? "taskList.forkedUntitled" : "taskList.untitled",
    });
  const handleSelect = useCallback(() => {
    (() => onSelectTask(task.taskId))();
  }, [onSelectTask, task.taskId]);
  // Multi-select, keyboard select-all and Manual-sort reordering (specs/sidebar-organization.md).
  const triage = useTaskRowTriage(task);
  const handleDragStart = useCallback(
    (event: React.DragEvent<HTMLLIElement>) => {
      const reorderable = triage.handleDragStart(event);
      if (!canDragToWorkbench) {
        if (reorderable) {
          event.dataTransfer.effectAllowed = "move";
        } else {
          event.preventDefault();
        }
        return;
      }
      event.dataTransfer.effectAllowed = reorderable ? "copyMove" : "copy";
      const payload = {
        kind: "orvlet/session" as const,
        workspacePath,
        ...(task.workspaceIdentity?.trim() ? { workspaceIdentity: task.workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
        sessionId: task.taskId,
      };
      setActiveWorkbenchSessionDragPayload(payload);
      event.dataTransfer.setData(
        WORKBENCH_SESSION_DRAG_MIME,
        serializeWorkbenchSessionDragPayload(payload),
      );
      event.dataTransfer.setData(
        SESSION_TAB_DRAG_MIME,
        serializeSessionTabDragPayload({
          sessionId: task.taskId,
          title: taskTitle,
          workspacePath,
          ...(task.workspaceIdentity?.trim() ? { workspaceIdentity: task.workspaceIdentity } : {}),
        }),
      );
      event.dataTransfer.setData("text/plain", taskTitle);
      // The browser's default drag preview has a transparent background and unclear boundaries; the original content is retained.
      // Only the background, boundaries, and shadows of the completed Grouped drag overlay are used.
      const cleanupDragPreview = createTaskWorkbenchDragPreview({
        clientX: event.clientX,
        clientY: event.clientY,
        dataTransfer: event.dataTransfer,
        source: event.currentTarget,
      });
      const ownerWindow = event.currentTarget.ownerDocument.defaultView;
      if (ownerWindow) {
        ownerWindow.requestAnimationFrame(cleanupDragPreview);
      } else {
        cleanupDragPreview();
      }
    },
    [
      canDragToWorkbench,
      remoteSessionId,
      task.taskId,
      task.workspaceIdentity,
      taskTitle,
      triage,
      workspacePath,
    ],
  );
  const handleDragEnd = useCallback(() => {
    clearActiveWorkbenchSessionDragPayload();
    triage.handleDragEnd();
  }, [triage]);
  const handleContextMenu = useCallback(() => {
    onOpenTaskContextMenu?.(task.taskId);
  }, [onOpenTaskContextMenu, task.taskId]);
  const handleOpenFileTree = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (workspaceActionsDisabled) {
        return;
      }
      (() => onOpenFileTree?.(task))();
    },
    [onOpenFileTree, task, workspaceActionsDisabled],
  );

  const handleArchive = useCallback(
    (event: React.MouseEvent) => {
      if (workspaceActionsDisabled) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      (() => onArchiveTaskInline(event, task.taskId))();
    },
    [onArchiveTaskInline, task.taskId, workspaceActionsDisabled],
  );
  const handleTogglePin = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (workspaceActionsDisabled) {
        return;
      }
      onTogglePinTask(task.taskId, !isPinned);
    },
    [isPinned, onTogglePinTask, task.taskId, workspaceActionsDisabled],
  );
  const handleMouseEnter = useCallback(() => {
    setHoverActionsVisible(true);
  }, []);
  const handleMouseLeave = useCallback(() => {
    setHoverActionsVisible(false);
    // Archive second confirmation depends on the user's second click confirmation; clearing hover when the mouse leaves the row may make it appear.
    // If the confirmation is cancelled, moving the mouse slightly away from the task row makes the confirmation button disappear, making the second confirmation unreliable to complete.
  }, []);

  const leadingIndicator = useMemo(
    () => deriveTaskLeadingIndicator(task, taskActivity),
    [task, taskActivity],
  );
  const isTaskCron = isCronTask(task);
  const isPrewarming = taskActivity?.phase === "prewarming";
  const startupPhaseText = task.startupPhase ?? taskActivity?.startupPhase;
  const startupLabel = leadingIndicator === "loading" && !taskAttention && isPrewarming
    ? taskRowStartupLabel(taskActivity?.phase, startupPhaseText)
    : undefined;
  const isParkedOnSubagents = task.parkedOnSubagents ?? taskActivity?.parkedOnSubagents;
  const subagentWaitCount = task.activeSubagentCount ?? taskActivity?.activeSubagentCount;
  const subagentWaitLabel = leadingIndicator === "loading" && !taskAttention && isParkedOnSubagents
    ? taskRowSubagentWaitLabel(isParkedOnSubagents, subagentWaitCount)
    : undefined;
  const taskRowStateText = startupLabel ?? subagentWaitLabel ?? formatTaskRowStateText(
    leadingIndicator,
    triage.isSelected,
    (id) => intl.formatMessage({ id }),
  );
  const showTimelineIdleIndicator =
    variant === "timeline" && leadingIndicator === "none" && !isPinned;
  // Mobile remote control indicator and top status share the left-side leading slot.
  // If the task is already pinned and continues to appear frequently, it will be overwhelmed by the absolutely positioned phone icon; phone activation mode defaults to prioritizing the phone icon and shows the Pin action again on hover.
  const showPinnedState = isPinned && leadingIndicator === "none";
  const shouldMountWorkspaceTaskActions = hoverActionsVisible || focusActionsVisible || isHoverNone;
  // hover:none: Only touch screens need a permanent position action; it does not mean the time, state, and change summary should be permanently hidden.
  // The information is only placed there on hover / focus interaction, preserving the old touch layout's "meta information + action" wording.
  const shouldSuppressWorkspaceTaskMetadata = hoverActionsVisible || focusActionsVisible;
  // A running row's spinner already says it is active now; its "now" timestamp is left out.
  const taskTimeLabel =
    leadingIndicator === "loading" ? null : formatTaskRelativeTime(task.updatedAt, intl);
  const taskChangeSummary = getTaskChangeSummary(task);
  const isRemoteTask = Boolean(task.workspaceIdentity?.trim());
  const archiveLabel = intl.formatMessage({
    id: isArchiveConfirming ? "common.confirm" : "taskList.archive",
  });
  const taskTitleWithChanges = formatTaskTitleWithChanges(taskTitle, taskChangeSummary, intl);
  // Tasks in the default conversation workspace belong to the "No project" pseudo-project.
  const workspaceLabel = isNoProjectTask
    ? intl.formatMessage({ id: "workspaceSidebar.conversationsSection" })
    : getPathLeaf(task.workspacePath);
  const taskItemKey = JSON.stringify([
    remoteSessionId ?? null,
    buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity),
    task.taskId,
  ]);
  // Status is a coloured word plus an icon with live elapsed time (DESIGN.md "Status", phase 2b); a waiting
  // task shows it beside the title, a working or failed one in place of the relative time.
  const taskStatusKind = resolveTaskRowStatusKind({ leadingIndicator, attention: taskAttention });
  const workingLabel = startupLabel ?? subagentWaitLabel ?? intl.formatMessage({
    id: taskStatusKind === "working" ? "taskList.status.working" : "taskList.status.failed",
  });
  const providerBrand = isPrewarming ? (task.providerBrand ?? taskActivity?.providerBrand) : undefined;
  const taskStatusNode =
    taskStatusKind === "working" || taskStatusKind === "failed" ? (
      <TaskRowStatusLabel
        statusKey={taskItemKey}
        kind={taskStatusKind}
        label={workingLabel}
        providerBrand={providerBrand}
        parkedOnSubagents={isParkedOnSubagents}
        activeSubagentCount={subagentWaitCount}
      />
    ) : null;
  const taskAttentionNode =
    taskAttentionDisplay ? (
      <TaskRowStatusLabel
        statusKey={taskItemKey}
        kind="waiting"
        label={taskAttentionDisplay}
      />
    ) : null;
  // Workflow operating line: the second channel under the title,
  // with the front 16px The Tape ( error > unread > spinner)Do not take places. Only on the session belt run The components are attached at the time of summary.
  const hasWorkflowRunLines = taskActivity?.workflowActivity !== undefined;
  const workflowRunLinesNode = hasWorkflowRunLines ? (
    <TaskWorkflowRunLines
      activity={taskActivity.workflowActivity}
      isActive={isActive}
      intl={intl}
      session={{
        workspacePath: task.workspacePath,
        ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
        sessionId: task.taskId,
      }}
    />
  ) : null;
  const changeSummaryNode =
    !hasPendingInteraction && taskChangeSummary ? (
      <span className="shrink-0 text-ui-base">
        {taskChangeSummary.added > 0 ? (
          <span className="text-diff-added">+{taskChangeSummary.added}</span>
        ) : null}
        {taskChangeSummary.removed > 0 ? (
          <span className="ml-1 text-diff-removed">-{taskChangeSummary.removed}</span>
        ) : null}
      </span>
    ) : null;
  const shouldRenderArchiveAction =
    !workspaceActionsDisabled &&
    !hasPendingInteraction &&
    (shouldMountWorkspaceTaskActions || isArchiveConfirming);
  const archiveActionVisibilityClassName = isArchiveConfirming ? "flex" : "flex";
  const archiveActionNode = shouldRenderArchiveAction ? (
    /* When awaiting archive confirmation, hide the hover action button to avoid conflicting visual focus with the confirmation button. */
    <div className={cn("items-center gap-0.5", archiveActionVisibilityClassName)}>
      {isArchiveConfirming ? (
        <ControlHintTooltip title={archiveLabel} side="top" align="center">
          <Button
            type="button"
            variant="destructive"
            size="sm"
            onMouseDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onClick={handleArchive}
            data-testid={testId(TID_TASK_ARCHIVE, task.taskId)}
            // Keep the destructive confirmation button visible while awaiting user confirmation.
            className={cn("shrink-0 border-destructive/20 px-2", archiveActionVisibilityClassName)}
            aria-label={archiveLabel}
          >
            <span>{intl.formatMessage({ id: "common.confirm" })}</span>
          </Button>
        </ControlHintTooltip>
      ) : (
        // Project / Pinned The ordinary archive button was covered hover:bg-background/90,
        // The same document tree action Unconformity; common unification and re-use sharing bg-hover action.
        <TaskRowActionButton
          label={archiveLabel}
          onClick={handleArchive}
          showTooltip
          testId={testId(TID_TASK_ARCHIVE, task.taskId)}
        >
          {isRemoteTask ? (
            // Local and remote task When mixed, united archive The icon cannot indicate which operation will fall on sqlite.
            // Remote task use cloud Word symbols to avoid users mistakenly archiving remote archives as expensive.
            <CloudUpload className="h-3.5 w-3.5" />
          ) : (
            <Archive className="h-3.5 w-3.5" />
          )}
        </TaskRowActionButton>
      )}
    </div>
  ) : null;
  // The Distance task of session When not ready resolver will refuse to open; rendering layer synchronizes hidden entrance,
  // Avoid displaying a button without feedback after clicking task No dependence is open tab, It can be opened directly on the route.
  const canOpenFileTree =
    Boolean(onOpenFileTree) && (!task.workspaceIdentity?.trim() || Boolean(remoteSessionId));
  const fileTreeActionNode =
    canOpenFileTree &&
    !workspaceActionsDisabled &&
    !hasPendingInteraction &&
    shouldMountWorkspaceTaskActions ? (
      <span className="inline-flex shrink-0">
        {/* Pinned The document tree button was handwritten hover The background and tooltip, Caused by and Grouped task
            . The same operation does not have the same vision action,United bg-hover,The size and pointer The behavior. */}
        <TaskRowActionButton
          label={intl.formatMessage({ id: "git.action.showTree" })}
          onClick={handleOpenFileTree}
          showTooltip
        >
          <ListTree className="size-3.5" />
        </TaskRowActionButton>
      </span>
    ) : null;
  // Hover and focus hide the row metadata, which holds the explicit GitLab MR check. The same
  // badge is mounted with the row actions so the check stays reachable by mouse and keyboard.
  const forgeStatusActionNode =
    shouldSuppressWorkspaceTaskMetadata && !hasPendingInteraction && !isArchiveConfirming ? (
      <TaskRowForgeStatusAction
        metadataHidden={shouldSuppressWorkspaceTaskMetadata}
        hasPendingInteraction={hasPendingInteraction}
        isArchiveConfirming={isArchiveConfirming}
        workspacePath={task.workspacePath}
        workspaceIdentity={task.workspaceIdentity}
        {...(remoteSessionId ? { remoteSessionId } : {})}
      />
    ) : null;
  const taskActionGroupNode =
    fileTreeActionNode || archiveActionNode || forgeStatusActionNode ? (
      <span data-task-row-actions="true" className="flex shrink-0 items-center gap-0.5">
        {forgeStatusActionNode}
        {fileTreeActionNode}
        {archiveActionNode}
      </span>
    ) : null;
  const pinActionButton = (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      disabled={workspaceActionsDisabled}
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={handleTogglePin}
      className="inline-flex size-4 min-w-0 rounded-sm p-0 text-foreground-subtle !bg-transparent hover:text-foreground"
      aria-label={intl.formatMessage({
        id: isPinned ? "taskList.unpin" : "taskList.pin",
      })}
    >
      <Pin className="size-4" />
    </Button>
  );
  // hover:none Only to the right side task actions It is permanent; if it is taken over leading The shell,
  // Touch screen errors, unread and loading The state will be Pin permanent replacement.
  const shouldRenderPinAction =
    showPinAction && (showPinnedState || shouldSuppressWorkspaceTaskMetadata);
  return (
    <TaskRowHoverCard task={task} title={taskTitle} disabled={isHoverNone}>
    <li
      ref={itemRef}
      data-testid={testId(TID_TASK_ITEM, task.taskId)}
      data-task-item-key={taskItemKey}
      data-sidebar-task-row="true"
      data-archive-confirming-task-id={isArchiveConfirming ? task.taskId : undefined}
      data-task-depth={nesting && nesting.depth > 0 ? nesting.depth : undefined}
      style={nesting && nesting.depth > 0 ? { paddingLeft: `${0.625 + nesting.depth * 1}rem` } : undefined}
      data-selected={triage.isSelected ? "true" : undefined}
      // A list item has no selected state in ARIA; the open task is the current page and the
      // triage selection is spoken by the visually hidden state text below.
      aria-current={isActive ? "page" : undefined}
      onClick={(event) => {
        if (!triage.handleClick(event)) handleSelect();
      }}
      onContextMenu={handleContextMenu}
      draggable={canDragToWorkbench || triage.isReorderable}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragOver={triage.handleDragOver}
      onDragLeave={triage.handleDragLeave}
      onDrop={triage.handleDrop}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onFocusCapture={() => setFocusActionsVisible(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setFocusActionsVisible(false);
        }
      }}
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) {
          return;
        }
        if (triage.handleKeyDown(event)) {
          return;
        }
        // Row 3146: browse the list from the keyboard. Arrows move between rows without opening one,
        // Right and Left expand and collapse a parent, F2 renames, Shift+F10 opens the task menu.
        const rowKey = resolveSidebarRowKey(event);
        if (rowKey) {
          const row = event.currentTarget;
          if (rowKey === "previous" || rowKey === "next") {
            if (moveSidebarRowFocus(row, rowKey === "next" ? 1 : -1)) event.preventDefault();
            return;
          }
          if ((rowKey === "expand" && nesting && nesting.childCount > 0 && !nesting.expanded) || (rowKey === "collapse" && nesting && nesting.childCount > 0 && nesting.expanded)) {
            event.preventDefault();
            nesting.onToggle(task.taskId);
            return;
          }
          if (rowKey === "rename") {
            event.preventDefault();
            onStartRenameTask(task.taskId, task.title);
            return;
          }
          if (rowKey === "menu") {
            event.preventDefault();
            const rect = row.getBoundingClientRect();
            row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rect.left + 24, clientY: rect.top + rect.height / 2 }));
            return;
          }
        }
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          handleSelect();
        }
      }}
      className={cn(
        "group/task-item flex min-h-8 cursor-pointer gap-2 rounded-lg pr-2 py-1 transition-[background-color,border-color,box-shadow]",
        variant === "timeline" ? "pl-2.5" : "pl-5",
        // The default 32px The time front slot is in the whole line; the long out of the workflow running back line is two lines of vertical slope, the slot is changed to the matching first line.
        variant === "timeline"
          ? "items-start py-1.5"
          : hasWorkflowRunLines
            ? "items-start"
            : "items-center",
        // Tonal pill selection (phase 2b): raised surface in light, fill-only tonal lift in dark; matches Tools rows.
        isActive || triage.isSelected ? "sidebar-row-selected font-medium" : "hover:bg-hover",
        "relative",
        triage.dropPlacement === "before" && "shadow-[inset_0_2px_0_0_var(--color-ring)]",
        triage.dropPlacement === "after" && "shadow-[inset_0_-2px_0_0_var(--color-ring)]",
        triage.dropPlacement === "into" && "ring-1 ring-inset ring-ring",
      )}
    >
      {/* List items use rounded container cards with surface hover styles rather than border dividers. */}
      {nesting && nesting.childCount > 0 ? (
        <button
          type="button"
          // Positioned in the row's leading space so the parent's title stays aligned with its siblings.
          className="absolute top-1/2 flex size-4 -translate-y-1/2 items-center justify-center rounded text-foreground-subtle hover:text-foreground"
          style={{ left: `${0.125 + Math.max(0, nesting.depth)}rem` }}
          aria-expanded={nesting.expanded}
          aria-label={intl.formatMessage(
            { id: nesting.expanded ? "taskList.nested.collapse" : "taskList.nested.expand" },
            { count: String(nesting.childCount) },
          )}
          data-testid={testId("task-nested-toggle", task.taskId)}
          onClick={(event) => {
            event.stopPropagation();
            nesting.onToggle(task.taskId);
          }}
        >
          <ChevronRight className={cn("size-3.5 transition-transform", nesting.expanded && "rotate-90")} />
        </button>
      ) : null}

      {leadingIndicator === "unread" || showTimelineIdleIndicator || shouldRenderPinAction ? (
        <div
          className={cn(
            "relative flex size-4 shrink-0 items-center justify-center",
            // The line is a vertical line (titled line) + Running line) when the front slot match the first line rather than the whole line: default 24px First in residence = Stay up 4px.
            variant === "timeline" ? "mt-0.5" : hasWorkflowRunLines ? "mt-1" : undefined,
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              "flex size-4 items-center justify-center transition-opacity",
              shouldRenderPinAction && "hidden",
            )}
          >
            {leadingIndicator === "unread" ? (
              <span
                data-unread-indicator="true"
                className="h-1.5 w-1.5 rounded-full bg-sky-500 dark:bg-sky-400"
              />
            ) : showTimelineIdleIndicator ? (
              <span data-idle-indicator="true" className="h-1.5 w-1.5 rounded-full bg-border" />
            ) : null}
          </span>
          {shouldRenderPinAction ? (
            <ControlHintTooltip
              title={
                workspaceActionsDisabledReason ??
                intl.formatMessage({
                  id: isPinned ? "taskList.unpin" : "taskList.pin",
                })
              }
              side="top"
              align="center"
            >
              {pinActionButton}
            </ControlHintTooltip>
          ) : null}
        </div>
      ) : null}
      {taskRowStateText ? (
        <span className="sr-only" data-task-row-state-text="true">
          {taskRowStateText}
        </span>
      ) : null}

      {variant === "timeline" ? (
        <div className="relative flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <TaskColorBadge task={task} />
            <TaskIconBadge task={task} />
              <TaskCompletedBadge task={task} />
            <TaskTitleOverflowText
              className={cn(
                "text-ui-base",
                isActive || triage.isSelected || leadingIndicator === "unread"
                  ? "font-medium text-foreground"
                  : "font-normal text-foreground-subtle group-hover/task-item:text-foreground",
              )}
              title={taskTitleWithChanges}
            >
              {/* workspace/timeline task Used before the title truncate, It will be displayed at the end of the long title;
                      grouped task It is changed to the right side. here united task The list title flows out of the strategy to avoid the appearance of two cuts in the same side bar. */}
              {taskTitle}
            </TaskTitleOverflowText>
            <TaskParentFolderBadge task={task} />
            {task.pendingInteraction ? (
              <TaskInteractionBadge
                interaction={task.pendingInteraction}
                formatMessage={(id) => intl.formatMessage({ id })}
                onSnoozeCountdown={snoozeInteractionAutoResolution}
              />
            ) : taskAttentionDisplay ? (
              taskAttentionNode
            ) : null}
          </div>
          <div className="flex min-w-0 items-center justify-between gap-2 text-ui-base text-foreground-subtle h-6">
            <div className="flex min-w-0 items-center gap-1.5">
              <HostColorChip workspaceIdentity={task.workspaceIdentity} hostLabel={workspaceLabel} />
              <span className="truncate">{workspaceLabel}</span>
              <TaskCollectionChip task={task} />
            </div>
            <div className="ml-auto flex shrink-0 items-center justify-end gap-1.5">
              {!hasPendingInteraction ? (
                <span
                  data-task-row-metadata="true"
                  className={cn(
                    "flex items-center gap-1.5",
                    isArchiveConfirming || shouldSuppressWorkspaceTaskMetadata
                      ? "hidden"
                      : undefined,
                  )}
                >
                  {changeSummaryNode}
                  {changeSummaryNode ? (
                    <span aria-hidden="true" className="shrink-0 text-foreground-subtlest">
                      ·
                    </span>
                  ) : null}
                  <PullRequestWatchBadge
                    workspacePath={task.workspacePath}
                    workspaceIdentity={task.workspaceIdentity}
                    taskId={task.taskId}
                    compact
                  />
                  <GitLabMergeRequestBadge
                    workspacePath={task.workspacePath}
                    workspaceIdentity={task.workspaceIdentity}
                    remoteSessionId={remoteSessionId}
                    compact
                    checkedOnly
                  />
                  {isTaskCron ? (
                    // timely task icon Can not occupy the left-side state tank; not read, running, put up hover They will take over there.
                    // It is set in front of time, and grouped task row The data position is consistent, and the status will not be lost when it changes.
                    <Clock
                      data-cron-task-icon="true"
                      aria-label={intl.formatMessage({
                        id: "taskList.cronTaskLabel",
                      })}
                      className="size-3.5 shrink-0"
                    />
                  ) : null}
                  {taskStatusNode ?? (taskTimeLabel ? <span className="mr-1">{taskTimeLabel}</span> : null)}
                </span>
              ) : null}
              {taskActionGroupNode}
            </div>
          </div>
          {workflowRunLinesNode}
        </div>
      ) : (
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="relative flex min-h-6 min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-hidden">
              <TaskColorBadge task={task} />
              <TaskIconBadge task={task} />
              <TaskCompletedBadge task={task} />
              <p
                data-sidebar-task-title=""
                className={cn(
                  "min-w-0 flex-1 line-clamp-2 text-ui-base leading-snug",
                  isActive || triage.isSelected || leadingIndicator === "unread"
                    ? "font-medium text-foreground"
                    : "font-normal text-foreground-subtle group-hover/task-item:text-foreground",
                )}
                title={taskTitleWithChanges}
              >
                {taskTitle}
              </p>
              <TaskParentFolderBadge task={task} />
              {changeSummaryNode ? (
                <span
                  className={cn(
                    isArchiveConfirming || shouldSuppressWorkspaceTaskMetadata
                      ? "hidden"
                      : undefined,
                  )}
                >
                  {changeSummaryNode}
                </span>
              ) : null}
              {task.pendingInteraction ? (
                <TaskInteractionBadge
                  interaction={task.pendingInteraction}
                  formatMessage={(id) => intl.formatMessage({ id })}
                  onSnoozeCountdown={snoozeInteractionAutoResolution}
                />
              ) : taskAttentionDisplay ? (
                taskAttentionNode
              ) : null}
            </div>

            {!hasPendingInteraction &&
            !(isArchiveConfirming || shouldSuppressWorkspaceTaskMetadata) ? (
              <TaskCollectionChip task={task} />
            ) : null}
            {!hasPendingInteraction ? (
              // When an interaction badge occupies the right side, hide the relative timestamp to prevent crowding the title.
              <span
                data-task-row-metadata="true"
                className={cn(
                  "flex shrink-0 items-center gap-1 whitespace-nowrap pl-1 text-ui-sm text-foreground-subtle",
                  isArchiveConfirming || shouldSuppressWorkspaceTaskMetadata ? "hidden" : undefined,
                )}
              >
                {/* Derived PR status of a watched task (specs/pull-request-watch.md). */}
                <PullRequestWatchBadge
                  workspacePath={task.workspacePath}
                  workspaceIdentity={task.workspaceIdentity}
                  taskId={task.taskId}
                  compact
                />
                <GitLabMergeRequestBadge
                  workspacePath={task.workspacePath}
                  workspaceIdentity={task.workspaceIdentity}
                  remoteSessionId={remoteSessionId}
                  compact
                  checkedOnly
                />
                {isTaskCron ? (
                  // timely task icon the data that is attributed to the timeline, not the left-sided status; otherwise unread/loading sets icon to cover it.
                  <Clock
                    data-cron-task-icon="true"
                    aria-label={intl.formatMessage({
                      id: "taskList.cronTaskLabel",
                    })}
                    className="size-3.5 shrink-0"
                  />
                ) : null}
                {taskStatusNode ?? (isActive ? null : taskTimeLabel)}
              </span>
            ) : null}

            {taskActionGroupNode}
          </div>
          {workflowRunLinesNode}
        </div>
      )}
    </li>
    </TaskRowHoverCard>
  );
}, areTaskListItemPropsEqual);

MemoTaskItem.displayName = "MemoTaskItem";

export function TaskListItemContextMenuContent({
  workspacePath,
  remoteSessionId,
  task,
  isPinned,
  intl,
  onTogglePinTask,
  onStartRenameTask,
  onArchiveTask,
  onMarkTaskAsUnread,
  onRenameTaskTitle,
  disableTaskActions = false,
  disabledReason,
}: {
  workspacePath: string;
  remoteSessionId?: string;
  task: OrvletTaskMeta;
  isPinned: boolean;
  intl: TaskListItemIntl;
  onTogglePinTask: (taskId: string, pinned: boolean) => void;
  onStartRenameTask: (taskId: string, currentTitle: string) => void;
  onArchiveTask: (taskId: string) => void;
  onMarkTaskAsUnread: (taskId: string) => void;
  /** Row 3144: renames the task with a generated title; absent where Regenerate title is not offered. */
  onRenameTaskTitle?: (taskId: string, title: string) => Promise<unknown>;
  disableTaskActions?: boolean;
  disabledReason?: string;
}) {
  const titleAgent = useOrvletAgentService(workspacePath, remoteSessionId, task.workspaceIdentity);
  const settingsForTitle = useOptionalSettingsSnapshot();
  const titleKey = `${task.workspaceIdentity?.trim() || workspacePath}:${task.taskId}`;
  const regeneratingTitle = useSyncExternalStore(subscribeTitleRegeneration, () => isRegeneratingTitle(titleKey), () => false);
  const handleRegenerateTitle = onRenameTaskTitle
    ? () => {
        const instructions = resolveTitleInstructions({
          device: settingsForTitle?.titleInstructions,
          project: settingsForTitle?.projectSettingOverrides?.[task.workspaceIdentity?.trim() || workspacePath]?.titleInstructions,
        });
        void regenerateTaskTitle(
          {
            readSession: (params) => titleAgent.readSession(params),
            generateWorkspaceText: (params) => titleAgent.generateWorkspaceText(params),
            renameTask: onRenameTaskTitle,
            notify: (message) => toast(message),
          },
          {
            workspacePath,
            ...(task.workspaceIdentity?.trim() ? { workspaceIdentity: task.workspaceIdentity.trim() } : {}),
            ...(remoteSessionId ? { remoteSessionId } : {}),
            sessionId: task.taskId,
            taskKey: titleKey,
          },
          instructions,
        );
      }
    : undefined;
  const workspaceActionsDisabled = useOptionalTabStore(
    (state) =>
      disableTaskActions || isWorkspaceReadOnly(state, task.workspacePath, task.workspaceIdentity),
  );
  const workspaceActionsDisabledReason = workspaceActionsDisabled
    ? (disabledReason ?? intl.formatMessage({ id: "workspaceSidebar.unavailableLocalDirectory" }))
    : undefined;
  // "Open in split pane" is only available in desktop shell environments (provided via WorkspaceShellLayout).
  const splitPaneEntry = useV4SplitPaneEntry();
  const splitPaneEntryEnabled = splitPaneEntry.enabled;
  const splitPaneTarget = useMemo(
    () => ({
      workspacePath,
      ...(task.workspaceIdentity?.trim() ? { workspaceIdentity: task.workspaceIdentity } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
      sessionId: task.taskId,
    }),
    [remoteSessionId, task.taskId, task.workspaceIdentity, workspacePath],
  );
  // current focused session, There is already group and pane The upper unification shell owner the judgment; row No more direct writing layout store.
  const canOpenInSplitPane = splitPaneEntry.canOpenSession(splitPaneTarget);
  const platform = useOptionalPlatform();
  const openInNewWindow = buildOpenTaskInNewWindowHandler(platform, {
    taskId: task.taskId,
    workspacePath: task.workspacePath || workspacePath,
    workspaceIdentity: task.workspaceIdentity,
    remoteSessionId,
    title: task.title,
  });
  const openIssue = useIssueReporter();
  const {
    taskSessionFile,
    taskNativeSessionLogFile,
    fileManagerLabel,
    handleCopyText,
    handleOpenTaskPathInFileManager,
  } = useTaskListItemContextActions({
    workspacePath,
    remoteSessionId,
    workspaceIdentity: task.workspaceIdentity,
    taskId: task.taskId,
    provider: task.provider,
    intl,
    // row Class menu has been aggregated into list-level single cases, and the component is loaded only when the menu is really opened.
    // The route is detected and provider Configuration detection can run directly with the open mode, avoiding each idle row Subscription and calculation.
    loadTaskPaths: true,
  });
  const taskTitle =
    task.title ||
    intl.formatMessage({
      id: task.forkedFromTaskId ? "taskList.forkedUntitled" : "taskList.untitled",
    });

  // Collections are local task-index data; remote rows do not offer them.
  const isLocalTask = !task.workspaceIdentity?.trim() && !remoteSessionId;
  const isNoProjectTaskInMenu = useOptionalTabStore((state) =>
    Boolean(
      !task.workspaceIdentity?.trim() &&
        state.tabs.some(
          (tab) =>
            isWorkspaceTab(tab) && tab.workspacePurpose === "conversation" && tab.workspacePath === task.workspacePath,
        ),
    ),
  );
  const moveToRunnerAvailable = useMoveTaskToRunnerAvailable();
  const collections = useTaskCollectionStore((state) => state.collections);
  const taskEntityKey = buildTaskEntityKey(task);
  const currentCollectionId = useTaskCollectionStore(
    (state) => state.collectionIdByTaskKey[taskEntityKey],
  );
  const sidebarTaskActions = useSidebarTaskActions();
  const lifecycle = useTaskLifecycleActions(task, {
    remoteSessionId: remoteSessionId ?? null,
    running: task.status === "running",
  });
  const handleMoveToCollection = useCallback(
    (collectionId: string | null) => {
      // One path with Undo (specs/sidebar-organization.md, "Undo").
      void sidebarTaskActions.moveTargetsToCollection([{ task }], collectionId).catch(() => {
        toast(intl.formatMessage({ id: "taskGroup.moveFailed" }));
      });
    },
    [intl, sidebarTaskActions, task],
  );

  const confirmDialog = useConfirmDialog();
  const taskWorkspaceServices = useWorkspaceServices(
    workspacePath,
    remoteSessionId,
    task.workspaceIdentity,
  );
  const deleteMode = useDeleteMode();
  const { gitService: deleteGitService } = useServices();
  const removeThreadWorktree = useThreadWorktreeRemoval();
  const handleDeleteTask = useCallback(async () => {
    // Delete with the thread (row 3053): a managed task worktree that no other thread uses is offered for removal.
    const threadWorktree = await deleteGitService
      .getThreadWorktree({ workspacePath: task.workspacePath, taskId: task.taskId, ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}) })
      .catch(() => null);
    const offerWorktree = threadWorktree !== null && threadWorktree.sharedBy === 0;
    let removeWorktree = false;
    const confirmed = await confirmDialog({
      ...(offerWorktree
        ? { testId: "task-delete-dialog", checkbox: { label: `Also remove its worktree (branch ${threadWorktree.branch}) if nothing unsaved is in it`, onCheckedChange: (checked: boolean) => { removeWorktree = checked; } } }
        : {}),
      title: intl.formatMessage({ id: "confirmDialog.taskDeleteTitle" }, { title: taskTitle }),
      description: `${intl.formatMessage({
        id: deleteMode === "trash" ? "confirmDialog.taskDeleteDescriptionTrash" : "confirmDialog.taskDeleteDescription",
      })} ${taskDeleteForkNote(intl, { taskId: task.taskId, workspacePath: task.workspacePath, ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}) })}`,
      confirmLabel: intl.formatMessage({ id: "taskList.delete" }),
      confirmVariant: "destructive",
    });
    if (!confirmed) return;
    try {
      const result = await deleteTaskRecoverably({
        target: {
          taskId: task.taskId,
          workspacePath: task.workspacePath,
          ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
        },
        title: taskTitle,
        mode: deleteMode,
        platform,
        agentService: taskWorkspaceServices.orvletAgentService,
        deleteTask: () =>
          taskWorkspaceServices.orvletTaskService.deleteTask({
            taskId: task.taskId,
            workspacePath: task.workspacePath,
            ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
          }),
      });
      if (!result.ok) {
        toast(result.message, { variant: "warning" });
        return;
      }
      removeTaskFromTaskCaches(
        {
          workspacePath: task.workspacePath,
          workspaceIdentity: task.workspaceIdentity,
          taskId: task.taskId,
        },
        platform,
      );
      if (removeWorktree && threadWorktree) await removeThreadWorktree(deleteGitService, threadWorktree);
    } catch (error) {
      logger.error("[TaskListItem] Failed to delete task", error);
      toast(intl.formatMessage({ id: "taskList.deleteFailed" }));
    }
  }, [
    confirmDialog,
    deleteGitService,
    removeThreadWorktree,
    deleteMode,
    intl,
    platform,
    remoteSessionId,
    task.taskId,
    task.workspaceIdentity,
    task.workspacePath,
    taskTitle,
    taskWorkspaceServices.orvletAgentService,
    taskWorkspaceServices.orvletTaskService,
  ]);

  const handleOpenTaskFeedback = useCallback(async () => {
    openIssue();
    toast(intl.formatMessage({ id: "taskList.feedbackOpened" }));
  }, [
    intl,
    openIssue,
    task.taskId,
    taskNativeSessionLogFile.path,
    taskSessionFile.path,
    taskTitle,
    workspacePath,
  ]);

  return (
    <TaskListItemContextMenu
      shareWorkspaceKey={task.workspaceIdentity?.trim() || task.workspacePath}
      shareRemoteSessionId={remoteSessionId}
      intl={intl}
      onSaveAsRecipe={
        isLocalAuthoringTarget({ workspaceIdentity: task.workspaceIdentity, remoteSessionId: remoteSessionId ?? null })
          ? () =>
              requestProjectAuthoring({
                kind: "save-recipe",
                taskId: task.taskId,
                target: {
                  workspacePath: task.workspacePath,
                  ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
                },
              })
          : undefined
      }
      saveAsRecipeDisabledReason={task.status === "running" ? "Wait until the task finishes to save it as a recipe." : undefined}
      onShowWalkthrough={() =>
        requestEvidence({
          kind: "walkthrough",
          taskId: task.taskId,
          ...(taskTitle ? { title: taskTitle } : {}),
          target: {
            workspacePath: task.workspacePath,
            ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
            ...(remoteSessionId ? { remoteSessionId } : {}),
          },
        })
      }
      onReplayTask={() => requestTaskReplay(task, taskTitle, remoteSessionId, false)}
      onExportReplay={() => requestTaskReplay(task, taskTitle, remoteSessionId, true)}
      onOpenInTerminal={
        isLocalTask && task.status !== "running"
          ? () =>
              requestTerminalHandoff({
                taskId: task.taskId,
                ...(taskTitle ? { title: taskTitle } : {}),
                target: {
                  workspacePath: task.workspacePath,
                  ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
                },
              })
          : undefined
      }
      onMoveToRunner={
        isLocalTask && moveToRunnerAvailable && task.status !== "running"
          ? () =>
              requestMoveTaskToRunner({
                taskId: task.taskId,
                workspacePath: task.workspacePath || workspacePath,
                ...(taskTitle ? { title: taskTitle } : {}),
              })
          : undefined
      }
      onMoveBack={
        // An SSH runner task, routed by its own identity and remote session id.
        moveToRunnerAvailable &&
        remoteSessionId &&
        task.workspaceIdentity?.trim().startsWith("remote:ssh:") &&
        task.status !== "running"
          ? () =>
              requestMoveTaskBack({
                taskId: task.taskId,
                workspacePath: task.workspacePath || workspacePath,
                workspaceIdentity: task.workspaceIdentity!.trim(),
                remoteSessionId,
                ...(taskTitle ? { title: taskTitle } : {}),
              })
          : undefined
      }
      lifecycle={lifecycle}
      isPinned={isPinned}
      fileManagerLabel={fileManagerLabel}
      taskSessionFile={taskSessionFile}
      activeSessionId={task.taskId}
      taskNativeSessionLogFile={taskNativeSessionLogFile}
      disableTaskActions={workspaceActionsDisabled}
      disabledReason={workspaceActionsDisabledReason}
      leadingItems={
        <>
          <TaskTriageMenuItems task={task} />
          <TaskNestInFolderMenuItems task={task} />
          <TaskRestMenuItems task={task} isPinned={isPinned} setPinned={(pinned) => onTogglePinTask(task.taskId, pinned)} />
          {isNoProjectTaskInMenu && isLocalTask ? <TaskTurnIntoProjectMenuItem workspacePath={workspacePath} /> : null}
          <TaskProjectMenuItems
            task={task}
            remoteSessionId={remoteSessionId}
            isPinned={isPinned}
            disabledReason={workspaceActionsDisabledReason}
          />
          {isLocalTask ? (
            <TaskCollectionMenuItems
              intl={intl}
              collections={collections}
              currentCollectionId={currentCollectionId}
              disabledReason={workspaceActionsDisabledReason}
              onMove={handleMoveToCollection}
            />
          ) : null}
        </>
      }
      onTogglePinTask={() => {
        onTogglePinTask(task.taskId, !isPinned);
      }}
      onStartRenameTask={() => {
        onStartRenameTask(task.taskId, task.title);
      }}
      {...(handleRegenerateTitle ? { onRegenerateTitle: handleRegenerateTitle } : {})}
      {...(regeneratingTitle ? { regenerateTitleDisabledReason: "A new title is being written." } : {})}
      onArchiveTask={() => {
        onArchiveTask(task.taskId);
      }}
      onMarkTaskAsUnread={() => {
        onMarkTaskAsUnread(task.taskId);
      }}
      onOpenInSplitPane={
        splitPaneEntryEnabled
          ? () => {
              // Old entrance is written paneLayout, surrounded active group and shell navigation,
              // draft split The next regular click will be session Into it primary. United to shell controller.
              splitPaneEntry.openSession(splitPaneTarget);
            }
          : undefined
      }
      openInSplitPaneDisabled={workspaceActionsDisabled || !canOpenInSplitPane}
      onOpenInNewWindow={openInNewWindow}
      onOpenTaskFeedback={() => {
        void handleOpenTaskFeedback();
      }}
      onOpenTaskPathInFileManager={() => {
        void handleOpenTaskPathInFileManager();
      }}
      onCopyWorkspacePath={() => {
        void handleCopyText(intl.formatMessage({ id: "appHeader.copyPath" }), workspacePath);
      }}
      onCopyTaskPath={() => {
        void handleCopyText(
          intl.formatMessage({ id: "appHeader.copyTaskPath" }),
          taskSessionFile.path,
        );
      }}
      onCopyTaskLogPath={() => {
        void handleCopyText(
          intl.formatMessage({ id: "appHeader.copyLogPath" }),
          taskNativeSessionLogFile.path,
        );
      }}
      onCopySessionId={() => {
        void handleCopyText(intl.formatMessage({ id: "appHeader.copySessionId" }), task.taskId);
      }}
      onCopyTaskLink={() => {
        void handleCopyText("Copy task link", buildTaskLink({ ...task, workspacePath }));
      }}
      onShowLastModelRequest={() => {
        useLastModelRequestStore.getState().open({
          taskId: task.taskId,
          workspacePath,
          ...(remoteSessionId ? { remoteSessionId } : {}),
          ...(task.workspaceIdentity?.trim() ? { workspaceIdentity: task.workspaceIdentity.trim() } : {}),
          title: taskTitle,
        });
      }}
      onViewModelTrajectory={() => {
        // Dispatch open trajectory request to the workspace sidebar controller via trajectory store.
        useModelTrajectoryStore.getState().requestOpen({
          taskId: task.taskId,
          workspaceKey: task.workspaceIdentity?.trim() || workspacePath,
          title: taskTitle,
        });
      }}
      onDeleteTask={() => {
        void handleDeleteTask();
      }}
    />
  );
}
