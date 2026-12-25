import { requestTaskOutputsOrExplain } from "@/deliverables/taskOutputsExplain.js";
import { requestPublishConversationOrExplain } from "@/publishing/publishRequests.js";
import { ReplayAndTerminalMenuItems } from "@/replay/ReplayAndTerminalMenuItems.js";
import type { ReactNode } from "react";
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu.js";
import {
  TaskActionMenuContent,
  type TaskActionMenuSubComponents,
} from "@/TaskActionMenuContent.js";
import type { TaskLifecycleMenuActions } from "@/sidebar-tasks/useTaskLifecycleActions.js";
import { requestConversationExportOrExplain } from "@/v4/ConversationExportDialog.js";
import { requestReadOnlyTaskShareOrExplain } from "@/task-share/readOnlyShareRequests.js";

const CONTEXT_MENU_SUB: TaskActionMenuSubComponents = {
  Root: ContextMenuSub,
  Trigger: ContextMenuSubTrigger,
  Content: ContextMenuSubContent,
};

export function TaskListItemContextMenu({
  intl,
  isPinned,
  fileManagerLabel,
  taskSessionFile,
  activeSessionId,
  shareWorkspaceKey,
  shareRemoteSessionId,
  taskNativeSessionLogFile,
  onTogglePinTask,
  onStartRenameTask,
  onRegenerateTitle,
  regenerateTitleDisabledReason,
  onArchiveTask,
  onMarkTaskAsUnread,
  onOpenInSplitPane,
  openInSplitPaneDisabled,
  onOpenInNewWindow,
  onOpenTaskFeedback,
  onOpenTaskPathInFileManager,
  onCopyWorkspacePath,
  onCopyTaskPath,
  onCopyTaskLogPath,
  onCopySessionId,
  onCopyTaskLink,
  onViewModelTrajectory,
  onShowLastModelRequest,
  onDeleteTask,
  disableTaskActions = false,
  disabledReason,
  leadingItems,
  onSaveAsRecipe,
  saveAsRecipeDisabledReason,
  onShowWalkthrough,
  onReplayTask,
  onExportReplay,
  onOpenInTerminal,
  onMoveToRunner,
  onMoveBack,
  lifecycle,
}: {
  intl: {
    formatMessage: (desc: { id: string }, values?: Record<string, string>) => string;
  };
  isPinned: boolean;
  fileManagerLabel: string;
  taskSessionFile: { loading: boolean; path: string | null; exists: boolean };
  activeSessionId?: string | null;
  shareWorkspaceKey?: string;
  shareRemoteSessionId?: string;
  taskNativeSessionLogFile: {
    loading: boolean;
    path: string | null;
    exists: boolean;
  };
  onTogglePinTask: () => void;
  onStartRenameTask: () => void;
  /** Row 3144: regenerate the task title from the conversation. */
  onRegenerateTitle?: () => void;
  regenerateTitleDisabledReason?: string;
  onArchiveTask: () => void;
  onMarkTaskAsUnread: () => void;
  /** "Open on the screen (only on the desktop) shell to enter). */
  onOpenInSplitPane?: () => void;
  /** The number of leaves is up to the maximum session Not in any pane disable at that time. */
  openInSplitPaneDisabled?: boolean;
  /** "Open in new window" (desktop, local tasks). */
  onOpenInNewWindow?: () => void;
  onOpenTaskFeedback: () => void;
  onOpenTaskPathInFileManager: () => void;
  onCopyWorkspacePath: () => void;
  onCopyTaskPath: () => void;
  onCopyTaskLogPath: () => void;
  onCopySessionId?: () => void;
  onCopyTaskLink?: () => void;
  onViewModelTrajectory?: () => void;
  onShowLastModelRequest?: () => void;
  onDeleteTask?: () => void;
  disableTaskActions?: boolean;
  disabledReason?: string;
  /** Items shown before the shared task actions, such as the collection actions. */
  leadingItems?: ReactNode;
  /** Save as recipe… (specs/recipes.md); local tasks only. */
  onSaveAsRecipe?: () => void;
  saveAsRecipeDisabledReason?: string;
  /** Walkthrough… (specs/task-walkthrough.md). */
  onShowWalkthrough?: () => void;
  /** Replay… / Export replay… (specs/session-replay.md) and Open in terminal (specs/terminal-handoff.md). */
  onReplayTask?: () => void;
  onExportReplay?: () => void;
  onOpenInTerminal?: () => void;
  /** Move to runner… (specs/cloud-runner-sessions.md); local tasks in a desktop window only. */
  onMoveToRunner?: () => void;
  /** Move back to this Mac (specs/task-host-move.md, "Desktop"); SSH runner tasks only. */
  onMoveBack?: () => void;
  /** Mark as completed and Turn into skill… (specs/task-quick-actions.md). */
  lifecycle?: TaskLifecycleMenuActions | null;
}) {
  return (
    <ContextMenuContent className="w-52">
      {leadingItems}
      <TaskActionMenuContent
        intl={intl}
        isPinned={isPinned}
        fileManagerLabel={fileManagerLabel}
        taskSessionFile={taskSessionFile}
        activeSessionId={activeSessionId}
        taskNativeSessionLogFile={taskNativeSessionLogFile}
        Item={ContextMenuItem}
        Separator={ContextMenuSeparator}
        onTogglePinTask={onTogglePinTask}
        onStartRenameTask={onStartRenameTask}
        onRegenerateTitle={onRegenerateTitle}
        regenerateTitleDisabledReason={regenerateTitleDisabledReason}
        onArchiveTask={onArchiveTask}
        onMarkTaskAsUnread={onMarkTaskAsUnread}
        onOpenInSplitPane={onOpenInSplitPane}
        openInSplitPaneDisabled={openInSplitPaneDisabled}
        onOpenInNewWindow={onOpenInNewWindow}
        onOpenTaskFeedback={onOpenTaskFeedback}
        onOpenTaskPathInFileManager={onOpenTaskPathInFileManager}
        onCopyWorkspacePath={onCopyWorkspacePath}
        onCopyTaskPath={onCopyTaskPath}
        onCopyTaskLogPath={onCopyTaskLogPath}
        onCopySessionId={onCopySessionId}
        onCopyTaskLink={onCopyTaskLink}
        onViewModelTrajectory={onViewModelTrajectory}
        onShowLastModelRequest={onShowLastModelRequest}
        onDeleteTask={onDeleteTask}
        onCopyConversationAsMarkdown={
          activeSessionId
            ? () => requestConversationExportOrExplain(activeSessionId, "copyMarkdown", intl)
            : undefined
        }
        onExportConversation={
          activeSessionId
            ? () => requestConversationExportOrExplain(activeSessionId, "export", intl)
            : undefined
        }
        onOpenDeliverables={
          activeSessionId
            ? () => requestTaskOutputsOrExplain(activeSessionId, "task")
            : undefined
        }
        onPublishConversation={
          activeSessionId
            ? () => requestPublishConversationOrExplain(activeSessionId)
            : undefined
        }
        onShareReadOnlyLink={
          activeSessionId && shareWorkspaceKey
            ? () => requestReadOnlyTaskShareOrExplain(activeSessionId, shareWorkspaceKey, shareRemoteSessionId)
            : undefined
        }
        onSaveAsRecipe={onSaveAsRecipe}
        saveAsRecipeDisabledReason={saveAsRecipeDisabledReason}
        onShowWalkthrough={onShowWalkthrough}
        replayItems={
          onReplayTask || onExportReplay || onOpenInTerminal || onMoveToRunner || onMoveBack ? (
            <ReplayAndTerminalMenuItems
              Item={ContextMenuItem}
              disabled={disableTaskActions}
              onReplayTask={onReplayTask}
              onExportReplay={onExportReplay}
              onOpenInTerminal={onOpenInTerminal}
              onMoveToRunner={onMoveToRunner}
              onMoveBack={onMoveBack}
            />
          ) : undefined
        }
        lifecycle={lifecycle}
        SubMenu={CONTEXT_MENU_SUB}
        disableTaskActions={disableTaskActions}
        disabledReason={disabledReason}
      />
    </ContextMenuContent>
  );
}
