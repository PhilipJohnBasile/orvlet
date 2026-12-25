/* eslint-disable max-lines -- workspace Line simultaneously carries overlap, remote state and fast operation, first keep the file receipt. */
import { TaskRestShelf, useTaskRestClock, useTaskRestSplit } from "@/sidebar-tasks/TaskRestUi.js";
import { markTaskUnreadByHand } from "@/store/unreadVisitStore.js";
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
} from "react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ArchiveIcon,
  CheckIcon,
  CircleAlert,
  Cloud,
  CopyIcon,
  Ellipsis,
  GitBranch,
  GitMerge,
  House,
  InfoIcon,
  ListTree,
  LoaderCircle,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  SmilePlusIcon,
  RefreshCwIcon,
  MessageCirclePlus,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import type { useSortable } from "@dnd-kit/sortable";
import { BorderBeam } from "border-beam";
import { STATUS_DOT } from "@/components/workflow-graph/run-status-presentation.js";
import { HostColorChip } from "@/sidebar-tasks/HostColorChip.js";
import { ProjectTriageMenuItems } from "@/sidebar-tasks/ProjectTriageMenuItems.js";
import { ProjectAuthoringMenuItems } from "@/project-authoring/ProjectAuthoringMenuItems.js";
import { ProjectHoverCard } from "@/sidebar-tasks/SidebarHoverCards.js";
import { ProjectMonogram } from "@/ProjectMonogram.js";
import { WorkspacePrStatusPill } from "@/WorkspaceSidebar/WorkspacePrStatusPill.js";
import { taskNeedsAttention } from "@/sidebar-tasks/taskAttention.js";
import { isTaskListRowActive } from "@/v4/taskListRowActivity.js";
import { Button, buttonVariants } from "@/components/ui/button.js";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  buildWorkspaceSessionKey,
  formatRemoteWorkspaceDisplayLabel,
} from "@/lib/remoteWorkspaceHistory.js";
import { getRemoteWorkspaceTooltipDetails } from "@/lib/remoteWorkspaceTooltipDetails.js";
import { TaskList } from "@/TaskList.js";
import { selectWorkspaceOrvletState, useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import type { RemoteConnectionLogEntry } from "@/hooks/useRemoteConnectionLogs.js";
import { ReconnectingRemoteWorkspaceLogTooltip } from "@/WorkspaceSidebar/ReconnectingRemoteWorkspaceLogTooltip.js";
import { cn } from "@/components/lib/utils.js";
import {
  TID_WORKSPACE_CLOSE,
  TID_WORKSPACE_FILE_TREE_BUTTON,
  TID_WORKSPACE_ITEM,
  testId,
} from "@orvlet/shared";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { useBaseWorkspaceServices, useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import {
  applyTaskQueryCacheMutation,
  invalidateTaskQueryCacheByScopes,
} from "@/store/taskQueryCacheStore.js";
import { useRemotePinnedTaskStore } from "@/store/remotePinnedTaskStore.js";
import { useRemoteTimelineTaskStore } from "@/store/remoteTimelineTaskStore.js";
import { logger } from "@/logger.js";
import {
  RemoteSyncDialogs,
  RemoteSyncMenuItems,
  shouldShowRemoteSyncActions,
} from "@/settings/RemoteSyncActions.js";
import { invalidateDeferredDraftSessionForSkillChange } from "@/lib/orvletDraftSkillInvalidation.js";
import { refreshSharedSkillStoreForWorkspace } from "@/lib/skillStoreRefresh.js";
import { refreshWorkspacePluginCapabilitiesAfterRemoteSync } from "@/lib/remotePluginSyncRefresh.js";
import { useMcpStore } from "@/store/mcpStore.js";
import { TaskRowActionButton } from "@/workspace-grouped-tasks/task-row-action-button.js";
import { releaseWorkspaceRuntimeAfterProjectRemoval } from "@/lib/workspaceRuntimeRelease.js";
import {
  hasRunningListedWorkspaceChat,
} from "@/lib/workspaceRemovalSafety.js";
import { listLiveSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { ApplyWorktreeDialog, NewWorktreeTaskDialog, type ApplyWorktreeTarget } from "@/GitPaneWorktrees.js";
import { useProjectDisplayNames } from "@/hooks/useProjectDisplayNames.js";
import { ProjectRenameDialog } from "@/ProjectRenameDialog.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { toast } from "@/components/ui/toast.js";
import { useDefaultBranchPull } from "@/git-action-menu/useDefaultBranchPull.js";
import { ProjectIconDialog } from "@/ProjectIconDialog.js";
import { ProjectIconView } from "@/ProjectIconView.js";
import { useProjectPrefs } from "@/hooks/useProjectPrefs.js";
import { useAutoRepoFavicon } from "@/hooks/useAutoRepoFavicon.js";
import { projectPrefKey, resolveProjectIcon } from "@/lib/projectPrefs.js";
import { ProjectSettingsMenuItems } from "@/v4/project/ProjectSettingsMenuItems.js";
import { ProjectSettingsDialog } from "@/v4/project/ProjectSettingsDialog.js";
import type { ProjectSettingsEntryId } from "@/v4/project/projectSettingsEntries.js";
import { useWorktreeRemoval } from "@/git-action-menu/useWorktreeRemoval.js";
import type { WorktreeProjectInfo } from "@/git-action-menu/worktreeProjectModel.js";
import type { WorktreeAgentOverlap } from "@/workspace-grouped-tasks/worktreeAgents.js";

const EMPTY_AGENT_OVERLAPS: readonly WorktreeAgentOverlap[] = [];
import { SETTLE_REASON_LABEL, type SettleReason } from "@orvlet/shared/workspace-settle";

/** Worktree facts for a project row (specs/worktrees.md, "Worktree projects in the sidebar"). */
/** Move up / Move down menu actions for a project row (specs/sidebar-organization.md, row 2242). */
export interface WorkspaceSidebarProjectMove {
  canMoveUp: boolean;
  canMoveDown: boolean;
  onMoveUp: () => void;
  onMoveDown: () => void;
}

export interface WorkspaceSidebarWorktree {
  info: WorktreeProjectInfo;
  /** `<parent project> · <branch>`. */
  label: string;
  /** Listed indented under its open parent project. */
  nested: boolean;
  /** Settled shelf (specs/worktrees.md, "Settled shelf"): the row's state and its two choices. */
  settle?: {
    settled: boolean;
    reason: SettleReason | null;
    onSettle: () => void;
    onKeepActive: () => void;
  };
}

export type SortableBindings = Pick<ReturnType<typeof useSortable>, "attributes" | "listeners">;

// workspace The line will be rendered during the flowing tool event due to the father-level upgrading;
// TaskList If each time you receive a new empty number group, the equation data will be erroneously defined as a change and accompanied by the updating task line.
const EMPTY_PINNED_TASKS: OrvletTaskMeta[] = [];

function isHomeWorkspacePath(path: string): boolean {
  const normalizedPath = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\/Users\/[^/]+)$/.test(normalizedPath);
}

export const WorkspaceSidebarItem = memo(function WorkspaceSidebarItem({
  tab,
  isActiveWorkspace,
  isExpanded,
  closeTab,
  toggleWorkspaceExpanded,
  onSelectTask,
  onStartDraftInWorkspace,
  taskItems,
  taskListLoading,
  taskListHasMore,
  taskListHasUnread = false,
  taskListLiveWorkflowCount = 0,
  runningAgentCount = 0,
  agentOverlaps = EMPTY_AGENT_OVERLAPS,
  onShowMoreTasks,
  reconnectingRemoteWorkspaceKeys,
  remoteWorkspaceErrorByWorkspaceKey,
  reconnectingRemoteWorkspaceLogsByWorkspaceKey,
  onReconnectRemoteWorkspace,
  onOpenFileTree,
  itemRef,
  itemStyle,
  sortableBindings,
  isDragging = false,
  worktree = null,
  projectMove,
}: {
  tab: WorkspaceTabState;
  isActiveWorkspace: boolean;
  isExpanded: boolean;
  activateTab: (tabId: string) => void;
  closeTab: (tabId: string) => void;
  toggleWorkspaceExpanded: (workspacePath: string) => void;
  onSelectTask: (
    targetWorkspacePath: string,
    taskId: string,
    targetWorkspaceIdentity?: string,
  ) => void;
  onStartDraftInWorkspace: (targetWorkspacePath: string, targetWorkspaceIdentity?: string) => void;
  taskItems: OrvletTaskMeta[];
  taskListLoading: boolean;
  taskListHasMore: boolean;
  taskListHasUnread?: boolean;
  /** Running work within the group run Number; the project is picked up when not read the point side pulse lamps (>1 with the number). */
  taskListLiveWorkflowCount?: number;
  /** Agents working in this worktree now (row 2563). */
  runningAgentCount?: number;
  /** Files two working agents changed in this worktree (row 2563). */
  agentOverlaps?: readonly WorktreeAgentOverlap[];
  onShowMoreTasks: () => void;
  reconnectingRemoteWorkspaceKeys: string[];
  remoteWorkspaceErrorByWorkspaceKey: Record<string, string>;
  reconnectingRemoteWorkspaceLogsByWorkspaceKey: Record<string, RemoteConnectionLogEntry[]>;
  onReconnectRemoteWorkspace: (workspaceKey: string) => Promise<void>;
  onOpenFileTree?: (target: {
    workspacePath: string;
    workspaceName: string;
    workspaceIdentity?: string;
    workspaceRemoteSessionId?: string;
  }) => void;
  itemRef?: (node: HTMLLIElement | null) => void;
  itemStyle?: CSSProperties;
  sortableBindings?: SortableBindings;
  isDragging?: boolean;
  worktree?: WorkspaceSidebarWorktree | null;
  projectMove?: WorkspaceSidebarProjectMove;
}) {
  const { intl } = useOrvletIntl();
  const workspaceOrvletState = useOrvletSessionStore((state) =>
    selectWorkspaceOrvletState(state, tab.workspacePath, tab.workspaceIdentity),
  );
  const activeTaskId = workspaceOrvletState.activeTaskId;
  const removeTaskState = useOrvletSessionStore((state) => state.removeTaskState);
  const upsertOptimisticTaskListItem = useOrvletSessionStore(
    (state) => state.upsertOptimisticTaskListItem,
  );
  const removeOptimisticTaskListItem = useOrvletSessionStore(
    (state) => state.removeOptimisticTaskListItem,
  );
  const setTaskUnreadIndicator = useOrvletSessionStore((state) => state.setTaskUnreadIndicator);
  const services = useWorkspaceServices(
    tab.workspacePath,
    tab.remoteSessionId,
    tab.workspaceIdentity,
    tab.remoteTarget,
  );
  const confirmDialog = useConfirmDialog();
  const baseServices = useBaseWorkspaceServices();
  const orvletTaskService = services.orvletTaskService;
  const restSplit = useTaskRestSplit(taskItems, isActiveWorkspace ? activeTaskId : null);
  useTaskRestClock(taskItems);
  const taskItemsRef = useRef(taskItems);
  taskItemsRef.current = taskItems;
  const workspaceOrvletStateRef = useRef(workspaceOrvletState);
  workspaceOrvletStateRef.current = workspaceOrvletState;
  const findCurrentTaskItem = useCallback((taskId: string) => {
    // The current renewal will be rebuilt taskItems Groups, task operations rebound if they directly depend on the group,
    // Even if the word of the task does not change, it will change the quotation, continue to hit TaskListItem of memo.
    // using ref Read the latest lists when calling, both keep the turnover stable and avoid optimistic updates getting expired meta.
    return taskItemsRef.current.find((task) => task.taskId === taskId) ?? null;
  }, []);
  const [projectSettingsEntry, setProjectSettingsEntry] = useState<ProjectSettingsEntryId | null>(null);
  const isHomeWorkspace = isHomeWorkspacePath(tab.workspacePath);
  const readOnlyReason =
    tab.availability === "unavailable-local-directory"
      ? intl.formatMessage({ id: "workspaceSidebar.unavailableLocalDirectory" })
      : undefined;
  const remoteWorkspaceKey = buildWorkspaceSessionKey(tab);
  const isRemoteWorkspace = Boolean(
    tab.remoteSessionId || tab.remoteTarget || tab.workspaceIdentity,
  );
  const isDisconnectedRemoteWorkspace = Boolean(isRemoteWorkspace && !tab.remoteSessionId);
  const isReconnectPending = Boolean(
    isDisconnectedRemoteWorkspace && reconnectingRemoteWorkspaceKeys.includes(remoteWorkspaceKey),
  );
  const remoteWorkspaceError = remoteWorkspaceErrorByWorkspaceKey[remoteWorkspaceKey];
  // A custom project display name (row 2239) replaces the folder name; a worktree row keeps
  // its own worktree label.
  const { resolve: resolveProjectName, setProjectDisplayName } = useProjectDisplayNames();
  const projectDisplayName = resolveProjectName(tab, tab.label);
  const workspaceSidebarLabel =
    worktree?.label ?? formatRemoteWorkspaceDisplayLabel(projectDisplayName, tab.remoteTarget);
  // Hovering a project or worktree row names the real checkout folder, not only the branch or
  // display name (specs/worktrees.md "Worktree projects in the sidebar").
  const checkoutPath = worktree?.info.worktreePath ?? tab.workspacePath;
  // Worktree operations run on the local Host against the parent checkout recorded in its metadata.
  const removeWorktree = useWorktreeRemoval(baseServices.gitService);
  const [applyWorktreeTarget, setApplyWorktreeTarget] = useState<ApplyWorktreeTarget | null>(null);
  // Project menu → New permanent worktree… (specs/worktrees.md, "Permanent worktrees"); local projects only.
  const [permanentWorktreeOpen, setPermanentWorktreeOpen] = useState(false);
  // Project menu → Rename project… (specs/sidebar-organization.md); worktree rows rename nothing.
  const [projectRenameOpen, setProjectRenameOpen] = useState(false);
  // Project pin, archive and icon (row 3039). A checkout shares its project's icon.
  const projectPrefsApi = useProjectPrefs();
  const [projectIconOpen, setProjectIconOpen] = useState(false);
  // Keep the default branch current (row 3040): local, non-worktree projects only.
  const { settings: pullSettings } = useSettings();
  const defaultBranchPull = useDefaultBranchPull({
    workspacePath: tab.workspacePath,
    workspaceIdentity: tab.workspaceIdentity,
    remoteSessionId: tab.remoteSessionId,
    remoteTarget: tab.remoteTarget,
    eligible: !worktree && !tab.workspaceIdentity?.trim() && !tab.remoteSessionId && !tab.remoteTarget && tab.workspacePurpose !== "conversation",
    automatic: pullSettings?.gitWorkflow?.autoPullDefaultBranch === true,
  });
  const projectIcon = resolveProjectIcon(
    projectPrefsApi.prefs,
    projectPrefKey(tab),
    worktree?.info.parentProjectIdentity ?? null,
  );
  const autoRepoFaviconUrl = useAutoRepoFavicon({
    workspaceKey: projectPrefKey(tab),
    workspacePath: tab.workspacePath,
    enabled:
      !projectIcon &&
      !worktree &&
      !isRemoteWorkspace &&
      !isHomeWorkspace &&
      tab.workspacePurpose !== "conversation" &&
      tab.availability !== "unavailable-local-directory",
    fileService: services.fileService,
  });
  const canCreatePermanentWorktree = !tab.workspaceIdentity?.trim() && !tab.remoteSessionId && !tab.remoteTarget;
  // Every remote row shows each part of its identity (SSH host, Docker container, or a Dev Container's
  // host and project folder) and its folder, so workspaces with the same path stay distinguishable.
  const remoteWorkspaceTooltipDetails = getRemoteWorkspaceTooltipDetails(tab);
  const reconnectRuntimeLogs =
    reconnectingRemoteWorkspaceLogsByWorkspaceKey[remoteWorkspaceKey] ?? [];
  const showRemoteConnectionErrorNotice = Boolean(
    // Only show error notice when actual connection error text is present;
          // avoid conflating disconnected-without-error state with connection failures.
    isDisconnectedRemoteWorkspace && !isReconnectPending && remoteWorkspaceError?.trim(),
  );
  const showReconnectAction = Boolean(isDisconnectedRemoteWorkspace);
  const showFileTreeAction = Boolean(onOpenFileTree && !isDisconnectedRemoteWorkspace);
  const showRemoteSkillSyncAction = shouldShowRemoteSyncActions({
    remoteSessionId: tab.remoteSessionId,
    remoteTarget: tab.remoteTarget,
    clientMode: "desktop-continuous" as const,
    hasLocalSourceService: Boolean(baseServices.skillSyncService),
  });
  // Remote workspace with only a slight background breathing effect prior to reconnection,
  // Activate border animation only while reconnection is in progress
      // so connection feedback is unambiguous.
  const shouldShowRemoteConnectingBorderBeam = isReconnectPending;
  const [isRemoteErrorCopied, setIsRemoteErrorCopied] = useState(false);
  const [remoteSkillSyncOpen, setRemoteSkillSyncOpen] = useState(false);
  const [remoteMcpSyncOpen, setRemoteMcpSyncOpen] = useState(false);
  const [remotePluginSyncOpen, setRemotePluginSyncOpen] = useState(false);
  const [remoteSettingsSyncOpen, setRemoteSettingsSyncOpen] = useState(false);
  const [workspaceRowHovered, setWorkspaceRowHovered] = useState(false);
  const [workspaceRowFocusWithin, setWorkspaceRowFocusWithin] = useState(false);
  const [workspaceActionMenuOpen, setWorkspaceActionMenuOpen] = useState(false);
  const [isHoverNone] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(hover: none)").matches,
  );
  const shouldMountWorkspaceRowActions =
    // workspace action previously permanent DOM, rely only on opacity Hidden; Neighborhood tooltip will be
    // Lack of locations before completion trigger, Shortly displayed the wrong location. switched to interacted when loaded, the menu is kept when opened.
    workspaceRowHovered || workspaceRowFocusWithin || workspaceActionMenuOpen || isHoverNone;
  const remoteErrorCopyResetRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (remoteErrorCopyResetRef.current !== null) {
        window.clearTimeout(remoteErrorCopyResetRef.current);
      }
    };
  }, []);

  const handleWorkspaceOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (isDisconnectedRemoteWorkspace) {
        return;
      }

      // workspace The navigation plan itself will workspace Signed to start.
      // before in Collapsible of onOpenChange No matter how it starts/Activate the first workspace,
      // The next click after the collection will first be activated, and then toggleWorkspaceExpanded The reverse recovery,
      // It appears to be"No longer open after picking up".
      // Here you dissolve the duties: only navigate the draft when it starts; only do when it takes toggle, Avoid the two state updates to compensate each other.
      if (nextOpen) {
        if (!isExpanded) {
          // Opening workspace focuses draft view for this workspace.
          onStartDraftInWorkspace(tab.workspacePath, tab.workspaceIdentity);
        }
      } else if (isExpanded) {
        toggleWorkspaceExpanded(tab.workspacePath);
      }
    },
    [
      isDisconnectedRemoteWorkspace,
      isExpanded,
      onStartDraftInWorkspace,
      tab.workspaceIdentity,
      tab.workspacePath,
      toggleWorkspaceExpanded,
    ],
  );

  const handleSelectTask = useCallback(
    (taskId: string) => {
      // Performance Optimization: Top Floor handleSelectTask It will be under workspacePath Activated tab.
      // Repeat here activate This will trigger an additional round tab store Updated and complete workspace All of them are rendered once.
      onSelectTask(tab.workspacePath, taskId, tab.workspaceIdentity);
    },
    [onSelectTask, tab.workspaceIdentity, tab.workspacePath],
  );

  const handleActionMouseDown = useCallback((event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const handleActionMenuClick = useCallback((event: MouseEvent<HTMLElement>) => {
    // Prevent click events in dropdown from bubbling to CollapsibleTrigger.
    event.stopPropagation();
  }, []);

  const handleCreateThreadClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      if (readOnlyReason) {
        return;
      }
      onStartDraftInWorkspace(tab.workspacePath, tab.workspaceIdentity);
    },
    [onStartDraftInWorkspace, readOnlyReason, tab.workspaceIdentity, tab.workspacePath],
  );

  const handleRemoveWorkspace = useCallback(async () => {
    const workspaceKey = tab.workspaceIdentity?.trim() || tab.workspacePath;
    logger.debug("[WorkspaceSidebarItem] removed workspace", {
      isExpanded,
      workspaceKey,
    });

    if (
      hasRunningListedWorkspaceChat({
        workspaceState: workspaceOrvletStateRef.current,
        taskItems: taskItemsRef.current,
        liveSessions: listLiveSessionsIndexes()
          .filter((index) => (index.workspaceIdentity?.trim() || index.workspacePath) === workspaceKey)
          .flatMap((index) => index.sessions),
      })
    ) {
      const confirmed = await confirmDialog({
        title: intl.formatMessage({ id: "workspaceSidebar.removeRunningWorkspace.title" }),
        description: intl.formatMessage({
          id: "workspaceSidebar.removeRunningWorkspace.description",
        }),
        confirmLabel: intl.formatMessage({ id: "workspaceSidebar.removeRunningWorkspace.confirm" }),
        cancelLabel: intl.formatMessage({ id: "common.cancel" }),
        confirmVariant: "destructive",
      });
      if (!confirmed) {
        logger.debug("[WorkspaceSidebarItem] Users cancell the removal workspace", { workspaceKey });
        return;
      }
    }

    closeTab(tab.id);
    releaseWorkspaceRuntimeAfterProjectRemoval({
      tab: {
        workspacePath: tab.workspacePath,
        workspaceIdentity: tab.workspaceIdentity,
      },
      orvletTaskService,
    });
    // removed workspace Just remove the input and connection history, does not mean that the user wants to hide history tasks:
    // Only the cache, keep it sqlite Indicate the original state, avoid re-connecting the same SSH workspace The following task is like “lost”.
    invalidateTaskQueryCacheByScopes([
      {
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      },
    ]);
  }, [
    baseServices.fileService,
    closeTab,
    confirmDialog,
    intl,
    isExpanded,
    isRemoteWorkspace,
    tab.id,
    tab.workspaceIdentity,
    tab.workspacePath,
    orvletTaskService,
  ]);

  const handleReconnectRemoteWorkspace = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      if (!isDisconnectedRemoteWorkspace || isReconnectPending) {
        return;
      }

      void onReconnectRemoteWorkspace(remoteWorkspaceKey);
    },
    [
      isDisconnectedRemoteWorkspace,
      isReconnectPending,
      onReconnectRemoteWorkspace,
      remoteWorkspaceKey,
    ],
  );

  const handleOpenWorkspaceFileTree = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      if (isDisconnectedRemoteWorkspace || readOnlyReason || !onOpenFileTree) {
        return;
      }

      onOpenFileTree({
        workspacePath: tab.workspacePath,
        workspaceName: tab.label,
        workspaceIdentity: tab.workspaceIdentity,
        workspaceRemoteSessionId: tab.remoteSessionId,
      });
    },
    [
      isDisconnectedRemoteWorkspace,
      onOpenFileTree,
      readOnlyReason,
      tab.label,
      tab.remoteSessionId,
      tab.workspaceIdentity,
      tab.workspacePath,
    ],
  );

  // These TaskList Operations were previously JSX In every time render Create a new closed package.
  // Updated incident workspace In line, even if the task data does not change, it will be transmitted TaskList/TaskListItem of memo.
  const handleRenameTask = useCallback(
    async (taskId: string, title: string) => {
      if (readOnlyReason) {
        return null;
      }
      const previousTask = findCurrentTaskItem(taskId);
      logger.info("[WorkspaceSidebarItem] rename service call start", {
        taskId,
        workspacePath: tab.workspacePath,
        workspaceIdentity: tab.workspaceIdentity,
        previousTitleLength: previousTask?.title.length,
        nextTitleLength: title.length,
      });
      let meta: OrvletTaskMeta;
      try {
        meta = await orvletTaskService.renameTask({
          taskId,
          workspacePath: tab.workspacePath,
          title,
          ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
        });
      } catch (error) {
        logger.error("[WorkspaceSidebarItem] rename service call failed", {
          taskId,
          workspacePath: tab.workspacePath,
          workspaceIdentity: tab.workspaceIdentity,
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
      logger.info("[WorkspaceSidebarItem] rename service call resolved", {
        taskId,
        workspacePath: tab.workspacePath,
        workspaceIdentity: tab.workspaceIdentity,
        resolvedTitleLength: meta.title.length,
      });
      upsertOptimisticTaskListItem(tab.workspacePath, meta, tab.workspaceIdentity);
      if (tab.workspaceIdentity) {
        useRemoteTimelineTaskStore.getState().upsertTask(meta);
      }
      applyTaskQueryCacheMutation({
        previousTask: previousTask ?? meta,
        nextTask: meta,
        previousState: { pinned: false, archived: false },
        nextState: { pinned: false, archived: false },
      });
      logger.info("[WorkspaceSidebarItem] rename cache mutation applied", {
        taskId,
        workspacePath: tab.workspacePath,
        workspaceIdentity: tab.workspaceIdentity,
      });
      return meta;
    },
    [
      tab.workspaceIdentity,
      tab.workspacePath,
      findCurrentTaskItem,
      readOnlyReason,
      upsertOptimisticTaskListItem,
      orvletTaskService,
    ],
  );

  const handleSetTaskPinned = useCallback(
    async (taskId: string, pinned: boolean) => {
      if (readOnlyReason) {
        return null;
      }
      const previousTask = findCurrentTaskItem(taskId);
      if (previousTask) {
        // workspace within pin Previously far away/local RPC Updated after returning pinned and cache,
        // pin The area will first disappear and repair. here first optimisticly synchronize the list membership relationships and roll back when it fails.
        if (tab.workspaceIdentity && pinned) {
          useRemotePinnedTaskStore.getState().upsertTask(previousTask);
          useRemoteTimelineTaskStore
            .getState()
            .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
        }
        if (tab.workspaceIdentity && !pinned) {
          useRemotePinnedTaskStore
            .getState()
            .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
          useRemoteTimelineTaskStore.getState().upsertTask(previousTask);
        }
        applyTaskQueryCacheMutation({
          previousTask,
          nextTask: previousTask,
          previousState: { pinned: false, archived: false },
          nextState: { pinned, archived: false },
        });
      }
      try {
        const meta = await orvletTaskService.setTaskPinned({
          taskId,
          workspacePath: tab.workspacePath,
          pinned,
          ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
        });
        removeOptimisticTaskListItem(tab.workspacePath, taskId, tab.workspaceIdentity);
        if (tab.workspaceIdentity && pinned) {
          useRemotePinnedTaskStore.getState().upsertTask(meta);
          useRemoteTimelineTaskStore
            .getState()
            .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
        }
        if (tab.workspaceIdentity && !pinned) {
          useRemotePinnedTaskStore
            .getState()
            .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
          useRemoteTimelineTaskStore.getState().upsertTask(meta);
        }
        applyTaskQueryCacheMutation({
          previousTask: previousTask ?? meta,
          nextTask: meta,
          previousState: { pinned, archived: false },
          nextState: { pinned, archived: false },
        });
        return meta;
      } catch (error) {
        if (previousTask) {
          if (tab.workspaceIdentity && pinned) {
            useRemotePinnedTaskStore
              .getState()
              .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
            useRemoteTimelineTaskStore.getState().upsertTask(previousTask);
          }
          if (tab.workspaceIdentity && !pinned) {
            useRemotePinnedTaskStore.getState().upsertTask(previousTask);
            useRemoteTimelineTaskStore
              .getState()
              .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
          }
          applyTaskQueryCacheMutation({
            previousTask,
            nextTask: previousTask,
            previousState: { pinned, archived: false },
            nextState: { pinned: false, archived: false },
          });
        }
        throw error;
      }
    },
    [
      removeOptimisticTaskListItem,
      readOnlyReason,
      tab.workspaceIdentity,
      tab.workspacePath,
      findCurrentTaskItem,
      orvletTaskService,
    ],
  );

  const handleArchiveTask = useCallback(
    async (taskId: string) => {
      if (readOnlyReason) {
        return null;
      }
      const previousTask = findCurrentTaskItem(taskId);
      const meta = await orvletTaskService.archiveTask({
        taskId,
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      });
      removeTaskState(tab.workspacePath, taskId, tab.workspaceIdentity);
      if (tab.workspaceIdentity) {
        useRemoteTimelineTaskStore
          .getState()
          .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
        useRemotePinnedTaskStore
          .getState()
          .removeTask(tab.workspacePath, taskId, tab.workspaceIdentity);
      }
      applyTaskQueryCacheMutation({
        previousTask: previousTask ?? meta,
        nextTask: meta,
        previousState: { pinned: false, archived: false },
        nextState: { pinned: false, archived: true },
      });
      return meta;
    },
    [
      removeTaskState,
      readOnlyReason,
      tab.workspaceIdentity,
      tab.workspacePath,
      findCurrentTaskItem,
      orvletTaskService,
    ],
  );

  const handleSetTaskUnread = useCallback(
    async (taskId: string, unread: boolean) => {
      if (readOnlyReason) {
        return null;
      }
      const previousTask = findCurrentTaskItem(taskId);
      if (unread) markTaskUnreadByHand((tab.workspaceIdentity ?? "").trim() || tab.workspacePath, taskId);
      const meta = await orvletTaskService.setTaskUnread({
        taskId,
        workspacePath: tab.workspacePath,
        unread,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      });
      setTaskUnreadIndicator(tab.workspacePath, taskId, unread, tab.workspaceIdentity);
      upsertOptimisticTaskListItem(tab.workspacePath, meta, tab.workspaceIdentity);
      if (tab.workspaceIdentity) {
        useRemoteTimelineTaskStore.getState().upsertTask(meta);
      }
      applyTaskQueryCacheMutation({
        previousTask: previousTask ?? meta,
        nextTask: meta,
        previousState: { pinned: false, archived: false },
        nextState: { pinned: false, archived: false },
      });
      return meta;
    },
    [
      setTaskUnreadIndicator,
      readOnlyReason,
      tab.workspaceIdentity,
      tab.workspacePath,
      findCurrentTaskItem,
      upsertOptimisticTaskListItem,
      orvletTaskService,
    ],
  );

  const handleCopyRemoteWorkspaceError = useCallback(() => {
    if (!remoteWorkspaceError || remoteWorkspaceError.trim().length === 0) {
      return;
    }

    navigator.clipboard.writeText(remoteWorkspaceError).then(() => {
      setIsRemoteErrorCopied(true);
      if (remoteErrorCopyResetRef.current !== null) {
        window.clearTimeout(remoteErrorCopyResetRef.current);
      }
      remoteErrorCopyResetRef.current = window.setTimeout(() => {
        setIsRemoteErrorCopied(false);
        remoteErrorCopyResetRef.current = null;
      }, 1500);
    });
  }, [remoteWorkspaceError]);
  const renderWorkspaceIcon = () => {
    if (projectIcon) {
      return <ProjectIconView icon={projectIcon} displayName={projectDisplayName} />;
    }
    if (worktree) {
      return <GitBranch className="h-4 w-4 text-foreground-subtle" />;
    }
    // workspace before it was hover/When it starts, the directory icon will be cut into a flagship
    // Visually, there will be more than one layer of the “tree-shaped controls”; the current interaction requires only the project icon itself to be kept
    // This reduces noise and also prevents users from understanding it as a separate fence switch.
    if (isExpanded && !isDisconnectedRemoteWorkspace) {
      return isRemoteWorkspace ? (
        <Cloud className="h-4 w-4 text-foreground-subtle" />
      ) : isHomeWorkspace ? (
        <House className="h-4 w-4 text-foreground-subtle" />
      ) : (
        <ProjectMonogram
          displayName={projectDisplayName}
          seedKey={tab.workspaceIdentity?.trim() || tab.workspacePath}
          faviconUrl={autoRepoFaviconUrl}
        />
      );
    }

    return isRemoteWorkspace ? (
      <Cloud className="h-4 w-4 text-foreground-subtle" />
    ) : isHomeWorkspace ? (
      <House className="h-4 w-4 text-foreground-subtle" />
    ) : (
      <ProjectMonogram
        displayName={projectDisplayName}
        seedKey={tab.workspaceIdentity?.trim() || tab.workspacePath}
        faviconUrl={autoRepoFaviconUrl}
      />
    );
  };

  // Project hover card facts (specs/sidebar-organization.md, "Hover cards"), from the loaded tasks.
  const projectHoverFacts = {
    activeTaskCount: restSplit.active.filter(isTaskListRowActive).length,
    attentionTaskCount: restSplit.active.filter(taskNeedsAttention).length,
    defaultBranchNote: defaultBranchPull.note?.message ?? null,
    worktree: worktree
      ? {
          parentLabel: worktree.info.parentWorkspacePath.split(/[\\/]/).filter(Boolean).at(-1) ??
            worktree.info.parentWorkspacePath,
          branch: worktree.info.branch,
        }
      : null,
  };
  const workspaceLabelContent = (
    <div
      className="flex min-w-0 flex-1 items-center gap-2"
      title={checkoutPath}
      aria-description={checkoutPath}
    >
      <span className="relative flex size-5 shrink-0 items-center justify-center">
        {renderWorkspaceIcon()}
      </span>
      <HostColorChip workspaceIdentity={tab.workspaceIdentity} hostLabel={workspaceSidebarLabel} />
      <div className="min-w-0 line-clamp-2 break-words whitespace-normal text-ui-base font-medium leading-normal text-foreground">
        {workspaceSidebarLabel}
      </div>
      {worktree?.settle?.settled && worktree.settle.reason ? (
        <span
          data-testid="workspace-settle-reason"
          data-reason={worktree.settle.reason}
          className="shrink-0 rounded-sm bg-surface-hover px-1 text-ui-xs leading-4 text-foreground-subtle"
        >
          {SETTLE_REASON_LABEL[worktree.settle.reason]}
        </span>
      ) : null}
      {worktree && runningAgentCount > 0 ? (
        <span
          data-testid="workspace-agent-count"
          data-count={String(runningAgentCount)}
          aria-label={intl.formatMessage(
            {
              id:
                runningAgentCount === 1
                  ? "taskList.worktreeAgents.one"
                  : "taskList.worktreeAgents.other",
            },
            { count: String(runningAgentCount) },
          )}
          className="shrink-0 rounded-sm bg-surface-hover px-1 text-ui-xs leading-4 text-foreground-subtle"
        >
          {runningAgentCount === 1
            ? intl.formatMessage({ id: "taskList.worktreeAgents.one" }, { count: "1" })
            : intl.formatMessage(
                { id: "taskList.worktreeAgents.other" },
                { count: String(runningAgentCount) },
              )}
        </span>
      ) : null}
      <WorkspacePrStatusPill
        workspacePath={tab.workspacePath}
        workspaceIdentity={tab.workspaceIdentity}
      />
      {!isExpanded && taskListHasUnread ? (
        <span
          aria-hidden="true"
          data-workspace-unread-indicator="true"
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-sky-500 dark:bg-sky-400"
        />
      ) : null}
      {!isExpanded && taskListLiveWorkflowCount > 0 ? (
        // Workflow operating line summary:
        // They only run run; Unconfirmed unconfirmed is not possible.
        <span
          data-workspace-workflow-indicator="true"
          data-count={String(taskListLiveWorkflowCount)}
          aria-label={intl.formatMessage(
            { id: "taskList.workflowRun.liveCount" },
            { count: String(taskListLiveWorkflowCount) },
          )}
          className="flex shrink-0 items-center gap-1 text-ui-xs leading-none text-foreground-subtle"
        >
          <span aria-hidden="true" className={cn("size-1.5 rounded-full", STATUS_DOT.running)} />
          {taskListLiveWorkflowCount > 1 ? taskListLiveWorkflowCount : null}
        </span>
      ) : null}
      {readOnlyReason ? (
        <ControlHintTooltip title={readOnlyReason} side="right" align="center">
          <span
            role="img"
            aria-label={readOnlyReason}
            tabIndex={0}
            className="flex size-4 shrink-0 items-center justify-center"
          >
            <CircleAlert className="size-3.5 text-destructive" />
          </span>
        </ControlHintTooltip>
      ) : null}
    </div>
  );

  return (
    <li
      ref={itemRef}
      style={itemStyle}
      className={cn("space-y-2", worktree?.nested && "ml-4")}
      data-worktree-project={worktree ? "true" : undefined}
      data-worktree-nested={worktree ? String(worktree.nested) : undefined}
    >
      <Collapsible
        className="flex flex-col gap-1"
        open={isExpanded && !isDisconnectedRemoteWorkspace}
        onOpenChange={handleWorkspaceOpenChange}
      >
        <BorderBeam
          size="line"
          colorVariant="colorful"
          duration={1.96}
          active={shouldShowRemoteConnectingBorderBeam}
          borderRadius={8}
        >
          <div
            className={cn(
              "group flex items-center gap-2 rounded-lg transition-[background-color,box-shadow]",
              isReconnectPending
                ? "bg-brand/10 workspace-remote-connecting-breathe"
                : isDisconnectedRemoteWorkspace
                  ? "bg-warning/8"
                  : null,
              // "sticky top-0 z-10", // TODO: when pulling workspace Not to remove the suspension
              isDragging && "bg-selected shadow-xl",
            )}
          >
            <CollapsibleTrigger asChild>
              <div
                role="button"
                tabIndex={0}
                data-testid={testId(TID_WORKSPACE_ITEM, tab.workspacePath)}
                aria-description={checkoutPath}
                title={remoteWorkspaceTooltipDetails ? undefined : projectDisplayName}
                className={cn(
                  buttonVariants({ variant: "ghost", size: "default" }),
                  /*
                   * CollapsibleTrigger It is automatically injected aria-expanded.
                   * It is reused here ghost button After the transition, the whole aria-expanded:bg-surface-hover
                   * causes workspace The first starts like"being chosen"The background color appears.
                   * Closed remote workspace cannot expand the task list; disable hover expand suggestion.
                   */
                  "flex h-auto min-h-8 min-w-0 flex-1 justify-start gap-2 rounded-lg py-1.5 pl-2.5 pr-1 text-left text-foreground aria-expanded:bg-transparent aria-expanded:text-foreground",
                  "hover:bg-surface-hover hover:text-foreground",
                  isDisconnectedRemoteWorkspace &&
                    "hover:bg-transparent aria-expanded:bg-transparent",
                  sortableBindings && "cursor-grab active:cursor-grabbing",
                )}
                onMouseEnter={() => setWorkspaceRowHovered(true)}
                onMouseLeave={() => setWorkspaceRowHovered(false)}
                onFocusCapture={() => setWorkspaceRowFocusWithin(true)}
                onBlurCapture={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setWorkspaceRowFocusWithin(false);
                  }
                }}
                {...(sortableBindings?.attributes ?? {})}
                {...(sortableBindings?.listeners ?? {})}
              >
                {remoteWorkspaceTooltipDetails ? (
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>{workspaceLabelContent}</TooltipTrigger>
                      <TooltipContent
                        side="right"
                        align="start"
                        sideOffset={6}
                        className="max-w-80 flex-col items-start gap-2 p-2.5 text-left"
                      >
                        <span className="text-ui-sm font-medium text-tooltip-foreground">
                          {remoteWorkspaceTooltipDetails.connectionLabel ??
                            intl.formatMessage({
                              id: "workspaceSidebar.sshConnectionTitle",
                            })}
                        </span>
                        <dl className="grid w-full grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 text-ui-sm/relaxed text-tooltip-foreground">
                          {remoteWorkspaceTooltipDetails.alias ? (
                            <>
                              <dt className="font-medium">
                                {intl.formatMessage({
                                  id: "workspaceSidebar.sshConnectionAlias",
                                })}
                              </dt>
                              <dd className="min-w-0 break-all font-mono">
                                {remoteWorkspaceTooltipDetails.alias}
                              </dd>
                            </>
                          ) : null}
                          {remoteWorkspaceTooltipDetails.hostLabel ? (
                            <>
                              <dt className="font-medium">
                                {intl.formatMessage({
                                  id: "workspaceSidebar.sshConnectionHost",
                                })}
                              </dt>
                              <dd className="min-w-0 break-all font-mono">
                                {remoteWorkspaceTooltipDetails.hostLabel}
                              </dd>
                            </>
                          ) : null}
                          {remoteWorkspaceTooltipDetails.projectFolder ? (
                            <>
                              <dt className="font-medium">
                                {intl.formatMessage({
                                  id: "devcontainer.workspaceFolder",
                                })}
                              </dt>
                              <dd className="min-w-0 break-all font-mono">
                                {remoteWorkspaceTooltipDetails.projectFolder}
                              </dd>
                            </>
                          ) : null}
                          <dt className="font-medium">
                            {intl.formatMessage({
                              id: "workspaceSidebar.sshConnectionPath",
                            })}
                          </dt>
                          <dd className="min-w-0 break-all font-mono">
                            {remoteWorkspaceTooltipDetails.workspacePath}
                          </dd>
                        </dl>
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                ) : (
                  <ProjectHoverCard
                    label={workspaceSidebarLabel}
                    facts={projectHoverFacts}
                    workspacePath={tab.workspacePath}
                    services={services}
                  >
                    {workspaceLabelContent}
                  </ProjectHoverCard>
                )}

                <div className="flex shrink-0 items-center gap-2">
                  {/* {isRemoteWorkspace && isReconnectPending ? (
                    <ReconnectingRemoteWorkspaceLogTooltip
                      logs={reconnectRuntimeLogs}
                    />
                  ) : null} */}
                  <div className="flex shrink-0 items-center gap-1">
                    {shouldMountWorkspaceRowActions ? (
                      <DropdownMenu
                        open={workspaceActionMenuOpen}
                        onOpenChange={setWorkspaceActionMenuOpen}
                      >
                        <ControlHintTooltip title={intl.formatMessage({ id: "common.more" })}>
                          <DropdownMenuTrigger asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              className="shrink-0 text-foreground-subtle hover:bg-surface-hover hover:text-foreground"
                              onMouseDown={handleActionMouseDown}
                              aria-label={intl.formatMessage({ id: "common.more" })}
                            >
                              <Ellipsis className="h-3.5 w-3.5" />
                            </Button>
                          </DropdownMenuTrigger>
                        </ControlHintTooltip>
                        <DropdownMenuContent align="end" onClick={handleActionMenuClick}>
                          <ProjectTriageMenuItems
                            project={{
                              workspacePath: tab.workspacePath,
                              label: workspaceSidebarLabel,
                              ...(tab.workspaceIdentity
                                ? { workspaceIdentity: tab.workspaceIdentity }
                                : {}),
                              ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
                              ...(tab.remoteTarget ? { remoteTarget: tab.remoteTarget } : {}),
                            }}
                          />
                          <ProjectAuthoringMenuItems
                            workspacePath={tab.workspacePath}
                            workspaceIdentity={tab.workspaceIdentity}
                            remoteSessionId={tab.remoteSessionId}
                            hasRemoteTarget={Boolean(tab.remoteTarget)}
                          />
                          <ProjectSettingsMenuItems
                            remote={Boolean(tab.remoteTarget) || Boolean(tab.remoteSessionId)}
                            onOpen={setProjectSettingsEntry}
                          />
                          <RemoteSyncMenuItems
                            canSyncSkills={showRemoteSkillSyncAction}
                            canSyncMcp={showRemoteSkillSyncAction}
                            canSyncPlugins={showRemoteSkillSyncAction}
                            stopMouseDownPropagation
                            onOpenSkillSync={() => setRemoteSkillSyncOpen(true)}
                            onOpenMcpSync={() => setRemoteMcpSyncOpen(true)}
                            onOpenPluginSync={() => setRemotePluginSyncOpen(true)}
                            {...(showRemoteSkillSyncAction
                              ? { onOpenSettingsSync: () => setRemoteSettingsSyncOpen(true) }
                              : {})}
                          />
                          {canCreatePermanentWorktree ? (
                            <DropdownMenuItem
                              data-testid="workspace-worktree-new-permanent"
                              onSelect={() => setPermanentWorktreeOpen(true)}
                            >
                              <GitBranch className="h-3.5 w-3.5" />
                              New permanent worktree…
                            </DropdownMenuItem>
                          ) : null}
                          {worktree ? (
                            <>
                              <DropdownMenuItem
                                data-testid="workspace-worktree-apply"
                                onSelect={() =>
                                  setApplyWorktreeTarget({
                                    path: worktree.info.worktreePath,
                                    branch: worktree.info.branch,
                                    workspacePath: worktree.info.parentWorkspacePath,
                                  })
                                }
                              >
                                <GitMerge className="h-3.5 w-3.5" />
                                Apply to local checkout…
                              </DropdownMenuItem>
                              {worktree.settle ? (
                                <DropdownMenuItem
                                  data-testid={worktree.settle.settled ? "workspace-worktree-keep-active" : "workspace-worktree-settle"}
                                  onSelect={worktree.settle.settled ? worktree.settle.onKeepActive : worktree.settle.onSettle}
                                >
                                  <ArchiveIcon className="h-3.5 w-3.5" />
                                  {worktree.settle.settled ? "Keep active" : "Settle"}
                                </DropdownMenuItem>
                              ) : null}
                              <DropdownMenuItem
                                data-testid="workspace-worktree-remove"
                                onSelect={() => {
                                  void removeWorktree({
                                    parentWorkspacePath: worktree.info.parentWorkspacePath,
                                    worktreePath: worktree.info.worktreePath,
                                    branch: worktree.info.branch,
                                    ...(worktree.info.permanent ? { permanent: true } : {}),
                                  });
                                }}
                              >
                                <Trash2Icon className="h-3.5 w-3.5" />
                                Remove worktree…
                              </DropdownMenuItem>
                            </>
                          ) : null}
                          {projectMove ? (
                            <>
                              <DropdownMenuItem
                                data-testid="workspace-move-project-up"
                                disabled={!projectMove.canMoveUp}
                                onSelect={projectMove.onMoveUp}
                              >
                                <ArrowUpIcon className="h-3.5 w-3.5" />
                                {intl.formatMessage({ id: "workspaceSidebar.moveProjectUp" })}
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                data-testid="workspace-move-project-down"
                                disabled={!projectMove.canMoveDown}
                                onSelect={projectMove.onMoveDown}
                              >
                                <ArrowDownIcon className="h-3.5 w-3.5" />
                                {intl.formatMessage({ id: "workspaceSidebar.moveProjectDown" })}
                              </DropdownMenuItem>
                            </>
                          ) : null}
                          {!worktree ? (
                            <>
                              <DropdownMenuItem
                                data-testid="workspace-pin-project"
                                onSelect={() => void projectPrefsApi.setPinned(tab, !projectPrefsApi.isPinned(tab))}
                              >
                                {projectPrefsApi.isPinned(tab) ? (
                                  <PinOffIcon className="h-3.5 w-3.5" />
                                ) : (
                                  <PinIcon className="h-3.5 w-3.5" />
                                )}
                                {intl.formatMessage({
                                  id: projectPrefsApi.isPinned(tab)
                                    ? "workspaceSidebar.unpinProject"
                                    : "workspaceSidebar.pinProject",
                                })}
                              </DropdownMenuItem>
                              {!tab.workspaceIdentity?.trim() && !tab.remoteSessionId && !tab.remoteTarget ? (
                                <DropdownMenuItem
                                  data-testid="workspace-pull-default-branch"
                                  onSelect={() => void defaultBranchPull.pullNow()}
                                >
                                  <GitMerge className="h-3.5 w-3.5" />
                                  {intl.formatMessage({ id: "workspaceSidebar.pullDefaultBranch" })}
                                </DropdownMenuItem>
                              ) : null}
                              <DropdownMenuItem
                                data-testid="workspace-archive-project"
                                onSelect={() => {
                                  void projectPrefsApi.setArchived(tab, true);
                                  toast(intl.formatMessage({ id: "workspaceSidebar.archiveProjectToast" }, { project: projectDisplayName }));
                                }}
                              >
                                <ArchiveIcon className="h-3.5 w-3.5" />
                                {intl.formatMessage({ id: "workspaceSidebar.archiveProject" })}
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                data-testid="workspace-project-icon"
                                onSelect={() => setProjectIconOpen(true)}
                              >
                                <SmilePlusIcon className="h-3.5 w-3.5" />
                                {intl.formatMessage({ id: "workspaceSidebar.projectIcon" })}
                              </DropdownMenuItem>
                            </>
                          ) : null}
                          {!worktree ? (
                            <DropdownMenuItem
                              data-testid="workspace-rename-project"
                              onSelect={() => setProjectRenameOpen(true)}
                            >
                              <PencilIcon className="h-3.5 w-3.5" />
                              {intl.formatMessage({ id: "workspaceSidebar.renameProject" })}…
                            </DropdownMenuItem>
                          ) : null}
                          <DropdownMenuItem
                            data-testid={testId(TID_WORKSPACE_CLOSE, tab.workspacePath)}
                            onMouseDown={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                            }}
                            onSelect={(event) => {
                              event.preventDefault();
                              void handleRemoveWorkspace();
                            }}
                          >
                            <XIcon className="h-3.5 w-3.5" />
                            {intl.formatMessage({
                              id: "workspaceSidebar.remove",
                            })}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    ) : null}
                    {shouldMountWorkspaceRowActions && showFileTreeAction ? (
                      <span className="shrink-0">
                        {/* Project The document tree entrance is covered separately hover:bg-surface-hover,
                            and Pinned / Grouped of bg-hover Unconformity: Three entrance unified repeat the same action. */}
                        <TaskRowActionButton
                          // The button is inherited ghost , the main foreground colour, which results in a lack of clarity in the three maps of the same group.
                          className="text-foreground-subtle hover:text-foreground"
                          label={intl.formatMessage({
                            id: "workspaceSidebar.showFileTree",
                          })}
                          onClick={handleOpenWorkspaceFileTree}
                          showTooltip
                          disabledReason={readOnlyReason}
                          testId={testId(TID_WORKSPACE_FILE_TREE_BUTTON, tab.workspacePath)}
                        >
                          <ListTree className="h-3.5 w-3.5" />
                        </TaskRowActionButton>
                      </span>
                    ) : null}
                    {showRemoteConnectionErrorNotice ? (
                      remoteWorkspaceError ? (
                        <TooltipProvider>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <div
                                className="flex size-6 shrink-0 items-center justify-center !text-warning cursor-help"
                                aria-label={intl.formatMessage({
                                  id: "workspaceSidebar.notConnected",
                                })}
                              >
                                <InfoIcon className="h-3.5 w-3.5" />
                              </div>
                            </TooltipTrigger>
                            <TooltipContent
                              side="top"
                              align="center"
                              sideOffset={4}
                              className="w-72 max-w-72 items-center gap-2 p-2.5"
                            >
                              {/*
                               * Distance connection fails tooltip Previous Post “Title” + The internal card’s two parts of structure,
                               * in sidebar This high-density area will look too layer, like a mini-plug window, not light enough.
                               * It is back to normal tooltip Word: Placing the wrong original text directly into a layer and copying the button,
                               * Maintain readability and copying capabilities while avoiding visual excess design.
                               */}
                              <pre className="max-h-32 min-w-0 flex-1 overflow-auto text-ui-sm/relaxed whitespace-pre-wrap break-words font-mono text-tooltip-foreground">
                                {remoteWorkspaceError}
                              </pre>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-md"
                                className="mt-0.5 size-6 shrink-0 text-tooltip-foreground/80 hover:bg-tooltip-tag hover:text-tooltip-foreground"
                                onClick={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  handleCopyRemoteWorkspaceError();
                                }}
                                title={intl.formatMessage({
                                  id: isRemoteErrorCopied
                                    ? "chat.toolCall.copyError.copied"
                                    : "chat.toolCall.copyError",
                                })}
                                aria-label={intl.formatMessage({
                                  id: isRemoteErrorCopied
                                    ? "chat.toolCall.copyError.copied"
                                    : "chat.toolCall.copyError",
                                })}
                              >
                                {isRemoteErrorCopied ? (
                                  <CheckIcon className="size-3" />
                                ) : (
                                  <CopyIcon className="size-3" />
                                )}
                              </Button>
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      ) : (
                        <ControlHintTooltip
                          title={intl.formatMessage({
                            id: "workspaceSidebar.notConnected",
                          })}
                        >
                          <div
                            className="flex size-6 shrink-0 items-center justify-center !text-warning"
                            aria-label={intl.formatMessage({
                              id: "workspaceSidebar.notConnected",
                            })}
                          >
                            <InfoIcon className="h-3.5 w-3.5" />
                          </div>
                        </ControlHintTooltip>
                      )
                    ) : null}
                    {showReconnectAction ? (
                      isReconnectPending ? (
                        <ReconnectingRemoteWorkspaceLogTooltip logs={reconnectRuntimeLogs}>
                          {/* SSH workspace In the middle, the right side was only spinning The symbol,
                              Users can’t confirm which step is the connection card in the chatting page task list SSH dialog The connection log tooltip,
                              Keep the line layout stable while placing the diagnosis information hover in the Floor. */}
                          <div
                            role="status"
                            className={cn(
                              buttonVariants({ variant: "ghost", size: "icon-sm" }),
                              "shrink-0 text-foreground opacity-100 hover:bg-surface-hover hover:text-foreground",
                            )}
                            onMouseDown={handleActionMouseDown}
                            aria-label={intl.formatMessage({
                              id: "workspaceSidebar.connecting",
                            })}
                          >
                            <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                          </div>
                        </ReconnectingRemoteWorkspaceLogTooltip>
                      ) : (
                        <ControlHintTooltip
                          title={intl.formatMessage({
                            id: "workspaceSidebar.reconnect",
                          })}
                          side="right"
                          align="center"
                        >
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            className="shrink-0 text-foreground opacity-100 hover:bg-surface-hover hover:text-foreground disabled:opacity-100"
                            onMouseDown={handleActionMouseDown}
                            onClick={handleReconnectRemoteWorkspace}
                            aria-label={intl.formatMessage({
                              id: "workspaceSidebar.reconnect",
                            })}
                          >
                            <RefreshCwIcon className="h-3.5 w-3.5" />
                          </Button>
                        </ControlHintTooltip>
                      )
                    ) : shouldMountWorkspaceRowActions ? (
                      <ControlHintTooltip
                        title={readOnlyReason ?? intl.formatMessage({ id: "taskList.newThread" })}
                      >
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="shrink-0 text-foreground-subtle hover:bg-surface-hover hover:text-foreground"
                          onMouseDown={handleActionMouseDown}
                          onClick={handleCreateThreadClick}
                          disabled={Boolean(readOnlyReason)}
                          aria-label={intl.formatMessage({
                            id: "taskList.newThread",
                          })}
                        >
                          <MessageCirclePlus className="h-3.5 w-3.5" />
                        </Button>
                      </ControlHintTooltip>
                    ) : null}
                  </div>
                </div>
              </div>
            </CollapsibleTrigger>
          </div>
        </BorderBeam>

        {worktree && agentOverlaps.length > 0 ? (
          <div
            role="status"
            data-testid="workspace-agent-overlap-warning"
            data-paths={agentOverlaps.map((overlap) => overlap.path).join("\n")}
            className="ml-6 rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-ui-xs leading-4 text-foreground"
          >
            {intl.formatMessage(
              {
                id:
                  agentOverlaps.length === 1
                    ? "taskList.worktreeAgents.overlap.one"
                    : "taskList.worktreeAgents.overlap.other",
              },
              {
                count: String(agentOverlaps.length),
                path: agentOverlaps[0]?.path ?? "",
              },
            )}
          </div>
        ) : null}

        <CollapsibleContent>
          <TaskList
            workspacePath={tab.workspacePath}
            remoteSessionId={tab.remoteSessionId}
            workspaceIdentity={tab.workspaceIdentity}
            tasks={restSplit.active}
            pinnedTasks={EMPTY_PINNED_TASKS}
            activeTaskId={isActiveWorkspace ? activeTaskId : null}
            onSelectTask={handleSelectTask}
            showCreateButton={false}
            showFooter={false}
            loading={taskListLoading}
            hasMore={taskListHasMore}
            onShowMore={onShowMoreTasks}
            onRenameTask={handleRenameTask}
            onSetTaskPinned={handleSetTaskPinned}
            onArchiveTask={handleArchiveTask}
            onSetTaskUnread={handleSetTaskUnread}
            readOnlyReason={readOnlyReason}
          />
          <TaskRestShelf tasks={restSplit.resting} onSelectTask={handleSelectTask} {...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {})} />
        </CollapsibleContent>
      </Collapsible>
      {projectSettingsEntry ? (
        <ProjectSettingsDialog
          target={{
            workspacePath: tab.workspacePath,
            ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
            ...(tab.workspacePurpose ? { workspacePurpose: tab.workspacePurpose } : {}),
            ...(workspaceSidebarLabel ? { label: workspaceSidebarLabel } : {}),
          }}
          entry={projectSettingsEntry}
          onOpenChange={(open) => {
            if (!open) setProjectSettingsEntry(null);
          }}
        />
      ) : null}
      {!worktree ? (
        <ProjectIconDialog
          open={projectIconOpen}
          displayName={projectDisplayName}
          current={projectIcon}
          intl={intl}
          onOpenChange={setProjectIconOpen}
          onChoose={(icon) => void projectPrefsApi.setIcon(tab, icon)}
        />
      ) : null}
      {!worktree ? (
        <ProjectRenameDialog
          open={projectRenameOpen}
          currentName={projectDisplayName}
          folderName={tab.label}
          intl={intl}
          onOpenChange={setProjectRenameOpen}
          onConfirm={(name) => {
            void setProjectDisplayName(tab, name, tab.label);
            setProjectRenameOpen(false);
          }}
        />
      ) : null}
      {canCreatePermanentWorktree ? (
        <NewWorktreeTaskDialog
          open={permanentWorktreeOpen}
          onOpenChange={setPermanentWorktreeOpen}
          workspacePath={tab.workspacePath}
          permanent
        />
      ) : null}
      {worktree ? (
        <ApplyWorktreeDialog
          worktree={applyWorktreeTarget}
          onClose={() => setApplyWorktreeTarget(null)}
          onApplied={() => {}}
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
        remoteTarget={tab.remoteTarget}
        settingsOpen={remoteSettingsSyncOpen}
        onSettingsOpenChange={setRemoteSettingsSyncOpen}
        localSettingService={baseServices.settingService}
        remoteSettingService={services.settingService}
        skillWorkspacePath={tab.workspacePath}
        mcpWorkspacePath={tab.workspacePath}
        pluginWorkspacePath={tab.workspacePath}
        pluginLocalWorkspacePath={tab.localWorkspacePath}
        mcpLocalWorkspacePath={tab.localWorkspacePath}
        workspaceIdentity={tab.workspaceIdentity}
        onSkillsSynced={async () => {
          await invalidateDeferredDraftSessionForSkillChange({
            orvletSessionService: services.orvletSessionService,
            workspacePath: tab.workspacePath,
            workspaceIdentity: tab.workspaceIdentity,
            reason: "sidebar-remote-skill-sync",
          });
          await refreshSharedSkillStoreForWorkspace({
            workspacePath: tab.workspacePath,
            workspaceIdentity: tab.workspaceIdentity,
            skillsService: services.skillsService,
          });
        }}
        onMcpSynced={async () => {
          await useMcpStore
            .getState()
            .ensureLoadedForWorkspace(
              tab.workspacePath,
              services.mcpSyncService,
              tab.workspaceIdentity,
            );
        }}
        onPluginsSynced={async () => {
          await refreshWorkspacePluginCapabilitiesAfterRemoteSync({
            commandsService: services.commandsService,
            mcpSyncService: services.mcpSyncService,
            reason: "sidebar-remote-plugin-sync",
            skillsService: services.skillsService,
            workspaceIdentity: tab.workspaceIdentity,
            workspacePath: tab.workspacePath,
            orvletAgentService: services.orvletAgentService,
            orvletSessionService: services.orvletSessionService,
          });
        }}
      />
    </li>
  );
});
WorkspaceSidebarItem.displayName = "WorkspaceSidebarItem";
