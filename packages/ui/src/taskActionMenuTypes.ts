import type { TaskLifecycleMenuActions } from "@/sidebar-tasks/useTaskLifecycleActions.js";

interface TaskActionMenuItemProps {
  children: React.ReactNode;
  "data-testid"?: string;
  disabled?: boolean;
  onSelect?: () => void;
  title?: string;
  variant?: "default" | "destructive";
}

interface TaskActionMenuSeparatorProps {
  key?: string;
}

/** Submenu primitives of the host menu (context menu or dropdown). */
export interface TaskActionMenuSubComponents {
  Root: React.ComponentType<{ children: React.ReactNode }>;
  Trigger: React.ComponentType<{ children: React.ReactNode }>;
  Content: React.ComponentType<{ children: React.ReactNode; className?: string }>;
}

export interface TaskActionMenuContentProps {
  intl: {
    formatMessage: (desc: { id: string }, values?: Record<string, string>) => string;
  };
  isPinned: boolean;
  fileManagerLabel: string;
  taskSessionFile: { loading: boolean; path: string | null; exists: boolean };
  activeSessionId?: string | null;
  taskNativeSessionLogFile: {
    loading: boolean;
    path: string | null;
    exists: boolean;
  };
  disableTaskActions?: boolean;
  disableTaskTargetActions?: boolean;
  disablePinTaskAction?: boolean;
  disabledReason?: string;
  hideMobileUnsupportedActions?: boolean;
  Item: React.ComponentType<TaskActionMenuItemProps>;
  Separator: React.ComponentType<TaskActionMenuSeparatorProps>;
  onTogglePinTask: () => void;
  onStartRenameTask: () => void;
  /** Row 3144: asks the task's model for a new title; absent where the task cannot be renamed from here. */
  onRegenerateTitle?: () => void;
  regenerateTitleDisabledReason?: string;
  onArchiveTask: () => void;
  onMarkTaskAsUnread: () => void;
  /** Start a side chat through the active conversation's existing owner. */
  onStartSideChat?: () => void;
  sideChatDisabledReason?: string;
  /** Continue from the active conversation using its existing continuation flow. */
  onContinueInNewChat?: () => void;
  continueInNewChatDisabledReason?: string;
  onContinueInNewWorktree?: () => void;
  continueInNewWorktreeDisabledReason?: string;
  /** Other open projects for a linked continuation (row 3079); the source task never moves. */
  continueInProjects?: ReadonlyArray<{ identity: string; label: string }>;
  onContinueInProject?: (identity: string) => void;
  continueInProjectDisabledReason?: string;
  /** Open scheduling; the scheduling owner retains confirmation and persistence. */
  onScheduleTask?: () => void;
  scheduleTaskDisabledReason?: string;
  /** "Open on the screen (only on desktop)"; the phone remote control does not display this entry. */
  onOpenInSplitPane?: () => void;
  /** The current session or pane count has reached the upper limit, so the target is disabled because it can no longer be added (preserving layout and hierarchy). */
  openInSplitPaneDisabled?: boolean;
  openInSplitPaneLabel?: string;
  openInSplitPaneDisabledReason?: string;
  /** "Open in new window" (desktop, local tasks; specs/desktop-windows.md). */
  onOpenInNewWindow?: () => void;
  onOpenTaskFeedback?: () => void;
  onOpenTaskPathInFileManager: () => void;
  fileManagerDisabledReason?: string;
  /** Available platform application rows, already bound to the task's workspace. */
  openInItems?: React.ReactNode;
  onCopyWorkspacePath: () => void;
  onCopyTaskPath: () => void;
  onCopyTaskLogPath: () => void;
  onCopySessionId?: () => void;
  onCopyTaskLink?: () => void;
  onViewModelTrajectory?: () => void;
  /** Show last model request… (specs/request-inspector.md). */
  onShowLastModelRequest?: () => void;
  /** Deletes the task after the host's confirmation; absent where deleting is not offered. */
  onDeleteTask?: () => void;
  /** Copy as Markdown (specs/conversation-export.md); absent where the task's conversation is not open. */
  onCopyConversationAsMarkdown?: () => void;
  /** Export… (Markdown or JSON) through the platform save dialog; absent where not available. */
  onExportConversation?: () => void;
  /** Deliverables… (specs/present-deliverables.md): the task's outputs and the gallery. */
  onOpenDeliverables?: () => void;
  /** Publish… (specs/publishing.md): a destination the user owns, after a preview. */
  onPublishConversation?: () => void;
  /** Share read-only link… (specs/task-share-read-only-link-row3152.md): a local capability URL. */
  onShareReadOnlyLink?: () => void;
  /** Save as recipe… (specs/recipes.md); absent for remote tasks. */
  onSaveAsRecipe?: () => void;
  /** Set while the task is running: saving waits until it finishes. */
  saveAsRecipeDisabledReason?: string;
  /** Walkthrough… (specs/task-walkthrough.md): evidence from the task's recorded tool events. */
  onShowWalkthrough?: () => void;
  /** Replay…, Export replay… (specs/session-replay.md) and Open in terminal (specs/terminal-handoff.md). */
  replayItems?: React.ReactNode;
  /** Additional task preferences from the host, grouped with the existing advanced actions. */
  advancedItems?: React.ReactNode;
  /** Mark as completed and Turn into skill… (specs/task-quick-actions.md §1, §3). */
  lifecycle?: TaskLifecycleMenuActions | null;
  /** When present, Copy, Continue in, Open in and Advanced use the host's submenus. */
  SubMenu?: TaskActionMenuSubComponents;
}
