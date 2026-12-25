/* eslint-disable max-lines -- grouped row At the same time carrying drag overlay With regular interactions, the status logo needs to share the same rendering meaning. */
import { TaskInteractionBadge } from "@/TaskInteractionBadge.js";
import { TaskTitleOverflowText } from "@/components/TaskTitleOverflowText.js";
import { cn } from "@/components/lib/utils.js";
import { Badge } from "@/components/ui/badge.js";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu.js";
import { toast } from "@/components/ui/toast.js";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip.js";
import { TaskWorkflowRunLines } from "@/components/workflow-run-line/TaskWorkflowRunLines.js";
import { PullRequestWatchBadge } from "@/pull-request-watch/PullRequestWatchBadge.js";
import { useIssueReporter } from "@/hooks/useIssueReporter.js";
import { useTaskInteractionAutoResolutionSnooze } from "@/hooks/useTaskInteractionAutoResolutionSnooze.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { getTaskChangeSummary } from "@/lib/taskChangeSummary.js";
import {
  deriveTaskLeadingIndicator,
  formatTaskRowStateText,
  formatTaskRelativeTime,
} from "@/lib/taskListItemPresentation.js";
import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceReadOnly } from "@/store/tabStore.js";
import { useTaskListItemContextActions } from "@/useTaskListItemContextActions.js";
import { getTaskListAttention, getTaskListRowActivity } from "@/v4/taskListRowActivity.js";
import { GroupedTaskContextMenuContent } from "@/workspace-grouped-tasks/task-context-menu-content.js";
import { TaskRowActionButton } from "@/workspace-grouped-tasks/task-row-action-button.js";
import { formatGroupedTaskHoverChangeParts } from "@/workspace-grouped-tasks/task-row-tooltip.js";
import {
  TASK_GROUP_ROW_CLASS,
  TASK_GROUP_ROW_LINE_CLASS,
  type TaskGroupMenuItem,
} from "@/workspace-grouped-tasks/types.js";
import type { UniqueIdentifier } from "@dnd-kit/core";
import { useDraggable, useDroppable } from "@dnd-kit/core";
import { isCronTask, type OrvletTaskMeta } from "@orvlet/shared";
import { ArrowUpToLine, Clock, Cloud, Folder, ListTree, LoaderIcon, X } from "lucide-react";
import type { KeyboardEvent, MouseEvent } from "react";
import { memo, useState } from "react";

function GroupedTaskRowComponent({
  task,
  currentGroupId,
  groups,
  remoteSessionId,
  activeWorkspacePath,
  activeWorkspaceIdentity,
  activeTaskId,
  workspaceLabel,
  onSelectTask,
  onCloseTask,
  onOpenFileTree,
  onMoveTaskToGroup,
  onMoveTaskToTop,
  onStartRenameTask,
  onArchiveTask,
  onMarkTaskAsUnread,
  dragId,
  dragging,
  dragOverlay,
  tooltipsDisabled,
}: {
  task: OrvletTaskMeta;
  currentGroupId?: string;
  groups: TaskGroupMenuItem[];
  remoteSessionId?: string;
  activeWorkspacePath: string;
  activeWorkspaceIdentity?: string;
  activeTaskId: string | null;
  workspaceLabel: string;
  onSelectTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
  onCloseTask: (task: OrvletTaskMeta) => void;
  onOpenFileTree?: (task: OrvletTaskMeta) => void;
  onMoveTaskToGroup: (task: OrvletTaskMeta, groupId: string | null) => void;
  onMoveTaskToTop: (task: OrvletTaskMeta) => void;
  onStartRenameTask: (task: OrvletTaskMeta) => void;
  onArchiveTask: (task: OrvletTaskMeta) => void;
  onMarkTaskAsUnread: (task: OrvletTaskMeta) => void;
  dragId?: UniqueIdentifier;
  dragging?: boolean;
  dragOverlay?: boolean;
  tooltipsDisabled?: boolean;
}) {
  const { intl } = useOrvletIntl();
  const workspaceActionsDisabled = useOptionalTabStore((state) =>
    isWorkspaceReadOnly(state, task.workspacePath, task.workspaceIdentity),
  );
  const workspaceActionsDisabledReason = workspaceActionsDisabled
    ? intl.formatMessage({ id: "workspaceSidebar.unavailableLocalDirectory" })
    : undefined;
  const snoozeInteractionAutoResolution = useTaskInteractionAutoResolutionSnooze({
    workspacePath: task.workspacePath,
    ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
    sessionId: task.taskId,
  });
  const workspaceKey = buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity);
  const taskActivity = getTaskListRowActivity(task);
  const taskAttention = getTaskListAttention(task);
  // Interactive capsules are the right-side state of the current highest priority; whether from sessions-index The summary or
  // activity attention, You should no longer match the relative time display and press the task title.
  const hasPendingInteraction = Boolean(task.pendingInteraction) || taskAttention !== null;
  // The Distance session When the document tree is opened, it will inevitably be resolver Refuse, so don’t disclose
  // invalid action; local task No need remoteSessionId, The entrance is still available.
  const canOpenFileTree =
    Boolean(onOpenFileTree) && (!task.workspaceIdentity?.trim() || Boolean(remoteSessionId));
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
  const leadingIndicator = deriveTaskLeadingIndicator(task, taskActivity);
  const taskTitle =
    task.title ||
    intl.formatMessage({
      id: task.forkedFromTaskId ? "taskList.forkedUntitled" : "taskList.untitled",
    });
  const taskChangeParts = formatGroupedTaskHoverChangeParts(getTaskChangeSummary(task));
  // A running row's spinner already says it is active now; its "now" timestamp is left out.
  const taskTimeLabel =
    leadingIndicator === "loading" ? null : formatTaskRelativeTime(task.updatedAt, intl);
  const isTaskCron = isCronTask(task);
  const isActive =
    buildTaskWorkspaceKey(activeWorkspacePath, activeWorkspaceIdentity) === workspaceKey &&
    activeTaskId === task.taskId;
  // The spinner and dots are visual only, and hover/focus hides them; this text is always present.
  const taskRowStateText = formatTaskRowStateText(leadingIndicator, false, (id) =>
    intl.formatMessage({ id }),
  );
  const taskRowStateNode = taskRowStateText ? (
    <span className="sr-only" data-task-row-state-text="true">
      {`, ${taskRowStateText}`}
    </span>
  ) : null;
  const statusDotClassName =
    leadingIndicator === "error"
      ? "bg-destructive"
      : leadingIndicator === "unread"
        ? // grouped task Not read and normally task list shared sky Color and avoid brand The color is expressed in different topics.
          "bg-sky-500 dark:bg-sky-400"
        : null;
  const canShowHoverActions = !dragOverlay;
  // Workflow operating lines: group lines are equally long under the title;
  // drag overlay It’s just a pure display, not depending on confirming side effects and clicking entrance.
  const workflowRunLinesNode =
    taskActivity?.workflowActivity && !dragOverlay ? (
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

  const taskRow = (
    <div
      role={dragOverlay ? undefined : "button"}
      tabIndex={dragOverlay ? undefined : 0}
      className={cn(
        "group/task-row",
        TASK_GROUP_ROW_CLASS,
        dragOverlay
          ? "pointer-events-none cursor-grabbing border border-border bg-background shadow-lg opacity-100"
          : "cursor-pointer",
        isActive
          ? "relative sidebar-row-selected font-medium"
          : canShowHoverActions && "hover:bg-surface-hover",
        dragging && "opacity-0",
      )}
    >
      <span className={TASK_GROUP_ROW_LINE_CLASS}>
        <TaskTitleOverflowText
          as="span"
          className={
            isActive || leadingIndicator === "unread"
              ? "font-medium text-foreground"
              : "font-normal text-foreground-subtle group-hover/task-row:text-foreground"
          }
          title={dragOverlay ? undefined : taskTitle}
        >
          {/* grouped task When the title exceeds, don’t show the missing number, the right side can keep the title continuity, and avoid the right side of the state mol information.*/}
          {taskTitle}
        </TaskTitleOverflowText>
        <span
          className={cn(
            "ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap pl-1 text-ui-sm",
            isActive ? "text-foreground/85" : "text-foreground-subtle",
          )}
        >
          {task.pendingInteraction ? (
            <TaskInteractionBadge
              interaction={task.pendingInteraction}
              formatMessage={(id) => intl.formatMessage({ id })}
              onSnoozeCountdown={dragOverlay ? undefined : snoozeInteractionAutoResolution}
            />
          ) : taskAttentionDisplay ? (
            <Badge
              className={cn(
                "h-5 border-transparent bg-success/14 px-2 text-ui-base font-medium text-success dark:bg-success/18",
                canShowHoverActions && "group-hover/task-row:hidden",
              )}
            >
              {taskAttentionDisplay}
            </Badge>
          ) : null}
          <span
            className={cn(
              "flex shrink-0 items-center gap-1",
              canShowHoverActions && "group-hover/task-row:hidden",
            )}
          >
            {leadingIndicator === "loading" ? (
              <LoaderIcon className="size-3.5 animate-spin text-foreground-subtle" />
            ) : statusDotClassName ? (
              <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
                <span className={cn("size-1.5 rounded-full", statusDotClassName)} />
              </span>
            ) : null}
            {!hasPendingInteraction && isTaskCron ? (
              // drag overlay Also reused grouped row the information; clock It is time to go ahead, not to contradict with unread points.
              <Clock
                data-cron-task-icon="true"
                aria-label={intl.formatMessage({ id: "taskList.cronTaskLabel" })}
                className="size-3.5 shrink-0"
              />
            ) : null}
            {!hasPendingInteraction ? (
              // Derived PR status of a watched task (specs/pull-request-watch.md); nothing otherwise.
              <PullRequestWatchBadge
                workspacePath={task.workspacePath}
                workspaceIdentity={task.workspaceIdentity}
                taskId={task.taskId}
                compact
              />
            ) : null}
            {!hasPendingInteraction ? (
              <span
                data-testid="task-project-badge"
                className="max-w-20 shrink truncate rounded-full bg-tag/50 px-1.5 text-ui-xs text-foreground-subtle"
                title={workspaceLabel}
              >
                {workspaceLabel}
              </span>
            ) : null}
            {!hasPendingInteraction && taskTimeLabel ? <span className="mr-1">{taskTimeLabel}</span> : null}
          </span>
        </span>
      </span>
    </div>
  );

  // DragOverlay High-frequency rendering only returns to the purely display nodes, avoiding hiding action tooltip of Radix ref The cycle and task path RPC.
  if (dragOverlay) return taskRow;

  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [taskRowHovered, setTaskRowHovered] = useState(false);
  const [taskRowFocusWithin, setTaskRowFocusWithin] = useState(false);
  const [isHoverNone] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(hover: none)").matches,
  );
  const openIssue = useIssueReporter();
  const {
    taskSessionFile,
    taskNativeSessionLogFile,
    fileManagerLabel,
    handleCopyText,
    handleOpenTaskPathInFileManager,
  } = useTaskListItemContextActions({
    workspacePath: task.workspacePath,
    remoteSessionId,
    workspaceIdentity: task.workspaceIdentity,
    taskId: task.taskId,
    provider: task.provider,
    intl,
    loadTaskPaths: contextMenuOpen,
  });
  const handleSelect = () => {
    onSelectTask(task.workspacePath, task.taskId, task.workspaceIdentity);
  };
  const handleCloseTask = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (workspaceActionsDisabled) {
      return;
    }
    onCloseTask(task);
  };
  const handleOpenFileTree = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (workspaceActionsDisabled) {
      return;
    }
    onOpenFileTree?.(task);
  };
  const handleMoveTaskToTop = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (workspaceActionsDisabled) {
      return;
    }
    onMoveTaskToTop(task);
  };
  const handleOpenTaskFeedback = async () => {
    openIssue();
    toast(intl.formatMessage({ id: "taskList.feedbackOpened" }));
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) {
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") {
      return;
    }
    event.preventDefault();
    handleSelect();
  };
  const dragDisabled = workspaceActionsDisabled || !dragId || contextMenuOpen || dragOverlay;
  const draggable = useDraggable({
    id: dragId ?? `disabled:${workspaceKey}:${task.taskId}`,
    disabled: dragDisabled,
    data: { type: "grouped-task", taskKey: dragId },
  });
  const droppable = useDroppable({
    id: dragId ?? `disabled-drop:${workspaceKey}:${task.taskId}`,
    disabled: workspaceActionsDisabled || !dragId || dragOverlay,
    data: { type: "grouped-task", taskKey: dragId },
  });

  const setTaskRowRef = (element: HTMLDivElement | null) => {
    draggable.setNodeRef(element);
    droppable.setNodeRef(element);
  };
  const groupedTaskDomKey = typeof dragId === "string" ? encodeURIComponent(dragId) : undefined;
  // CSS hidden → flex will give action trigger in pointer The size of the layout is only obtained upon arrival
  // Tooltip Portal It may be first drawn with unlocated coordinates. change to interacting state decision action Is it charged,
  // At the same time, keep the keyboard, touch device and mobile remote control active task The entrance.
  const shouldMountHoverActions =
    !task.pendingInteraction &&
    (taskRowHovered || taskRowFocusWithin || isHoverNone);
  // touch screen isHoverNone Only permanent responsibility action; Time, state and cron/off-peak Former Information
  // It should be kept, only true hover / focus Interacting place to avoid the phone end permanently losing the task status.
  const shouldSuppressTaskMetadata = taskRowHovered || taskRowFocusWithin;

  const interactiveTaskRow = (
    <div
      ref={setTaskRowRef}
      {...draggable.attributes}
      {...draggable.listeners}
      role="button"
      tabIndex={0}
      data-sidebar-task-row="true"
      aria-current={isActive ? "page" : undefined}
      onClick={handleSelect}
      onKeyDown={handleKeyDown}
      onMouseEnter={() => setTaskRowHovered(true)}
      onMouseLeave={() => setTaskRowHovered(false)}
      onFocusCapture={() => setTaskRowFocusWithin(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setTaskRowFocusWithin(false);
        }
      }}
      data-grouped-task-key={groupedTaskDomKey}
      className={cn(
        "group/task-row",
        TASK_GROUP_ROW_CLASS,
        "cursor-pointer",
        isActive
          ? "relative sidebar-row-selected font-medium"
          : "hover:bg-surface-hover",
        dragging && "opacity-0",
      )}
    >
      <span className={TASK_GROUP_ROW_LINE_CLASS}>
        <TaskTitleOverflowText as="span" className="text-foreground" title={taskTitle}>
          {/* grouped task When the title exceeds, don’t show the missing number, the right side can keep the title continuity, and avoid the right side of the state mol information.*/}
          {taskTitle}
        </TaskTitleOverflowText>
        {taskRowStateNode}
        <span
          className={cn(
            "ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap pl-1 text-ui-sm",
            isActive ? "text-foreground/85" : "text-foreground-subtle",
          )}
        >
          {task.pendingInteraction ? (
            <TaskInteractionBadge
              interaction={task.pendingInteraction}
              formatMessage={(id) => intl.formatMessage({ id })}
              onSnoozeCountdown={snoozeInteractionAutoResolution}
            />
          ) : taskAttentionDisplay && !shouldSuppressTaskMetadata ? (
            <Badge className="h-5 border-transparent bg-success/14 px-2 text-ui-base font-medium text-success dark:bg-success/18">
              {taskAttentionDisplay}
            </Badge>
          ) : null}
          {!shouldSuppressTaskMetadata ? (
            <span className="flex shrink-0 items-center gap-1">
              {leadingIndicator === "loading" ? (
                <LoaderIcon className="size-3.5 animate-spin text-foreground-subtle" />
              ) : statusDotClassName ? (
                <span
                  aria-hidden="true"
                  className="flex size-4 shrink-0 items-center justify-center"
                >
                  <span className={cn("size-1.5 rounded-full", statusDotClassName)} />
                </span>
              ) : null}
              {!hasPendingInteraction && isTaskCron ? (
                // can interact grouped row before the rendering clock, causes Projects No timely task in the group icon.
                // Here and Normal task list It’s still in front of time and is no longer unread/Operating state is over.
                <Clock
                  data-cron-task-icon="true"
                  aria-label={intl.formatMessage({ id: "taskList.cronTaskLabel" })}
                  className="size-3.5 shrink-0"
                />
              ) : null}
              {!hasPendingInteraction ? (
              <PullRequestWatchBadge
                workspacePath={task.workspacePath}
                workspaceIdentity={task.workspaceIdentity}
                taskId={task.taskId}
                compact
              />
              ) : null}
              {!hasPendingInteraction ? (
              <span
                data-testid="task-project-badge"
                className="max-w-20 shrink truncate rounded-full bg-tag/50 px-1.5 text-ui-xs text-foreground-subtle"
                title={workspaceLabel}
              >
                {workspaceLabel}
              </span>
            ) : null}
            {!hasPendingInteraction && taskTimeLabel ? <span className="mr-1">{taskTimeLabel}</span> : null}
            </span>
          ) : null}
          {shouldMountHoverActions ? (
            <span className="flex shrink-0 items-center gap-0.5">
              {canOpenFileTree ? (
                <TaskRowActionButton
                  label={intl.formatMessage({ id: "git.action.showTree" })}
                  onClick={handleOpenFileTree}
                  showTooltip
                  disabledReason={workspaceActionsDisabledReason}
                >
                  <ListTree className="size-3.5" />
                </TaskRowActionButton>
              ) : null}
              <TaskRowActionButton
                label={intl.formatMessage({ id: "taskGroup.moveToTop" })}
                onClick={handleMoveTaskToTop}
                showTooltip
                disabledReason={workspaceActionsDisabledReason}
              >
                <ArrowUpToLine className="size-3.5" />
              </TaskRowActionButton>
              <TaskRowActionButton
                label={intl.formatMessage({ id: "common.close" })}
                onClick={handleCloseTask}
                showTooltip
                disabledReason={workspaceActionsDisabledReason}
              >
                <X className="size-3.5" />
              </TaskRowActionButton>
            </span>
          ) : null}
        </span>
      </span>
      {workflowRunLinesNode}
    </div>
  );

  // grouped row It cannot be originated button Carry a whole line; in the line there are menus, closed, document trees, etc button, The external level continues role=button, Avoid embedded button Destroy the keyboard and the right key menu.
  return (
    <ContextMenu onOpenChange={setContextMenuOpen}>
      {tooltipsDisabled ? (
        // overlay The truth is the truth below row It may still be Radix Identify for hover, skip TooltipTrigger Avoid the bottom row or action The suspension is suggested.
        <ContextMenuTrigger asChild>{interactiveTaskRow}</ContextMenuTrigger>
      ) : (
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <ContextMenuTrigger asChild>{interactiveTaskRow}</ContextMenuTrigger>
            </TooltipTrigger>
            <TooltipContent side="right" align="center" sideOffset={6}>
              {remoteSessionId ? (
                <Cloud aria-hidden="true" className="size-3.5 shrink-0" />
              ) : (
                <Folder aria-hidden="true" className="size-3.5 shrink-0" />
              )}
              <span className="min-w-0 max-w-48 truncate">{workspaceLabel}</span>
              {taskChangeParts.length > 0 ? (
                <>
                  <span className="text-tooltip-foreground/60">·</span>
                  <span className="inline-flex shrink-0 items-center gap-1">
                    {taskChangeParts.map((part) => (
                      <span
                        key={part}
                        className={part.startsWith("+") ? "text-diff-added" : "text-diff-removed"}
                      >
                        {part}
                      </span>
                    ))}
                  </span>
                </>
              ) : null}
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}
      {contextMenuOpen ? (
        // Right key menu content Radix Presence/Portal, During the drawing weight, the constant drawing will trigger the embedded upgrade cycle; the content is drawn only when the menu is opened, and the trail is not drawn to avoid the drawing process task path RPC.
        <GroupedTaskContextMenuContent
          task={task}
          currentGroupId={currentGroupId}
          groups={groups}
          intl={intl}
          fileManagerLabel={fileManagerLabel}
          taskSessionFile={taskSessionFile}
          taskNativeSessionLogFile={taskNativeSessionLogFile}
          onMoveTaskToGroup={onMoveTaskToGroup}
          onMoveTaskToTop={onMoveTaskToTop}
          onStartRenameTask={onStartRenameTask}
          onArchiveTask={onArchiveTask}
          onMarkTaskAsUnread={onMarkTaskAsUnread}
          onOpenTaskPathInFileManager={() => void handleOpenTaskPathInFileManager()}
          onCopyText={(label, text) => void handleCopyText(label, text)}
          onOpenTaskFeedback={() => void handleOpenTaskFeedback()}
          disabledReason={workspaceActionsDisabledReason}
        />
      ) : null}
    </ContextMenu>
  );
}
export const GroupedTaskRow = memo(GroupedTaskRowComponent);
