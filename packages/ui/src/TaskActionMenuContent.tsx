/* eslint-disable max-lines -- the task menu is one list of rows; rows add entries here */
import {
  Archive,
  ArrowRight,
  CalendarClock,
  CheckCheck,
  Code,
  Copy,
  Download,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  Link,
  ListChecks,
  Mail,
  MessageCirclePlus,
  MessageSquare,
  MoreHorizontal,
  Package,
  PanelRight,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Share2,
  Sparkles,
  SquareArrowOutUpRight,
  Trash2,
} from "lucide-react";
import {
  TID_TASK_MENU_COPY_MARKDOWN,
  TID_TASK_MENU_EXPORT,
  TID_V4_TASK_OPEN_IN_SPLIT,
} from "@orvlet/shared";
import type { TaskActionMenuContentProps } from "./taskActionMenuTypes.js";
import { createTaskMenuRenderer } from "./taskActionMenuRendering.js";
import { OPEN_IN_RIGHT_PANE_LABEL } from "@/lib/paneMenuLabels.js";
export type { TaskActionMenuSubComponents } from "./taskActionMenuTypes.js";

export function TaskActionMenuContent({
  intl,
  isPinned,
  fileManagerLabel,
  taskSessionFile,
  activeSessionId,
  taskNativeSessionLogFile,
  disableTaskActions = false,
  disableTaskTargetActions = false,
  disablePinTaskAction = false,
  disabledReason,
  hideMobileUnsupportedActions = false,
  Item,
  Separator,
  onTogglePinTask,
  onStartRenameTask,
  onRegenerateTitle,
  regenerateTitleDisabledReason,
  onArchiveTask,
  onMarkTaskAsUnread,
  onStartSideChat,
  sideChatDisabledReason,
  onContinueInNewChat,
  continueInNewChatDisabledReason,
  onContinueInNewWorktree,
  continueInNewWorktreeDisabledReason,
  continueInProjects,
  onContinueInProject,
  continueInProjectDisabledReason,
  onScheduleTask,
  scheduleTaskDisabledReason,
  onOpenInSplitPane,
  openInSplitPaneDisabled = false,
  openInSplitPaneLabel = OPEN_IN_RIGHT_PANE_LABEL,
  openInSplitPaneDisabledReason,
  onOpenInNewWindow,
  onOpenTaskFeedback,
  onOpenTaskPathInFileManager,
  fileManagerDisabledReason,
  openInItems,
  onCopyWorkspacePath,
  onCopyTaskPath,
  onCopyTaskLogPath,
  onCopySessionId,
  onCopyTaskLink,
  onViewModelTrajectory,
  onShowLastModelRequest,
  onDeleteTask,
  onCopyConversationAsMarkdown,
  onExportConversation,
  onOpenDeliverables,
  onPublishConversation,
  onShareReadOnlyLink,
  onSaveAsRecipe,
  saveAsRecipeDisabledReason,
  onShowWalkthrough,
  replayItems,
  advancedItems: additionalAdvancedItems,
  lifecycle,
  SubMenu,
}: TaskActionMenuContentProps) {
  const taskTargetActionsDisabled = disableTaskActions || disableTaskTargetActions;
  const t = (id: string) => intl.formatMessage({ id });
  const taskPathDisabled =
    taskTargetActionsDisabled || taskSessionFile.loading || !taskSessionFile.path;
  const logPathDisabled =
    taskTargetActionsDisabled || taskNativeSessionLogFile.loading || !taskNativeSessionLogFile.path;
  const sessionDisabled = taskTargetActionsDisabled || !activeSessionId;
  const targetReason = taskTargetActionsDisabled ? disabledReason : undefined;
  const sessionReason =
    targetReason ?? (!activeSessionId ? t("taskList.disabled.noSession") : undefined);

  const { action, submenu } = createTaskMenuRenderer({ Item, SubMenu });

  const developerItems = (
    <>
      {action(t("appHeader.copyTaskPath"), onCopyTaskPath, {
        disabled: taskPathDisabled,
        reason:
          targetReason ??
          t(taskSessionFile.loading ? "taskList.disabled.loading" : "taskList.disabled.noTaskFile"),
      })}
      {action(t("appHeader.copyLogPath"), onCopyTaskLogPath, {
        // A running task can expose its real log path before the file is closed.
        disabled: logPathDisabled,
        reason:
          targetReason ??
          t(
            taskNativeSessionLogFile.loading
              ? "taskList.disabled.loading"
              : "taskList.disabled.noLogFile",
          ),
      })}
      {onCopySessionId
        ? action(t("appHeader.copySessionId"), onCopySessionId, {
            disabled: sessionDisabled,
            reason: sessionReason,
          })
        : null}
      {onViewModelTrajectory
        ? action(t("taskList.viewModelTrajectory"), onViewModelTrajectory, {
            disabled: sessionDisabled,
            reason: sessionReason,
          })
        : null}
      {onShowLastModelRequest
        ? action(t("taskList.showLastModelRequest"), onShowLastModelRequest, {
            disabled: sessionDisabled,
            reason: sessionReason,
          })
        : null}
    </>
  );

  const advancedItems = (
    <>
      {additionalAdvancedItems}
      {additionalAdvancedItems ? <Separator /> : null}
      {action(t("taskList.markAsUnread"), onMarkTaskAsUnread, {
        icon: Mail,
        disabled: taskTargetActionsDisabled,
        reason: targetReason,
      })}
      {lifecycle
        ? action(
            t(
              lifecycle.isCompleted
                ? "taskQuickActions.markNotCompleted"
                : "taskQuickActions.markCompleted",
            ),
            lifecycle.onToggleCompleted,
            {
              icon: CheckCheck,
              disabled: taskTargetActionsDisabled,
              reason: targetReason,
              testId: "task-menu-toggle-completed",
            },
          )
        : null}
      {lifecycle?.onTurnIntoSkill
        ? action(t("taskQuickActions.turnIntoSkill"), lifecycle.onTurnIntoSkill, {
            icon: Sparkles,
            disabled: disableTaskActions || Boolean(lifecycle.turnIntoSkillDisabledReason),
            reason: disableTaskActions ? disabledReason : lifecycle.turnIntoSkillDisabledReason,
            testId: "task-menu-turn-into-skill",
          })
        : null}
      {onShowWalkthrough
        ? action("Walkthrough…", onShowWalkthrough, {
            icon: ListChecks,
            disabled: disableTaskActions,
            reason: disabledReason,
            testId: "task-menu-walkthrough",
          })
        : null}
      {replayItems}
      {onExportConversation
        ? action(t("conversationExport.exportEllipsis"), onExportConversation, {
            icon: Download,
            disabled: disableTaskActions,
            reason: disabledReason,
            testId: TID_TASK_MENU_EXPORT,
          })
        : null}
      {onOpenDeliverables
        ? action("Deliverables…", onOpenDeliverables, {
            icon: Package,
            disabled: disableTaskActions,
            reason: disabledReason,
            testId: "task-menu-deliverables",
          })
        : null}
      {onSaveAsRecipe
        ? action("Save as recipe…", onSaveAsRecipe, {
            icon: FileText,
            disabled: disableTaskActions || Boolean(saveAsRecipeDisabledReason),
            reason: disableTaskActions ? disabledReason : saveAsRecipeDisabledReason,
            testId: "task-menu-save-as-recipe",
          })
        : null}
      <Separator />
      {submenu(t("taskList.developer"), Code, developerItems)}
      {onOpenTaskFeedback ? (
        <>
          <Separator />
          {action(t("taskList.feedback"), onOpenTaskFeedback, {
            icon: MessageSquare,
            disabled: taskTargetActionsDisabled,
            reason: targetReason,
          })}
        </>
      ) : null}
    </>
  );

  return (
    <>
      {action(t("taskList.rename"), onStartRenameTask, {
        icon: Pencil,
        disabled: taskTargetActionsDisabled,
        reason: targetReason,
      })}
      {onRegenerateTitle
        ? action("Regenerate title", onRegenerateTitle, {
            icon: RefreshCw,
            disabled: taskTargetActionsDisabled || Boolean(regenerateTitleDisabledReason),
            reason: targetReason ?? regenerateTitleDisabledReason,
            testId: "task-menu-regenerate-title",
          })
        : null}
      {action(t(isPinned ? "taskList.unpin" : "taskList.pin"), onTogglePinTask, {
        icon: isPinned ? PinOff : Pin,
        disabled: taskTargetActionsDisabled || disablePinTaskAction,
        reason: targetReason ?? (disablePinTaskAction ? t("taskList.disabled.loading") : undefined),
      })}
      {onStartSideChat ||
      onContinueInNewChat ||
      onContinueInNewWorktree ||
      onContinueInProject ||
      onScheduleTask ? (
        <Separator />
      ) : null}
      {onStartSideChat
        ? action("Side chat", onStartSideChat, {
            icon: MessageCirclePlus,
            disabled: sessionDisabled || Boolean(sideChatDisabledReason),
            reason: sessionReason ?? sideChatDisabledReason,
            testId: "task-menu-side-chat",
          })
        : null}
      {onContinueInNewChat || onContinueInNewWorktree || onContinueInProject
        ? submenu(
            "Continue in",
            ArrowRight,
            <>
              {onContinueInNewChat
                ? action("New chat", onContinueInNewChat, {
                    icon: MessageSquare,
                    disabled: sessionDisabled || Boolean(continueInNewChatDisabledReason),
                    reason: sessionReason ?? continueInNewChatDisabledReason,
                    testId: "task-menu-continue-chat",
                  })
                : null}
              {onContinueInNewWorktree
                ? action("New worktree…", onContinueInNewWorktree, {
                    icon: GitBranch,
                    disabled: sessionDisabled || Boolean(continueInNewWorktreeDisabledReason),
                    reason: sessionReason ?? continueInNewWorktreeDisabledReason,
                    testId: "task-menu-continue-worktree",
                  })
                : null}
              {onContinueInProject && continueInProjects && continueInProjects.length > 0
                ? submenu(
                    "Another project",
                    Folder,
                    <>
                      {continueInProjects.map((project) => (
                        <span key={project.identity} className="contents">
                          {action(project.label, () => onContinueInProject(project.identity), {
                            icon: Folder,
                            disabled: sessionDisabled || Boolean(continueInProjectDisabledReason),
                            reason: sessionReason ?? continueInProjectDisabledReason,
                            testId: `task-menu-continue-project-${project.identity}`,
                          })}
                        </span>
                      ))}
                    </>,
                  )
                : null}
            </>,
          )
        : null}
      {onScheduleTask
        ? action("Schedule…", onScheduleTask, {
            icon: CalendarClock,
            disabled: sessionDisabled || Boolean(scheduleTaskDisabledReason),
            reason: sessionReason ?? scheduleTaskDisabledReason,
            testId: "task-menu-schedule",
          })
        : null}
      <Separator />
      {onPublishConversation
        ? action("Share…", onPublishConversation, {
            icon: Share2,
            disabled: disableTaskActions,
            reason: disabledReason,
            testId: "task-menu-publish",
          })
        : null}
      {onShareReadOnlyLink
        ? action("Share read-only link…", onShareReadOnlyLink, {
            icon: Link,
            disabled: disableTaskActions,
            reason: disabledReason,
            testId: "task-menu-read-only-share",
          })
        : null}
      {submenu(
        "Copy",
        Copy,
        <>
          {onCopyTaskLink
            ? action("Task link", onCopyTaskLink, {
                icon: Link,
                disabled: sessionDisabled,
                reason: sessionReason,
                testId: "task-copy-link",
              })
            : null}
          {onCopyConversationAsMarkdown
            ? action(t("conversationExport.copyAsMarkdown"), onCopyConversationAsMarkdown, {
                icon: FileText,
                disabled: disableTaskActions,
                reason: disabledReason,
                testId: TID_TASK_MENU_COPY_MARKDOWN,
              })
            : null}
          {action("Working directory", onCopyWorkspacePath, {
            icon: FolderOpen,
            disabled: disableTaskActions,
            reason: disabledReason,
            testId: "task-menu-copy-working-directory",
          })}
        </>,
      )}
      {!hideMobileUnsupportedActions && (onOpenInSplitPane || onOpenInNewWindow) ? (
        <Separator />
      ) : null}
      {!hideMobileUnsupportedActions && onOpenInSplitPane
        ? action(openInSplitPaneLabel, onOpenInSplitPane, {
            icon: PanelRight,
            disabled: taskTargetActionsDisabled || openInSplitPaneDisabled,
            reason:
              targetReason ??
              (openInSplitPaneDisabled
                ? (openInSplitPaneDisabledReason ?? t("taskList.disabled.splitPaneFull"))
                : undefined),
            testId: TID_V4_TASK_OPEN_IN_SPLIT,
          })
        : null}
      {!hideMobileUnsupportedActions && onOpenInNewWindow
        ? action(t("taskList.openInNewWindow"), onOpenInNewWindow, {
            icon: SquareArrowOutUpRight,
            disabled: taskTargetActionsDisabled,
            reason: targetReason,
          })
        : null}
      {!hideMobileUnsupportedActions
        ? submenu(
            "Open in",
            FolderOpen,
            <>
              {openInItems}
              {action(fileManagerLabel, onOpenTaskPathInFileManager, {
                icon: FolderOpen,
                disabled: disableTaskActions || Boolean(fileManagerDisabledReason),
                reason: disableTaskActions ? disabledReason : fileManagerDisabledReason,
                testId: "task-menu-open-file-manager",
              })}
            </>,
          )
        : null}
      <Separator />
      {submenu("Advanced", MoreHorizontal, advancedItems)}
      <Separator />
      {action(t("taskList.archive"), onArchiveTask, {
        icon: Archive,
        disabled: taskTargetActionsDisabled,
        reason: targetReason,
      })}
      {onDeleteTask
        ? action(t("taskList.deleteTaskEllipsis"), onDeleteTask, {
            icon: Trash2,
            disabled: taskTargetActionsDisabled,
            reason: targetReason,
            destructive: true,
          })
        : null}
    </>
  );
}
