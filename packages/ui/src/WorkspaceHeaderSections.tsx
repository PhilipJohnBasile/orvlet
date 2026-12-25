import { useExperimentalWorkspaceTools } from "@/hooks/useSettingService.js";
import { markTaskUnreadByHand } from "@/store/unreadVisitStore.js";
import { requestTaskOutputsOrExplain } from "@/deliverables/taskOutputsExplain.js";
import { requestPublishConversationOrExplain } from "@/publishing/publishRequests.js";
import { requestReadOnlyTaskShareOrExplain } from "@/task-share/readOnlyShareRequests.js";
import { buildTaskLink } from "@orvlet/shared/shortcuts-spotlight";
import { ReplayAndTerminalMenuItems } from "@/replay/ReplayAndTerminalMenuItems.js";
import {
  isLocalAuthoringTarget,
  requestProjectAuthoring,
} from "@/project-authoring/projectAuthoringRequests.js";
import { requestEvidence } from "@/attempts/evidenceRequests.js";
import { requestTaskReplay } from "@/replay/replayRequests.js";
import { requestTerminalHandoff } from "@/terminal-handoff/terminalHandoffRequests.js";
import {
  requestMoveTaskToRunner,
  useMoveTaskToRunnerAvailable,
} from "@/runner-handoff/moveToRunnerRequests.js";
/* eslint-disable max-lines -- Header The title area is currently carried simultaneously task The menu, the route and workspace Level status indicates to keep a single file receipt first, to avoid the menu link migration and then introduce the return. */
import { TaskContextPopover } from "@/task-context/TaskContextPopover.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { requestTaskWorkbenchAction } from "@/task-context/taskWorkbenchActions.js";
import { useV4SplitPaneEntry } from "@/v4/splitPaneEntryContext.js";
import { requestContinueInWorktree } from "@/v4/continueInWorktreeEvents.js";
import {
  buildSelectionSideChatKey,
  requestSelectionSideChatOpen,
} from "@/lib/selectionSideChatRuntime.js";
import { requestAutomationsOpen } from "@/lib/automationsNavigation.js";
import {
  TaskActionMenuContent,
  type TaskActionMenuSubComponents,
} from "@/TaskActionMenuContent.js";
import { requestConversationExportOrExplain } from "@/v4/ConversationExportDialog.js";
import { useTemporaryChatStore } from "@/store/temporaryChatStore.js";
import { TaskRenameDialog } from "@/TaskRenameDialog.js";
import { useTaskLifecycleActions } from "@/sidebar-tasks/useTaskLifecycleActions.js";
import { useSidebarTaskActions } from "@/sidebar-tasks/useSidebarTaskActions.js";
import { archiveTaskFromHeader } from "@/sidebar-tasks/headerTaskArchive.js";
import { logger } from "@/logger.js";
import { TaskCostBadge } from "@/task-cost/TaskCostBadge.js";
import { ServedModelWarning } from "@/task-cost/ServedModelWarning.js";
import type {
  WorkspaceHeaderState,
  WorkspaceHeaderTitleSectionProps,
} from "@/WorkspaceHeaderSections/shared.js";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu.js";
import { toast } from "@/components/ui/toast.js";
import { resolveGitBranchTriggerLabel } from "@/git-branch-switcher/display.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useGlobalTaskList } from "@/hooks/useGlobalTaskList.js";
import { useIssueReporter } from "@/hooks/useIssueReporter.js";
import { useBaseWorkspaceServices, useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletAgentService } from "@/hooks/useOrvletAgentService.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { partitionWorkspaceTabsByPurpose } from "@/lib/workspacePurpose.js";
import { requestStartSuggestedTask } from "@/lib/suggestedTaskStart.js";
import {
  listContinuationProjects,
  runContinueInProject,
  type ContinuationProject,
} from "@/v4/continueInProject.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { buildOpenTaskInNewWindowHandler } from "@/lib/openTaskWindow.js";
import { refreshWorkspacePluginCapabilitiesAfterRemoteSync } from "@/lib/remotePluginSyncRefresh.js";
import {
  formatRemoteWorkspaceDisplayLabel,
  formatRemoteWorkspaceHeaderHostLabel,
} from "@/lib/remoteWorkspaceHistory.js";
import { refreshSharedSkillStoreForWorkspace } from "@/lib/skillStoreRefresh.js";
import { resolveWorkspaceHeaderProvider } from "@/lib/workspaceHeaderProvider.js";
import { invalidateDeferredDraftSessionForSkillChange } from "@/lib/orvletDraftSkillInvalidation.js";
import {
  RemoteSyncDialogs,
  RemoteSyncMenuItems,
  shouldShowRemoteSyncActions,
} from "@/settings/RemoteSyncActions.js";
import { useMcpStore } from "@/store/mcpStore.js";
import { useModelTrajectoryStore } from "@/store/modelTrajectoryStore.js";
import { useLastModelRequestStore } from "@/store/lastModelRequestStore.js";
import { useRemotePinnedTaskStore } from "@/store/remotePinnedTaskStore.js";
import { useRemoteTimelineTaskStore } from "@/store/remoteTimelineTaskStore.js";
import { applyTaskQueryCacheMutation } from "@/store/taskQueryCacheStore.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import { useTaskListItemContextActions } from "@/useTaskListItemContextActions.js";
import {
  TID_WORKSPACE_MORE_BUTTON,
  TID_WORKSPACE_PATH,
  TID_WORKSPACE_TITLE,
  type RemoteTarget,
  type OrvletTaskMeta,
} from "@orvlet/shared";
import { ChevronDown, Cloud, LoaderIcon } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { MOVE_TO_RIGHT_PANE_LABEL } from "@/lib/paneMenuLabels.js";
import { WorkspaceLocationStrip } from "@/location-strip/WorkspaceLocationStrip.js";
import { PullRequestWatchBadge } from "@/pull-request-watch/PullRequestWatchBadge.js";
import { LinkedPullRequestsControl } from "@/linked-pull-requests/LinkedPullRequestsControl.js";
import { ThreadLinkedIssuesControl } from "@/issues/ThreadLinkedIssuesControl.js";
import { TranscriptViewSubMenu } from "@/v4/TranscriptViewMenu.js";
import { OutputStyleSubMenu } from "@/v4/OutputStyleMenu.js";
import { TaskMemoryMenuItem } from "@/v4/TaskMemoryMenuItem.js";
import { TaskAgentCompactMenuItem, TaskAgentRestartMenuItem } from "@/v4/TaskAgentCompactMenuItem.js";
import { DeferredDropdownMenuItem, deferAfterMenuClose } from "@/components/ui/deferAfterMenuClose.js";
import { ReasoningDisplaySubMenu } from "@/v4/ReasoningDisplayMenu.js";

export {
  WorkspaceHeaderActionSection,
  type WorkspaceHeaderActionSectionProps,
} from "@/WorkspaceHeaderSections/WorkspaceHeaderActionSection.js";

const DROPDOWN_MENU_SUB: TaskActionMenuSubComponents = {
  Root: DropdownMenuSub,
  Trigger: DropdownMenuSubTrigger,
  Content: DropdownMenuSubContent,
};
export type { WorkspaceHeaderState, WorkspaceHeaderTitleSectionProps };

function shouldShowRemoteSkillSyncAction(params: {
  remoteSessionId?: string | null;
  remoteTarget?: RemoteTarget | null;
  clientMode?: "desktop-continuous" | "web-remote-replayable";
  hasLocalSourceService?: boolean;
}): boolean {
  return shouldShowRemoteSyncActions(params);
}



export function WorkspaceHeaderTitleSection({
  variant,
  readOnlyReason,
  workspaceAbsPath,
  remoteSessionId,
  workspaceIdentity,
  remoteTarget,
  localWorkspacePath,
  projectName,
  activeTaskTitle,
  activeTaskChangeSummary,
  activeTaskId,
  activeTraceId: _activeTraceId,
  activeSessionId,
  activeTaskProvider,
  resolvedActiveTaskMeta,
  gitSummary,
  gitDirtyFileCount: _gitDirtyFileCount,
  sessionLogPath: _sessionLogPath,
  nativeSessionLogProvider: _nativeSessionLogProvider,
  nativeSessionLogPath: _nativeSessionLogPath,
  nativeSessionLogExists: _nativeSessionLogExists,
  nativeSessionLogLoading: _nativeSessionLogLoading,
  reloadSessionPending,
  workspaceHeaderState,
  onRefreshGit: _onRefreshGit,
  isMacDesktop: _isMacDesktop,
  isMacFullscreen: _isMacFullscreen,
  selectedEditor: _selectedEditor,
  simplifyForNarrowRemote = false,
  compact = false,
}: WorkspaceHeaderTitleSectionProps) {
  const { intl } = useOrvletIntl();
  const experimentalTools = useExperimentalWorkspaceTools();
  const openIssue = useIssueReporter();
  const confirmDialog = useConfirmDialog();
  const services = useWorkspaceServices(workspaceAbsPath, remoteSessionId, workspaceIdentity);
  const platform = useOptionalPlatform();
  const moveToRunnerAvailable = useMoveTaskToRunnerAvailable();
  const baseServices = useBaseWorkspaceServices();
  const removeTaskState = useOrvletSessionStore((state) => state.removeTaskState);
  const sidebarTaskActions = useSidebarTaskActions();
  const upsertOptimisticTaskListItem = useOrvletSessionStore(
    (state) => state.upsertOptimisticTaskListItem,
  );
  const removeOptimisticTaskListItem = useOrvletSessionStore(
    (state) => state.removeOptimisticTaskListItem,
  );
  const setTaskUnreadIndicator = useOrvletSessionStore((state) => state.setTaskUnreadIndicator);
  const [taskMenuOpen, setTaskMenuOpen] = useState(false);
  const [renamingTaskId, setRenamingTaskId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [remoteSkillSyncOpen, setRemoteSkillSyncOpen] = useState(false);
  const [remoteMcpSyncOpen, setRemoteMcpSyncOpen] = useState(false);
  const [remotePluginSyncOpen, setRemotePluginSyncOpen] = useState(false);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const headerWorkspaceTabs = useMemo(
    () => [
      {
        id: `header-${workspaceIdentity?.trim() || workspaceAbsPath}`,
        kind: "workspace" as const,
        workspacePath: workspaceAbsPath,
        label: projectName,
        remoteSessionId,
        workspaceIdentity,
      },
    ],
    [projectName, remoteSessionId, workspaceAbsPath, workspaceIdentity],
  );
  const headerPinnedTaskList = useGlobalTaskList({
    kind: "pinned",
    // Header Always on rendering, previously for the menu pin/unpin The document will be added at the start
    // pinned task This member state is only required when you open more menus, and delayed queries can reduce the first screen
    // listTaskList Number and passing useGlobalTaskList Shared subscription reuse workspace The source of the incident.
    workspaceTabs: taskMenuOpen && activeTaskId ? headerWorkspaceTabs : [],
    sortBy: "updated",
    searchQuery: "",
    expanded: true,
    collapsedLimit: 20,
  });
  const pinnedTasks = headerPinnedTaskList.items;
  const activeTaskMeta = resolvedActiveTaskMeta ?? null;
  const isPinned = Boolean(
    activeTaskId && pinnedTasks.some((task) => task.taskId === activeTaskId),
  );
  const resolvedTaskActionTaskId = activeTaskMeta?.taskId ?? activeTaskId;
  // Newly created draft tasks do not yet have a persistent taskId.
  // Disable task-specific actions when there is no persistent taskId while keeping workspace-level actions active.
  // A temporary chat is not a task: pin, rename, archive and the like would write the task index
  // (specs/temporary-chat.md). Copy and export stay available.
  const isTemporaryChat = useTemporaryChatStore((state) =>
    Boolean(resolvedTaskActionTaskId && state.sessions[resolvedTaskActionTaskId]),
  );
  const disableTaskTargetActions = !resolvedTaskActionTaskId || isTemporaryChat;
  // Mark as completed and Turn into skill… (specs/task-quick-actions.md); never for a temporary chat.
  const taskLifecycle = useTaskLifecycleActions(
    isTemporaryChat || activeTaskMeta?.taskId !== activeTaskId ? null : activeTaskMeta,
    { remoteSessionId: remoteSessionId ?? null, running: activeTaskMeta?.status === "running" },
  );
  const taskMenuMembershipLoading =
    taskMenuOpen && Boolean(resolvedTaskActionTaskId) && headerPinnedTaskList.loading;
  const workspaceHeaderProvider = resolveWorkspaceHeaderProvider(
    activeTaskProvider,
    workspaceHeaderState.selectedProvider,
  );
  const menuTaskProvider = activeTaskProvider ?? workspaceHeaderProvider;
  const {
    taskSessionFile,
    taskNativeSessionLogFile,
    fileManagerLabel,
    handleCopyText,
    handleOpenTaskPathInFileManager,
  } = useTaskListItemContextActions({
    workspacePath: workspaceAbsPath,
    remoteSessionId,
    workspaceIdentity,
    taskId: activeTaskId ?? "",
    // Question of task logs and Header The present display uses the same provider.
    provider: menuTaskProvider,
    intl,
  });
  const remoteWorkspaceHostLabel = remoteTarget
    ? formatRemoteWorkspaceHeaderHostLabel(remoteTarget)
    : null;
  const workspaceDisplayLabel = formatRemoteWorkspaceDisplayLabel(projectName, remoteTarget);
  const showRemoteWorkspaceHostLabel = Boolean(
    remoteWorkspaceHostLabel && workspaceDisplayLabel === projectName,
  );
  const workspaceContextLabel = showRemoteWorkspaceHostLabel
    ? `${workspaceDisplayLabel} @ ${remoteWorkspaceHostLabel}`
    : workspaceDisplayLabel;
  const workspaceBranchLabel = gitSummary.isRepository
    ? resolveGitBranchTriggerLabel({
        headRefType: gitSummary.headRefType,
        currentBranchName: gitSummary.branchName,
        detachedLabel: intl.formatMessage({ id: "git.head.detached" }),
        fallbackLabel: intl.formatMessage({ id: "git.branchSwitcher.label" }),
      })
    : null;
  const isRemoteWorkspace = Boolean(
    remoteWorkspaceHostLabel || workspaceIdentity?.trim() || remoteSessionId,
  );
  const splitPaneEntry = useV4SplitPaneEntry();
  const taskTarget = {
    sessionId: activeSessionId ?? "",
    workspacePath: workspaceAbsPath,
    workspaceIdentity,
    remoteSessionId,
  };
  const continueDisabledReason =
    activeTaskMeta?.status === "running"
      ? "Wait for the task to finish or stop it first."
      : undefined;
  // Continue in another project (row 3079): the window's other open projects, by identity.
  const continuationAgent = useOrvletAgentService(workspaceAbsPath, remoteSessionId, workspaceIdentity);
  const headerTabs = useOptionalTabStore((state) => state.tabs);
  const continuationProjects = useMemo<ContinuationProject[]>(() => {
    const { projectWorkspaceTabs } = partitionWorkspaceTabsByPurpose(headerTabs.filter(isWorkspaceTab));
    return listContinuationProjects(
      projectWorkspaceTabs.map((tab) => ({
        label: tab.label,
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
        ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
      })),
      { workspacePath: workspaceAbsPath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
    );
  }, [headerTabs, workspaceAbsPath, workspaceIdentity]);
  const handleContinueInProject = (identity: string) => {
    if (!activeSessionId) return;
    const destination = continuationProjects.find(
      (project) => (project.workspaceIdentity?.trim() || project.workspacePath) === identity,
    );
    if (!destination) return;
    void runContinueInProject(
      {
        readSession: (params) => continuationAgent.readSession(params),
        generateWorkspaceText: (params) => continuationAgent.generateWorkspaceText(params),
        startTask: requestStartSuggestedTask,
        notify: (message) => toast(message),
      },
      {
        workspacePath: workspaceAbsPath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
        sessionId: activeSessionId,
        projectLabel: projectName,
      },
      destination,
    );
  };
  const runTaskAction = (action: "fork") => {
    if (!requestTaskWorkbenchAction(action, taskTarget))
      toast("Open a task with a finished turn first.");
  };
  const showRemoteSkillSyncAction = shouldShowRemoteSkillSyncAction({
    remoteSessionId,
    remoteTarget,
    clientMode: "desktop-continuous" as const,
    hasLocalSourceService: Boolean(
      baseServices.skillSyncService &&
      baseServices.mcpSyncService &&
      baseServices.pluginSyncService,
    ),
  });
  const workspaceActionLoading = reloadSessionPending;
  const workspaceActionLoadingTitle = intl.formatMessage({
    id: "appHeader.workspaceSessionActionLoading",
  });
  // The new task plan is still unstable task The area of action, header Showing again workspace/The branch and the empty headquarters repeat the focus.
  // The draft mode continues to hide the upper text entrance; there is already task Icontips before adding workspace with branch to the name.
  const isDraftNewTask = variant ? variant === "draft" : activeTaskId === null;

  const handleOpenTaskFeedback = async () => {
    openIssue();
    toast(intl.formatMessage({ id: "taskList.feedbackOpened" }));
  };

  const handleStartRenameTask = () => {
    if (!resolvedTaskActionTaskId) {
      return;
    }
    setRenamingTaskId(resolvedTaskActionTaskId);
    setRenameDraft(activeTaskMeta?.title ?? activeTaskTitle ?? "");
  };

  const handleCancelRenameTask = () => {
    setRenamingTaskId(null);
    setRenameDraft("");
  };

  const buildHeaderTaskSnapshot = (
    fallbackTask: OrvletTaskMeta,
    overrides?: Partial<OrvletTaskMeta>,
  ): OrvletTaskMeta => {
    if (activeTaskMeta) {
      return {
        ...activeTaskMeta,
        ...overrides,
      };
    }

    return {
      ...fallbackTask,
      title: activeTaskTitle ?? fallbackTask.title,
      ...overrides,
    };
  };

  const handleSubmitRenameTask = async () => {
    if (!renamingTaskId) {
      return;
    }

    const normalizedTitle = renameDraft.trim();
    const currentTitle = activeTaskMeta?.title ?? activeTaskTitle ?? "";
    if (normalizedTitle === currentTitle.trim()) {
      handleCancelRenameTask();
      return;
    }

    try {
      const renamedTask = await services.orvletTaskService.renameTask({
        taskId: renamingTaskId,
        workspacePath: workspaceAbsPath,
        title: normalizedTitle,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      });
      upsertOptimisticTaskListItem(workspaceAbsPath, renamedTask, workspaceIdentity);
      if (workspaceIdentity) {
        if (isPinned) {
          useRemotePinnedTaskStore.getState().upsertTask(renamedTask);
        } else {
          useRemoteTimelineTaskStore.getState().upsertTask(renamedTask);
        }
      }
      applyTaskQueryCacheMutation({
        previousTask: buildHeaderTaskSnapshot(renamedTask, {
          title: currentTitle,
        }),
        nextTask: renamedTask,
        previousState: { pinned: isPinned, archived: false },
        nextState: { pinned: isPinned, archived: false },
      });
      handleCancelRenameTask();
    } catch {
      toast(intl.formatMessage({ id: "taskList.renameFailed" }));
    }
  };

  const handleArchiveTask = async () => {
    if (!resolvedTaskActionTaskId) {
      return;
    }

    // Require explicit confirmation before archiving from the header menu to prevent accidental archiving.
    const confirmed = await confirmDialog({
      title: intl.formatMessage({ id: "confirmDialog.taskArchiveTitle" }),
      description: intl.formatMessage(
        { id: "confirmDialog.taskArchiveDescription" },
        {
          taskTitle:
            activeTaskMeta?.title?.trim() ||
            activeTaskTitle?.trim() ||
            intl.formatMessage({ id: "taskList.untitled" }),
        },
      ),
      confirmLabel: intl.formatMessage({ id: "taskList.archive" }),
    });
    if (!confirmed) {
      return;
    }

    handleCancelRenameTask();
    const archivedTaskId = resolvedTaskActionTaskId;
    await archiveTaskFromHeader({
      archive: () =>
        services.orvletTaskService.archiveTask({
          taskId: archivedTaskId,
          workspacePath: workspaceAbsPath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
        }),
      scope: { workspaceIdentity, remoteSessionId },
      onArchived: (meta) => {
        // Header More menus can not only depend on orvletTaskMetaMerge: Only the old list status is updated after archiving.
        // This is changed and Sidebar Cleanup running state and same sync sqlite cache, avoid Header The postoperative list is not updated.
        removeTaskState(workspaceAbsPath, archivedTaskId, workspaceIdentity);
        if (workspaceIdentity) {
          useRemotePinnedTaskStore
            .getState()
            .removeTask(workspaceAbsPath, archivedTaskId, workspaceIdentity);
          useRemoteTimelineTaskStore
            .getState()
            .removeTask(workspaceAbsPath, archivedTaskId, workspaceIdentity);
        }
        applyTaskQueryCacheMutation({
          previousTask: buildHeaderTaskSnapshot(meta),
          nextTask: meta,
          previousState: { pinned: isPinned, archived: false },
          nextState: { pinned: false, archived: true },
        });
      },
      // The same closed-task stack and Undo toast as a sidebar archive.
      afterArchived: sidebarTaskActions.afterArchived,
      onFailed: (error) => {
        logger.warn("[WorkspaceHeader] Archive failed", {
          taskId: archivedTaskId,
          error: error instanceof Error ? error.message : String(error),
        });
        toast(intl.formatMessage({ id: "taskList.archiveFailed" }));
      },
    });
  };

  return (
    <div
      className={cn(
        // The title area must be extended according to the content, not flex-1 Filled the whole header.
        // The Father header is drag The area; if no-drag The title area is filled with the remaining space mac/Windows The title bar emptiness will not be able to pull the window.
        "flex min-w-0 items-center gap-0.5 overflow-hidden [app-region:no-drag]",
        simplifyForNarrowRemote && "max-md:gap-0.5",
      )}
    >
      <TaskRenameDialog
        open={!isDraftNewTask && renamingTaskId !== null}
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
          void handleSubmitRenameTask();
        }}
      />
      {!isDraftNewTask ? (
        <TaskContextPopover
          workspacePath={workspaceAbsPath}
          workspaceIdentity={workspaceIdentity}
          remoteSessionId={remoteSessionId}
          sessionId={activeSessionId}
          projectName={workspaceContextLabel}
          changeSummary={activeTaskChangeSummary}
          changesKnown={activeTaskMeta?.taskId === activeTaskId}
          readOnlyReason={readOnlyReason}
        >
          {/* Breadcrumb parent (phase 2c): show full project name when space permits; shrink before the active task title when tight. */}
          <Button
            type="button"
            variant="ghost"
            data-testid={TID_WORKSPACE_PATH}
            aria-label={`Task context: ${workspaceContextLabel} (${workspaceAbsPath})`}
            title={[workspaceContextLabel, workspaceBranchLabel, workspaceAbsPath]
              .filter(Boolean)
              .join(" · ")}
            className="h-7 min-w-20 max-w-60 shrink gap-1 px-1 text-ui-base font-normal text-foreground-subtle hover:text-foreground"
          >
            {isRemoteWorkspace ? <Cloud className="size-4 shrink-0" aria-hidden="true" /> : null}
            <span className="min-w-0 truncate">
              {workspaceContextLabel}
            </span>
          </Button>
        </TaskContextPopover>
      ) : null}
      {!isDraftNewTask ? (
        <span aria-hidden="true" data-testid="workspace-breadcrumb-separator" className="shrink-0 px-0.5 text-foreground-subtlest">
          /
        </span>
      ) : null}
      {isDraftNewTask ? (
        <h1
          data-testid={TID_WORKSPACE_TITLE}
          className={cn(
            // Secondary header buttons collapse at narrow widths (see WorkspaceHeaderActionSection),
            // so the title keeps a readable minimum instead of a viewport-relative cap.
            "flex min-w-28 max-w-[44rem] flex-1 items-center gap-2 truncate font-medium text-foreground",
            simplifyForNarrowRemote && "max-md:max-w-[42vw]",
            "text-ui-base",
          )}
          title={activeTaskTitle}
        >
          <span className="min-w-0 truncate">{activeTaskTitle}</span>
        </h1>
      ) : (
        <DropdownMenu open={taskMenuOpen} onOpenChange={setTaskMenuOpen}>
          <h1
            data-testid={TID_WORKSPACE_TITLE}
            className={cn(
              "flex min-w-32 max-w-[44rem] flex-1 items-center truncate font-medium text-foreground",
              simplifyForNarrowRemote && "max-md:max-w-[42vw]",
              "text-ui-base",
            )}
            title={activeTaskTitle}
          >
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 min-w-0 max-w-full gap-1 px-1 text-ui-base font-medium text-foreground"
                data-testid={TID_WORKSPACE_MORE_BUTTON}
                aria-label={`${activeTaskTitle} — ${intl.formatMessage({ id: "common.more" })}`}
              >
                <span className="min-w-0 truncate">{activeTaskTitle}</span>
                <ChevronDown className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
          </h1>
          <DropdownMenuContent align="start" className="w-64 max-w-[calc(100vw-1rem)]">
              {activeTaskTitle ? (
                <>
                  <DropdownMenuLabel
                    data-testid="workspace-task-menu-title"
                    className="break-words text-ui-xs font-medium text-foreground-subtle"
                  >
                    {activeTaskTitle}
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                </>
              ) : null}
              {showRemoteSkillSyncAction && remoteTarget ? (
                <>
                  <RemoteSyncMenuItems
                    canSyncSkills
                    canSyncMcp
                    canSyncPlugins
                    onOpenSkillSync={() => setRemoteSkillSyncOpen(true)}
                    onOpenMcpSync={() => setRemoteMcpSyncOpen(true)}
                    onOpenPluginSync={() => setRemotePluginSyncOpen(true)}
                  />
                  <DropdownMenuSeparator />
                </>
              ) : null}
              <TaskActionMenuContent
                advancedItems={
                  activeSessionId && !isTemporaryChat ? (
                    <>
                      {!readOnlyReason ? (
                        <>
                          <TranscriptViewSubMenu
                            workspaceKey={workspaceIdentity?.trim() || workspaceAbsPath}
                            taskId={activeSessionId}
                          />
                          {/* specs/personalization.md "Output styles": local projects only. */}
                          {isLocalAuthoringTarget({
                            workspaceIdentity,
                            remoteSessionId: remoteSessionId ?? null,
                          }) ? (
                            <>
                              <OutputStyleSubMenu
                                taskId={activeSessionId}
                                workspacePath={workspaceAbsPath}
                                {...(workspaceIdentity ? { workspaceIdentity } : {})}
                              />
                              {/* specs/guided-study.md "Flashcard decks": the task's saved decks. */}
                              <DropdownMenuItem
                                data-testid="task-menu-flashcard-decks"
                                onSelect={() =>
                                  // Opened after the menu has closed, so its modal layer cannot outlive the dialog.
                                  deferAfterMenuClose(() => requestProjectAuthoring({
                                    kind: "flashcard-decks",
                                    target: { workspacePath: workspaceAbsPath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
                                    taskId: activeSessionId,
                                  }))
                                }
                              >
                                Flashcard decks…
                              </DropdownMenuItem>
                              {/* specs/guided-study.md "Learning plans": the project's plans. */}
                              <DropdownMenuItem
                                data-testid="task-menu-learning-plans"
                                onSelect={() =>
                                  // Opened after the menu has closed, so its modal layer cannot outlive the dialog.
                                  deferAfterMenuClose(() => requestProjectAuthoring({
                                    kind: "learning-plans",
                                    target: { workspacePath: workspaceAbsPath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
                                  }))
                                }
                              >
                                Learning plans…
                              </DropdownMenuItem>
                              {/* specs/career-evidence.md "Ownership": the project's career workspaces. */}
                              {experimentalTools && (
                                <DropdownMenuItem
                                  data-testid="task-menu-career-workspace"
                                  onSelect={() =>
                                    // Opened after the menu has closed, so its modal layer cannot outlive the dialog.
                                    deferAfterMenuClose(() => requestProjectAuthoring({
                                      kind: "career-workspace",
                                      target: { workspacePath: workspaceAbsPath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
                                    }))
                                  }
                                >
                                  Career workspace…
                                </DropdownMenuItem>
                              )}
                              {/* specs/personal-finance-workspace.md "Desktop dashboard". */}
                              <DropdownMenuItem
                                data-testid="task-menu-finance-dashboard"
                                onSelect={() =>
                                  deferAfterMenuClose(() => requestProjectAuthoring({
                                    kind: "finance-dashboard",
                                    target: { workspacePath: workspaceAbsPath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
                                  }))
                                }
                              >
                                Finances…
                              </DropdownMenuItem>
                              {/* specs/encounter-review.md "Ownership": advisory encounter reviews of this project. */}
                              <DropdownMenuItem
                                data-testid="task-menu-encounter-review"
                                onSelect={() =>
                                  // Opened after the menu has closed, so its modal layer cannot outlive the dialog.
                                  deferAfterMenuClose(() => requestProjectAuthoring({
                                    kind: "encounter-review",
                                    target: { workspacePath: workspaceAbsPath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
                                  }))
                                }
                              >
                                Encounter review…
                              </DropdownMenuItem>
                            </>
                          ) : null}
                          <ReasoningDisplaySubMenu
                            workspaceKey={workspaceIdentity?.trim() || workspaceAbsPath}
                            taskId={activeSessionId}
                          />
                          {/* specs/instruction-controls.md: per-task memory switch. */}
                          <TaskMemoryMenuItem
                            taskId={activeSessionId}
                            workspacePath={workspaceAbsPath}
                            workspaceIdentity={workspaceIdentity}
                          />
                          {/* specs/external-agents.md: context compaction & restart for an external agent. */}
                          <TaskAgentCompactMenuItem
                            taskId={activeSessionId}
                            workspacePath={workspaceAbsPath}
                            workspaceIdentity={workspaceIdentity}
                          />
                          <TaskAgentRestartMenuItem
                            taskId={activeSessionId}
                            workspacePath={workspaceAbsPath}
                            workspaceIdentity={workspaceIdentity}
                          />
                        </>
                      ) : null}
                    </>
                  ) : null
                }
                intl={intl}
                isPinned={isPinned}
                fileManagerLabel={fileManagerLabel}
                taskSessionFile={taskSessionFile}
                activeSessionId={activeSessionId}
                taskNativeSessionLogFile={taskNativeSessionLogFile}
                disableTaskTargetActions={disableTaskTargetActions || taskMenuMembershipLoading}
                disableTaskActions={Boolean(readOnlyReason)}
                disabledReason={
                  readOnlyReason ??
                  (isTemporaryChat
                    ? "Save this temporary chat before changing its task settings."
                    : taskMenuMembershipLoading
                      ? intl.formatMessage({ id: "taskList.disabled.loading" })
                      : !resolvedTaskActionTaskId
                        ? intl.formatMessage({ id: "taskList.disabled.noSession" })
                        : undefined)
                }
                disablePinTaskAction={taskMenuMembershipLoading}
                lifecycle={taskLifecycle}
                hideMobileUnsupportedActions={simplifyForNarrowRemote}
                // Items that open dialogs run after the menu closed (see DeferredDropdownMenuItem).
                Item={DeferredDropdownMenuItem}
                Separator={DropdownMenuSeparator}
                SubMenu={DROPDOWN_MENU_SUB}
                onStartSideChat={
                  activeSessionId
                    ? () => {
                        if (
                          !requestSelectionSideChatOpen(
                            buildSelectionSideChatKey(
                              workspaceIdentity?.trim() || workspaceAbsPath,
                              activeSessionId,
                            ),
                          )
                        ) {
                          toast("The task is not ready to open a side chat yet.");
                        }
                      }
                    : undefined
                }
                onContinueInNewChat={activeSessionId ? () => runTaskAction("fork") : undefined}
                continueInNewChatDisabledReason={continueDisabledReason}
                onContinueInNewWorktree={
                  activeSessionId
                    ? () => {
                        if (
                          !requestContinueInWorktree({
                            workspacePath: workspaceAbsPath,
                            sessionId: activeSessionId,
                          })
                        )
                          toast("Could not open the worktree dialog.");
                      }
                    : undefined
                }
                continueInNewWorktreeDisabledReason={
                  isRemoteWorkspace
                    ? "Worktree continuation requires a local project."
                    : !gitSummary.isRepository
                      ? "This project is not a Git repository."
                      : continueDisabledReason
                }
                continueInProjects={continuationProjects.map((project) => ({
                  identity: project.workspaceIdentity?.trim() || project.workspacePath,
                  label: project.label,
                }))}
                onContinueInProject={
                  activeSessionId && continuationProjects.length > 0
                    ? handleContinueInProject
                    : undefined
                }
                continueInProjectDisabledReason={
                  isTemporaryChat
                    ? "Temporary chats cannot be continued."
                    : continueDisabledReason
                }
                onScheduleTask={() => requestAutomationsOpen({ create: true })}
                scheduleTaskDisabledReason={
                  isRemoteWorkspace ? "Scheduled tasks require a local project." : undefined
                }
                fileManagerDisabledReason={
                  isRemoteWorkspace ? "This folder is on a remote host." : undefined
                }
                onOpenInSplitPane={
                  splitPaneEntry.enabled && activeSessionId
                    ? () => splitPaneEntry.moveSession(taskTarget)
                    : undefined
                }
                openInSplitPaneLabel={MOVE_TO_RIGHT_PANE_LABEL}
                openInSplitPaneDisabled={
                  !activeSessionId || !splitPaneEntry.canMoveSession(taskTarget)
                }
                openInSplitPaneDisabledReason="This chat is already in a split group or there is no room for another pane."
                onOpenInNewWindow={buildOpenTaskInNewWindowHandler(platform, {
                  taskId: resolvedTaskActionTaskId,
                  workspacePath: workspaceAbsPath,
                  workspaceIdentity,
                  remoteSessionId,
                  title: activeTaskMeta?.title,
                })}
                onCopyConversationAsMarkdown={
                  activeSessionId
                    ? () =>
                        requestConversationExportOrExplain(activeSessionId, "copyMarkdown", intl)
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
                  activeSessionId
                    ? () => requestReadOnlyTaskShareOrExplain(activeSessionId, workspaceIdentity?.trim() || workspaceAbsPath, remoteSessionId)
                    : undefined
                }
                onSaveAsRecipe={
                  resolvedTaskActionTaskId &&
                  isLocalAuthoringTarget({
                    workspaceIdentity,
                    remoteSessionId: remoteSessionId ?? null,
                  })
                    ? () =>
                        requestProjectAuthoring({
                          kind: "save-recipe",
                          taskId: resolvedTaskActionTaskId,
                          target: {
                            workspacePath: workspaceAbsPath,
                            ...(workspaceIdentity ? { workspaceIdentity } : {}),
                          },
                        })
                    : undefined
                }
                saveAsRecipeDisabledReason={
                  activeTaskMeta?.status === "running"
                    ? "Wait until the task finishes to save it as a recipe."
                    : undefined
                }
                replayItems={
                  <ReplayAndTerminalMenuItems
                    Item={DeferredDropdownMenuItem}
                    disabled={Boolean(readOnlyReason)}
                    onReplayTask={
                      resolvedTaskActionTaskId
                        ? () =>
                            requestTaskReplay(
                              {
                                taskId: resolvedTaskActionTaskId,
                                workspacePath: workspaceAbsPath,
                                workspaceIdentity,
                              },
                              activeTaskMeta?.title,
                              remoteSessionId,
                              false,
                            )
                        : undefined
                    }
                    onExportReplay={
                      resolvedTaskActionTaskId
                        ? () =>
                            requestTaskReplay(
                              {
                                taskId: resolvedTaskActionTaskId,
                                workspacePath: workspaceAbsPath,
                                workspaceIdentity,
                              },
                              activeTaskMeta?.title,
                              remoteSessionId,
                              true,
                            )
                        : undefined
                    }
                    onOpenInTerminal={
                      resolvedTaskActionTaskId &&
                      activeTaskMeta?.status !== "running" &&
                      isLocalAuthoringTarget({
                        workspaceIdentity,
                        remoteSessionId: remoteSessionId ?? null,
                      })
                        ? () =>
                            requestTerminalHandoff({
                              taskId: resolvedTaskActionTaskId,
                              ...(activeTaskMeta?.title ? { title: activeTaskMeta.title } : {}),
                              target: {
                                workspacePath: workspaceAbsPath,
                                ...(workspaceIdentity ? { workspaceIdentity } : {}),
                              },
                            })
                        : undefined
                    }
                    onMoveToRunner={
                      resolvedTaskActionTaskId &&
                      moveToRunnerAvailable &&
                      activeTaskMeta?.status !== "running" &&
                      isLocalAuthoringTarget({
                        workspaceIdentity,
                        remoteSessionId: remoteSessionId ?? null,
                      })
                        ? () =>
                            requestMoveTaskToRunner({
                              taskId: resolvedTaskActionTaskId,
                              workspacePath: workspaceAbsPath,
                              ...(activeTaskMeta?.title ? { title: activeTaskMeta.title } : {}),
                            })
                        : undefined
                    }
                  />
                }
                onShowWalkthrough={
                  resolvedTaskActionTaskId
                    ? () =>
                        requestEvidence({
                          kind: "walkthrough",
                          taskId: resolvedTaskActionTaskId,
                          ...(activeTaskMeta?.title ? { title: activeTaskMeta.title } : {}),
                          target: {
                            workspacePath: workspaceAbsPath,
                            ...(workspaceIdentity ? { workspaceIdentity } : {}),
                            ...(remoteSessionId ? { remoteSessionId } : {}),
                          },
                        })
                    : undefined
                }
                onTogglePinTask={() => {
                  if (!resolvedTaskActionTaskId) {
                    return;
                  }
                  const optimisticTask = activeTaskMeta ?? null;
                  if (optimisticTask) {
                    // Header by shift pin Before only waiting RPC Successfully updated list cache,
                    // pinned The area will be covered by the old query results during the request. first optimistic switch, failure then roll back.
                    if (workspaceIdentity && !isPinned) {
                      useRemotePinnedTaskStore.getState().upsertTask(optimisticTask);
                      useRemoteTimelineTaskStore
                        .getState()
                        .removeTask(workspaceAbsPath, resolvedTaskActionTaskId, workspaceIdentity);
                    }
                    if (workspaceIdentity && isPinned) {
                      useRemotePinnedTaskStore
                        .getState()
                        .removeTask(workspaceAbsPath, resolvedTaskActionTaskId, workspaceIdentity);
                      useRemoteTimelineTaskStore.getState().upsertTask(optimisticTask);
                    }
                    applyTaskQueryCacheMutation({
                      previousTask: optimisticTask,
                      nextTask: optimisticTask,
                      previousState: { pinned: isPinned, archived: false },
                      nextState: { pinned: !isPinned, archived: false },
                    });
                  }
                  void services.orvletTaskService
                    .setTaskPinned({
                      taskId: resolvedTaskActionTaskId,
                      workspacePath: workspaceAbsPath,
                      pinned: !isPinned,
                      ...(workspaceIdentity ? { workspaceIdentity } : {}),
                    })
                    .then((meta) => {
                      removeOptimisticTaskListItem(
                        workspaceAbsPath,
                        resolvedTaskActionTaskId,
                        workspaceIdentity,
                      );
                      if (workspaceIdentity && !isPinned) {
                        useRemotePinnedTaskStore.getState().upsertTask(meta);
                        useRemoteTimelineTaskStore
                          .getState()
                          .removeTask(
                            workspaceAbsPath,
                            resolvedTaskActionTaskId,
                            workspaceIdentity,
                          );
                      }
                      if (workspaceIdentity && isPinned) {
                        useRemotePinnedTaskStore
                          .getState()
                          .removeTask(
                            workspaceAbsPath,
                            resolvedTaskActionTaskId,
                            workspaceIdentity,
                          );
                        useRemoteTimelineTaskStore.getState().upsertTask(meta);
                      }
                      applyTaskQueryCacheMutation({
                        previousTask: buildHeaderTaskSnapshot(meta),
                        nextTask: meta,
                        previousState: { pinned: !isPinned, archived: false },
                        nextState: { pinned: !isPinned, archived: false },
                      });
                    })
                    .catch(() => {
                      if (optimisticTask) {
                        if (workspaceIdentity && !isPinned) {
                          useRemotePinnedTaskStore
                            .getState()
                            .removeTask(
                              workspaceAbsPath,
                              resolvedTaskActionTaskId,
                              workspaceIdentity,
                            );
                          useRemoteTimelineTaskStore.getState().upsertTask(optimisticTask);
                        }
                        if (workspaceIdentity && isPinned) {
                          useRemotePinnedTaskStore.getState().upsertTask(optimisticTask);
                          useRemoteTimelineTaskStore
                            .getState()
                            .removeTask(
                              workspaceAbsPath,
                              resolvedTaskActionTaskId,
                              workspaceIdentity,
                            );
                        }
                        applyTaskQueryCacheMutation({
                          previousTask: optimisticTask,
                          nextTask: optimisticTask,
                          previousState: { pinned: !isPinned, archived: false },
                          nextState: { pinned: isPinned, archived: false },
                        });
                      }
                      toast(intl.formatMessage({ id: "taskList.pinFailed" }));
                    });
                }}
                onStartRenameTask={handleStartRenameTask}
                onArchiveTask={() => {
                  void handleArchiveTask();
                }}
                onMarkTaskAsUnread={() => {
                  if (!resolvedTaskActionTaskId) {
                    return;
                  }
                  markTaskUnreadByHand((workspaceIdentity ?? "").trim() || workspaceAbsPath, resolvedTaskActionTaskId);
                  void services.orvletTaskService
                    .setTaskUnread({
                      taskId: resolvedTaskActionTaskId,
                      workspacePath: workspaceAbsPath,
                      unread: true,
                      ...(workspaceIdentity ? { workspaceIdentity } : {}),
                    })
                    .then((meta) => {
                      setTaskUnreadIndicator(
                        workspaceAbsPath,
                        resolvedTaskActionTaskId,
                        true,
                        workspaceIdentity,
                      );
                      upsertOptimisticTaskListItem(workspaceAbsPath, meta, workspaceIdentity);
                      if (workspaceIdentity) {
                        if (isPinned) {
                          useRemotePinnedTaskStore.getState().upsertTask(meta);
                        } else {
                          useRemoteTimelineTaskStore.getState().upsertTask(meta);
                        }
                      }
                      applyTaskQueryCacheMutation({
                        previousTask: buildHeaderTaskSnapshot(meta),
                        nextTask: meta,
                        previousState: { pinned: isPinned, archived: false },
                        nextState: { pinned: isPinned, archived: false },
                      });
                    });
                }}
                onOpenTaskFeedback={() => {
                  void handleOpenTaskFeedback();
                }}
                onOpenTaskPathInFileManager={() => {
                  void handleOpenTaskPathInFileManager();
                }}
                onCopyWorkspacePath={() => {
                  void handleCopyText(
                    intl.formatMessage({ id: "appHeader.copyPath" }),
                    workspaceAbsPath,
                  );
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
                  void handleCopyText(
                    intl.formatMessage({ id: "appHeader.copySessionId" }),
                    activeSessionId,
                  );
                }}
                onCopyTaskLink={
                  resolvedTaskActionTaskId
                    ? () => {
                        void handleCopyText(
                          "Copy task link",
                          buildTaskLink({
                            taskId: resolvedTaskActionTaskId,
                            workspacePath: workspaceAbsPath,
                            ...(workspaceIdentity ? { workspaceIdentity } : {}),
                          }),
                        );
                      }
                    : undefined
                }
                onShowLastModelRequest={
                  resolvedTaskActionTaskId
                    ? () => {
                        useLastModelRequestStore.getState().open({
                          taskId: resolvedTaskActionTaskId,
                          workspacePath: workspaceAbsPath,
                          ...(remoteSessionId ? { remoteSessionId } : {}),
                          ...(workspaceIdentity?.trim()
                            ? { workspaceIdentity: workspaceIdentity.trim() }
                            : {}),
                          title: activeTaskMeta?.title ?? null,
                        });
                      }
                    : undefined
                }
                onViewModelTrajectory={
                  resolvedTaskActionTaskId
                    ? () => {
                        useModelTrajectoryStore.getState().requestOpen({
                          taskId: resolvedTaskActionTaskId,
                          workspaceKey: workspaceIdentity?.trim() || workspaceAbsPath,
                          title: activeTaskMeta?.title ?? null,
                        });
                      }
                    : undefined
                }
              />
            </DropdownMenuContent>
          </DropdownMenu>
      )}
      {!isDraftNewTask && !isRemoteWorkspace ? (
        <WorkspaceLocationStrip
          projectName={workspaceContextLabel}
          workspaceName={workspaceContextLabel}
          workspacePath={workspaceAbsPath}
          workspaceIdentity={workspaceIdentity}
          taskId={activeTaskId ?? null}
          gitSummary={gitSummary}
          onRefreshGit={_onRefreshGit}
        />
      ) : null}
      {/* Keep icon/badge controls unclipped; only the served-model warning shrinks if space gets tight. */}
      <div className="flex shrink-0 items-center gap-1">
        <div className="flex shrink-0 items-center gap-1">
          {!isDraftNewTask && activeTaskId ? (
            // Derived PR status of a watched task (specs/pull-request-watch.md); nothing otherwise.
            <PullRequestWatchBadge
              workspacePath={workspaceAbsPath}
              workspaceIdentity={workspaceIdentity}
              taskId={activeTaskId}
              className="px-1"
            />
          ) : null}
          {!isDraftNewTask &&
          activeTaskId &&
          !isRemoteWorkspace &&
          (gitSummary.isRepository || (activeTaskMeta?.pullRequests?.length ?? 0) > 0) ? (
            // Pull requests linked to the task: several, stacked, or from another repository (row 3048).
            <LinkedPullRequestsControl
              workspacePath={workspaceAbsPath}
              workspaceIdentity={workspaceIdentity}
              taskId={activeTaskId}
              detected={activeTaskMeta?.taskId === activeTaskId ? activeTaskMeta.pullRequests : undefined}
            />
          ) : null}
          {!isDraftNewTask && activeTaskId && !isRemoteWorkspace ? (
            // Issues linked to this task beside linked pull requests (specs/unified-issues-hub.md).
            <ThreadLinkedIssuesControl
              workspacePath={workspaceAbsPath}
              workspaceIdentity={workspaceIdentity}
              taskId={activeTaskId}
              taskTitle={activeTaskTitle}
              projectLabel={projectName}
            />
          ) : null}
          {!isDraftNewTask && activeTaskId ? (
            <TaskCostBadge
              workspacePath={workspaceAbsPath}
              workspaceIdentity={workspaceIdentity}
              taskId={activeTaskId}
              refreshKey={
                activeTaskMeta?.taskId === activeTaskId ? activeTaskMeta.updatedAt : undefined
              }
            />
          ) : null}
        </div>
        {!isDraftNewTask && activeTaskId ? (
          // The server served a model other than the configured one (row 1872); names both.
          <ServedModelWarning
            workspacePath={workspaceAbsPath}
            workspaceIdentity={workspaceIdentity}
            taskId={activeTaskId}
            refreshKey={
              activeTaskMeta?.taskId === activeTaskId ? activeTaskMeta.updatedAt : undefined
            }
          />
        ) : null}
        <RemoteSyncDialogs
          canSyncSkills={showRemoteSkillSyncAction}
          canSyncMcp={showRemoteSkillSyncAction}
          canSyncPlugins={showRemoteSkillSyncAction}
          skillOpen={remoteSkillSyncOpen}
          mcpOpen={remoteMcpSyncOpen}
          pluginOpen={remotePluginSyncOpen}
          onSkillOpenChange={setRemoteSkillSyncOpen}
          onMcpOpenChange={setRemoteMcpSyncOpen}
          onPluginOpenChange={setRemotePluginSyncOpen}
          localSkillSyncService={baseServices.skillSyncService}
          remoteSkillSyncService={services.skillSyncService}
          localMcpSyncService={baseServices.mcpSyncService}
          remoteMcpSyncService={services.mcpSyncService}
          localPluginSyncService={baseServices.pluginSyncService}
          remotePluginSyncService={services.pluginSyncService}
          localOrvletAgentService={baseServices.orvletAgentService}
          remoteOrvletAgentService={services.orvletAgentService}
          remoteTarget={remoteTarget}
          skillWorkspacePath={workspaceAbsPath}
          mcpWorkspacePath={workspaceAbsPath}
          pluginWorkspacePath={workspaceAbsPath}
          pluginLocalWorkspacePath={localWorkspacePath}
          mcpLocalWorkspacePath={localWorkspacePath}
          workspaceIdentity={workspaceIdentity}
          onSkillsSynced={async () => {
            await invalidateDeferredDraftSessionForSkillChange({
              orvletSessionService: services.orvletSessionService,
              workspacePath: workspaceAbsPath,
              workspaceIdentity,
              reason: "header-remote-skill-sync",
            });
            await refreshSharedSkillStoreForWorkspace({
              workspacePath: workspaceAbsPath,
              workspaceIdentity,
              skillsService: services.skillsService,
            });
          }}
          onMcpSynced={async () => {
            await useMcpStore
              .getState()
              .ensureLoadedForWorkspace(
                workspaceAbsPath,
                services.mcpSyncService,
                workspaceIdentity,
              );
          }}
          onPluginsSynced={async () => {
            await refreshWorkspacePluginCapabilitiesAfterRemoteSync({
              commandsService: services.commandsService,
              mcpSyncService: services.mcpSyncService,
              reason: "header-remote-plugin-sync",
              skillsService: services.skillsService,
              workspaceIdentity,
              workspacePath: workspaceAbsPath,
              orvletAgentService: services.orvletAgentService,
              orvletSessionService: services.orvletSessionService,
            });
          }}
        />
        {!isDraftNewTask && workspaceActionLoading ? (
          <ControlHintTooltip
            title={workspaceActionLoadingTitle}
            side="bottom"
            align="start"
            className="max-w-84 items-start px-2 py-1.5"
          >
            <span
              role="img"
              aria-label={workspaceActionLoadingTitle}
              className={cn(
                "inline-flex items-center justify-center rounded-full text-foreground-subtle",
                compact ? "size-6" : "size-7",
              )}
            >
              <LoaderIcon className={cn("animate-spin", compact ? "size-3.5" : "size-4")} />
            </span>
          </ControlHintTooltip>
        ) : null}
      </div>
    </div>
  );
}
