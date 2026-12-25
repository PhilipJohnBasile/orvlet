/* eslint-disable max-lines -- Keep the archive-view switch with the existing sidebar state in this file. */
import { useWorkingFoldStore } from "@/sidebar-tasks/workingFoldStore.js";
import {
  addSettingsSectionChangeListener,
  readLastSettingsSection,
  setPendingSettingsSection,
} from "@/lib/settingsNavigation.js";
import { isCapabilitySection, isModelSection } from "@/settings/capabilitiesSheetModel.js";
import { TaskSnoozeDialogHost } from "@/sidebar-tasks/TaskRestUi.js";
import { EdgeRail } from "@/app-shell/EdgeRail.js";
import { getPathLeaf } from "@/lib/path.js";
import { buildRailClusters, useEdgeRailStore } from "@/lib/edgeRail.js";
import { FolderTree as RailFilesIcon, ListTodo as RailTasksIcon } from "lucide-react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { SidebarCustomizeDialog } from "@/WorkspaceSidebar/SidebarCustomizeDialog.js";
import { useSidebarCustomization } from "@/hooks/useSidebarCustomization.js";
import { reorderSidebarSection, type SidebarShortcutId } from "@/lib/sidebarCustomization.js";
import { NewTaskButtonGroup } from "@/NewTaskButtonGroup.js";
import { isLocalAuthoringTarget, requestProjectAuthoring } from "@/project-authoring/projectAuthoringRequests.js";
import { requestEvidence } from "@/attempts/evidenceRequests.js";
import { addAppControlSurfaceListener } from "@/app-control/appControlRequests.js";
import { WorkspaceArchivedTasksFlatSection } from "@/WorkspaceArchivedTasksFlatSection.js";
import { WorkspaceFileTree } from "@/WorkspaceFileTree.js";
import { WorkspaceGroupedTasksSection } from "@/WorkspaceGroupedTasksSection.js";
import { NestInFolderDialog } from "@/sidebar-tasks/NestInFolderDialog.js";
import { SidebarSpacesMenu } from "@/sidebar-tasks/SidebarSpacesMenu.js";
import { filterProjectTabsBySpace, findActiveSpace, useSidebarSpacesStore } from "@/sidebar-tasks/spaces.js";
import { WorkspacePinnedTasksSection } from "@/WorkspacePinnedTasksSection.js";
import { WorkspacePurposeSection } from "@/WorkspaceSidebar/WorkspacePurposeSection.js";
import {
  resolveSidebarTaskGroupTogglePresentation,
  type SidebarTaskGroupTogglePresentation,
} from "@/WorkspaceSidebar/taskGroupTogglePresentation.js";
import { WorkspaceSidebarFooter } from "@/WorkspaceSidebarFooter.js";
import { useSidebarFolderDrop } from "@/WorkspaceSidebar/useSidebarFolderDrop.js";
import { SidebarCollectionsSection } from "@/WorkspaceSidebar/SidebarCollectionsSection.js";
import {
  SIDEBAR_SORT_MENU_OPTIONS,
  SIDEBAR_VIEW_MENU_OPTIONS,
  isSidebarTaskViewValue,
  resolveSidebarViewMenuPresentation,
} from "@/WorkspaceSidebar/sidebarViewMenu.js";
import { useTaskCollectionsSync } from "@/hooks/useTaskCollectionsSync.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { arrangeProjectTabsWithWorktrees, worktreeProjectKey } from "@/git-action-menu/worktreeProjectModel.js";
import { resolveWorktreePreferences } from "@orvlet/shared";
import { useSettings } from "@/hooks/useSettingService.js";
import { orderProjects } from "@/lib/projectPrefs.js";
import { useProjectPrefs } from "@/hooks/useProjectPrefs.js";
import { applyProjectPrefsToLayout } from "@/WorkspaceSidebar/projectPrefsLayout.js";
import { ArchivedProjectsList } from "@/WorkspaceSidebar/ArchivedProjectsList.js";
import { useWorkspaceSettle } from "@/WorkspaceSidebar/useWorkspaceSettle.js";
import { useRunOnSettle } from "@/WorkspaceSidebar/useRunOnSettle.js";
import { useWorkspaceSettleStore } from "@/store/workspaceSettleStore.js";
import { buildSettledShelfLayout } from "@/WorkspaceSidebar/settledShelfLayout.js";
import { SettledShelfHeader } from "@/WorkspaceSidebar/SettledShelfHeader.js";
import { findNextAttentionTask } from "@/WorkspaceSidebar/prStatusPillModel.js";
import {
  useWorktreeProjectDetection,
  useWorktreeProjectStore,
} from "@/git-action-menu/worktreeProjectStore.js";
import { WorkspaceTimelineTasksSection } from "@/WorkspaceTimelineTasksSection.js";
import { WaitingApprovalsIndicator } from "@/WaitingApprovalsIndicator.js";
import { ApiToolApprovalsIndicator } from "@/api-tools/ApiToolApprovalsIndicator.js";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";
import type { CreateTaskRequest } from "@/app-shell/types.js";
import { cn } from "@/components/lib/utils.js";
import { useQuietScrollRef } from "@/components/ui/quiet-scroll-area.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import type { RemoteConnectionLogEntry } from "@/hooks/useRemoteConnectionLogs.js";
import { useWorkspaceTaskLists } from "@/hooks/useWorkspaceTaskLists.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import {
  persistGroupedTaskCollapsedGroupIds,
  readGroupedTaskCollapsedGroupIds,
} from "@/lib/groupedTaskExpansionPreference.js";
import {
  persistSidebarPurposeSectionPreferences,
  readSidebarPurposeSectionPreferences,
} from "@/lib/sidebarPurposeSectionPreferences.js";
import {
  persistSidebarTaskPreferences,
  readSidebarTaskPreferences,
  type SidebarTaskSortBy,
  type SidebarTaskView,
} from "@/lib/sidebarTaskPreferences.js";
import { buildTaskEntityKey, buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";
import { useTaskContextData } from "@/task-context/useTaskContextData.js";
import { toWorkspaceRelativePath } from "@/lib/taskChangeSummary.js";
import { partitionWorkspaceTabsByPurpose } from "@/lib/workspacePurpose.js";
import {
  resolveWorkspaceDragExpanded,
  resolveProjectReorderStep,
  resolveWorkspaceDragGlobalIndices,
  workspaceVerticalListSortingStrategy,
} from "@/lib/workspaceSidebarDrag.js";
import {
  WORKSPACE_TASK_PAGE_SIZE,
  increaseWorkspaceTaskVisibleLimit,
  resolveVisibleWorkspaceTaskKeys,
  retainWorkspaceTaskVisibleLimits,
  type WorkspaceTaskVisibleLimitByKey,
} from "@/lib/workspaceTaskPagination.js";
import { logger } from "@/logger.js";
import { useShortcutCommandLabel } from "@/shortcuts/useShortcutBindings.js";
import { useOrvletStore } from "@/store/StoreProvider.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceReadOnly, isWorkspaceTab, type WorkspaceTabState } from "@/store/tabStore.js";
import { selectWorkspaceOrvletState, useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import type { Theme } from "@/useTheme.js";
import {
  areAllGroupedTaskGroupsExpanded,
  pruneCollapsedGroupedTaskGroupIds,
} from "@/workspace-grouped-tasks/shared.js";
import { StickyGroupHeaderSlot } from "@/workspace-grouped-tasks/sticky-group-header-slot.js";
import { TaskSelectionBar } from "@/sidebar-tasks/TaskSelectionBar.js";
import {
  SIDEBAR_TRIAGE_SORT_MENU_OPTIONS,
  isSidebarTaskSortMode,
  projectIdentityOf,
  useSidebarTaskArrangementStore,
} from "@/sidebar-tasks/taskArrangement.js";
import { useAppActionUndoRedo } from "@/sidebar-tasks/useAppActionUndoRedo.js";
import { useReopenClosedTaskShortcut } from "@/sidebar-tasks/useReopenClosedTask.js";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragCancelEvent,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import type { RemoteTarget, OrvletTaskMeta } from "@orvlet/shared";
import type { WorktreeAgentOverlap } from "@/workspace-grouped-tasks/worktreeAgents.js";
import {
  TID_AUTOMATIONS_OPEN,
  TID_CONVERSATION_NEW_TASK,
  TID_CONVERSATION_SECTION,
  TID_PROJECT_ADD,
  TID_PROJECT_SECTION,
  TID_SIDEBAR,
  TID_WORKSPACE_LIST,
} from "@orvlet/shared";
import {
  Archive,
  BellDot,
  Blocks,
  Bot,
  CalendarClock,
  ChevronDown,
  Clock3,
  Cloud,
  Folder,
  FolderOpen,
  FolderSearch,
  GitFork,
  GripVertical,
  Hash,
  ListFilter,
  Maximize2,
  MessageCircleCheck,
  MessageCirclePlus,
  Minimize2,
  Plus,
  ClipboardCheck,
  FlaskConical,
  MessagesSquare,
  Package,
  Scale,
  Users,
  Search,
  SlidersHorizontal,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import {
  SortableWorkspaceSidebarItem,
  restrictVerticalDragWithinContainer,
} from "./SortableWorkspaceSidebar.js";
import { CloneRepositoryDialog } from "@/repositories/CloneRepositoryDialog.js";
import { PendingCloneSidebarRows } from "@/repositories/PendingCloneSidebarRows.js";
import { NewProjectDialog } from "@/repositories/NewProjectDialog.js";
import { FindRepositoriesDialog } from "@/repositories/FindRepositoriesDialog.js";

function WorkspaceNewTaskTooltip({
  children,
  disabledReason,
}: {
  children: ReactNode;
  disabledReason?: string;
}) {
  // In the normal state the button already has the "New Build Task" text and shortcut key, so a hover tooltip merely repeats them; only when disabled does it explain the reason.
  if (!disabledReason) return children;
  return (
    <ControlHintTooltip title={disabledReason}>
      <div>{children}</div>
    </ControlHintTooltip>
  );
}
export { WorkspaceSidebarCollapsedRail } from "@/WorkspaceSidebar/WorkspaceSidebarCollapsedRail.js";
export { applyWorkspaceTriggerSelection } from "@/WorkspaceSidebar/workspaceSidebarSelection.js";

type TaskSortBy = SidebarTaskSortBy;
type SidebarTaskViewMode = "grouped" | "workspace" | "timeline" | "archived";

interface SidebarFileTreeTarget {
  workspacePath: string;
  workspaceName: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  revealPath?: string;
  temporaryExternalDirectory?: boolean;
}

// The task events passed to the sidebar component update frequently; if tasks are missing, a new []
// will make the workspace memo wrongly judge taskItems as changed, re-rendering through TaskList/TaskListItem.
const EMPTY_WORKSPACE_TASK_ITEMS: OrvletTaskMeta[] = [];
const EMPTY_AGENT_OVERLAPS: WorktreeAgentOverlap[] = [];
// WorkspaceSidebar is a memo component; the default parameter {} creates a new reference on every call;
// When the remote re-connect log is missing, the same object must be reused to avoid a shallow comparison against new default values.
const EMPTY_RECONNECTING_REMOTE_WORKSPACE_LOGS_BY_WORKSPACE_KEY: Record<
  string,
  RemoteConnectionLogEntry[]
> = {};

const SIDEBAR_VIEW_ICONS: Record<SidebarTaskView, LucideIcon> = {
  folders: Folder,
  collections: Hash,
  timeline: Clock3,
};

function WorkspaceDragOverlay({ tab, width }: { tab: WorkspaceTabState; width: number | null }) {
  const isRemote = Boolean(tab.remoteSessionId || tab.remoteTarget || tab.workspaceIdentity);
  return (
    <div
      data-testid="workspace-drag-overlay"
      className="pointer-events-none flex cursor-grabbing items-center rounded-lg border border-border bg-background text-ui-base text-foreground shadow-lg h-8 px-2.5 gap-2 [&_svg]:pointer-events-none [&_svg]:size-3.5 [&_svg]:shrink-0"
      style={width ? { width } : undefined}
    >
      {/* The project list is inside a Button, so the button's SVG rules keep it at 14px;
          after the overlay escapes the Button it no longer inherits that rule, so the manifest uses the same size to avoid the preview icon growing larger. */}
      {isRemote ? (
        <Cloud className="size-3.5 shrink-0 text-foreground-subtle" />
      ) : (
        <Folder className="size-3.5 shrink-0 text-foreground-subtle" />
      )}
      <span className="min-w-0 flex-1 truncate px-1">{tab.label}</span>
    </div>
  );
}

export interface SidebarFileTreeOpenRequest {
  id: number;
  /** Null returns to the task list without discarding the navigator's current target. */
  target: SidebarFileTreeTarget | null;
}

function resolveSidebarTaskViewMode(params: {
  showArchivedTasks: boolean;
  taskView: SidebarTaskView;
}): SidebarTaskViewMode {
  if (params.showArchivedTasks) {
    return "archived";
  }
  if (params.taskView === "timeline") {
    return "timeline";
  }
  if (params.taskView === "collections") {
    return "grouped";
  }
  return "workspace";
}

export const WorkspaceSidebar = memo(function WorkspaceSidebarComponent({
  workspacePath,
  workspaceRemoteSessionId,
  activePreviewPath,
  onSelectTask,
  onStartDraftInWorkspace,
  onOpenCodeViewer,
  onOpenBrowserUrl,
  fileTreeOpenRequest,
  onCreateTask,
  onCreateConversationTask,
  onOpenFolderFromWorkspaceMenu,
  onOpenProjectFolderPath,
  onOpenRemoteWorkspace,
  theme,
  onConnectRemote: _onConnectRemote,
  onSelectRemoteProject: _onSelectRemoteProject,
  onCancelRemoteProject: _onCancelRemoteProject,
  onReconnectRemoteWorkspace,

  reconnectingRemoteWorkspaceKeys,
  remoteWorkspaceErrorByWorkspaceKey,
  reconnectingRemoteWorkspaceLogsByWorkspaceKey = EMPTY_RECONNECTING_REMOTE_WORKSPACE_LOGS_BY_WORKSPACE_KEY,
  isDesktop = false,
  isMacDesktop: _isMacDesktop = false,
  isSidebarVisible: _isSidebarVisible = true,
  onToggleSidebar: _onToggleSidebar,
  toggleSidebarShortcutLabel: _toggleSidebarShortcutLabel,
  canGoBack: _canGoBack = false,
  canGoForward: _canGoForward = false,
  onGoBack: _onGoBack,
  onGoForward: _onGoForward,
  goBackShortcutLabel: _goBackShortcutLabel,
  goForwardShortcutLabel: _goForwardShortcutLabel,
  onOpenCommandCenter,
  taskListActive = true,
  onOpenAutomations,
  onOpenPluginStore,
  automationsActive = false,
  pluginStoreActive = false,
  onOpenAgentManager,
  agentManagerActive = false,
  onOpenWorkChat,
  workChatActive = false,
  onOpenCouncil,
  councilActive = false,
  onOpenRooms,
  roomsActive = false,
  onOpenStudio,
  studioActive = false,
  onOpenParityLedger,
  parityLedgerActive = false,
  onOpenModels,
  onOpenModelComparisons: _onOpenModelComparisons,
  onFileTreeOpenChange,
}: {
  workspacePath: string;
  workspaceRemoteSessionId?: string;
  activePreviewPath?: string | null;
  onSelectTask: (
    targetWorkspacePath: string,
    taskId: string,
    targetWorkspaceIdentity?: string,
    targetRemoteSessionId?: string,
    expectedUnreadAt?: number,
  ) => void;
  onStartDraftInWorkspace: (targetWorkspacePath: string, targetWorkspaceIdentity?: string) => void;
  onOpenCodeViewer?: (source: CodeViewerSource, options?: { preview?: boolean }) => void;
  onOpenBrowserUrl?: (url: string) => void;
  fileTreeOpenRequest?: SidebarFileTreeOpenRequest | null;
  onCreateTask: (request?: CreateTaskRequest) => void;
  onCreateConversationTask: () => void;
  onOpenFolderFromWorkspaceMenu: () => void;
  onOpenProjectFolderPath?: (path: string) => Promise<void> | void;
  onOpenRemoteWorkspace?: () => void;
  theme: Theme;
  onConnectRemote: (options: RemoteTarget, requestId?: string) => Promise<string>;
  onSelectRemoteProject: (
    sessionId: string,
    path: string,
    localWorkspacePath?: string,
  ) => Promise<void>;
  onCancelRemoteProject: (sessionId: string) => Promise<void>;
  onReconnectRemoteWorkspace: (workspaceKey: string) => Promise<void>;
  reconnectingRemoteWorkspaceKeys: string[];
  remoteWorkspaceErrorByWorkspaceKey: Record<string, string>;
  reconnectingRemoteWorkspaceLogsByWorkspaceKey?: Record<string, RemoteConnectionLogEntry[]>;
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  isSidebarVisible?: boolean;
  onToggleSidebar?: () => void;
  toggleSidebarShortcutLabel?: string;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onGoBack?: () => void;
  onGoForward?: () => void;
  goBackShortcutLabel?: string;
  goForwardShortcutLabel?: string;
  onOpenCommandCenter: () => void;
  /** False while a Tools full-page view owns the main pane, so the base task row is not a second active item. */
  taskListActive?: boolean;
  onOpenAutomations?: () => void;
  onOpenPluginStore?: () => void;
  automationsActive?: boolean;
  pluginStoreActive?: boolean;
  /** specs/agent-manager.md */
  onOpenAgentManager?: () => void;
  agentManagerActive?: boolean;
  /** Work chat (specs/bot-rooms.md): opens the Work chat main view. */
  onOpenWorkChat?: (roomId?: string) => void;
  workChatActive?: boolean;
  onOpenCouncil?: () => void;
  councilActive?: boolean;
  /** Rooms (specs/model-rooms.md): `create` opens the setup sheet. */
  onOpenRooms?: (options?: { create?: boolean }) => void;
  roomsActive?: boolean;
  /** Studio (specs/studio.md): the surface for making models. */
  onOpenStudio?: () => void;
  studioActive?: boolean;
  /** Project Parity Ledger (specs/project-parity-ledger.md). */
  onOpenParityLedger?: () => void;
  parityLedgerActive?: boolean;
  /** Models destination: Settings → Local models (downloads, fit checks, providers). */
  onOpenModels?: () => void;
  /** Compare models (specs/model-comparisons.md): side-by-side answers and the model council. */
  onOpenModelComparisons?: () => void;
  onFileTreeOpenChange?: (open: boolean) => void;
}) {
  const { intl } = useOrvletIntl();
  // Clone repository… / Find repositories… (specs/repository-clone-and-discovery.md).
  const [repositoryDialog, setRepositoryDialog] = useState<"clone" | "find" | "new" | null>(null);
  const handleTaskRowSelect = useCallback(
    (
      targetWorkspacePath: string,
      taskId: string,
      targetWorkspaceIdentity?: string,
      expectedUnreadAt?: number,
    ) => {
      // The shell's fourth parameter is the remote session router; the task row's unreadAt cannot reuse this position.
      // The sidebar makes remoteSessionId explicit, then moves the unread version the user sees into the read transaction.
      onSelectTask(
        targetWorkspacePath,
        taskId,
        targetWorkspaceIdentity,
        undefined,
        expectedUnreadAt,
      );
    },
    [onSelectTask],
  );

  const workspaceIdentity = useTabStore((state) => {
    if (!state.activeTabId) {
      return undefined;
    }

    const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId);
    if (!activeTab || !isWorkspaceTab(activeTab) || activeTab.workspacePath !== workspacePath) {
      return undefined;
    }

    return activeTab.workspaceIdentity;
  });
  const workspaceReadOnly = useTabStore((state) =>
    isWorkspaceReadOnly(state, workspacePath, workspaceIdentity),
  );
  const workspaceReadOnlyReason = workspaceReadOnly
    ? intl.formatMessage({
        id: "workspaceSidebar.unavailableLocalDirectory",
      })
    : undefined;
  const setTheme = useOrvletStore((state) => state.setTheme);
  const commandCenterShortcutLabel = useShortcutCommandLabel("openCommandCenter");
  const agentManagerShortcutLabel = useShortcutCommandLabel("openAgentManager");
  // Task triage (specs/sidebar-organization.md): sort mode, attention filter, Reopen closed task.
  const taskSortMode = useSidebarTaskArrangementStore((state) => state.sortMode);
  const setTaskSortMode = useSidebarTaskArrangementStore((state) => state.setSortMode);
  const attentionOnly = useSidebarTaskArrangementStore((state) => state.attentionOnly);
  const workingFoldEnabled = useWorkingFoldStore((state) => state.enabled);
  const setWorkingFoldEnabled = useWorkingFoldStore((state) => state.setEnabled);
  const setAttentionOnly = useSidebarTaskArrangementStore((state) => state.setAttentionOnly);
  const projectFilter = useSidebarTaskArrangementStore((state) => state.projectFilter);
  const toggleProjectFilter = useSidebarTaskArrangementStore((state) => state.toggleProjectFilter);
  const clearProjectFilter = useSidebarTaskArrangementStore((state) => state.clearProjectFilter);
  useReopenClosedTaskShortcut();
  useAppActionUndoRedo();
  const tabs = useTabStore((state) => state.tabs);
  const activeTabId = useTabStore((state) => state.activeTabId);
  const activateTab = useTabStore((state) => state.activateTab);
  const closeTab = useTabStore((state) => state.closeTab);
  const openSettingsTab = useTabStore((state) => state.openSettingsTab);
  const expandedWorkspacePaths = useTabStore((state) => state.expandedWorkspacePaths);
  const toggleWorkspaceExpanded = useTabStore((state) => state.toggleWorkspaceExpanded);
  const reorderWorkspaceTabs = useTabStore((state) => state.reorderWorkspaceTabs);
  const expandAllWorkspaceTabs = useTabStore((state) => state.expandAllWorkspaceTabs);
  const collapseAllWorkspaceTabs = useTabStore((state) => state.collapseAllWorkspaceTabs);

  const workspaceTabs = useMemo(() => tabs.filter(isWorkspaceTab), [tabs]);
  const [activeSettingsSection, setActiveSettingsSection] = useState(() => readLastSettingsSection());
  useEffect(() => addSettingsSectionChangeListener(setActiveSettingsSection), []);
  const settingsTabOpen = useMemo(
    () => tabs.some((tab) => tab.id === activeTabId && tab.kind === "settings"),
    [tabs, activeTabId],
  );
  const modelsActive =
    settingsTabOpen && isModelSection(activeSettingsSection);
  const capabilitiesSheetActive =
    settingsTabOpen && isCapabilitySection(activeSettingsSection);
  const effectivePluginStoreActive = pluginStoreActive || capabilitiesSheetActive;
  const settingsActive =
    settingsTabOpen && !modelsActive && !capabilitiesSheetActive;
  const handleSettingsFooterClick = useCallback(() => {
    if (isModelSection(activeSettingsSection) || isCapabilitySection(activeSettingsSection)) {
      setPendingSettingsSection("general");
    }
    openSettingsTab();
  }, [activeSettingsSection, openSettingsTab]);
  useTaskCollectionsSync({ workspaceTabs });
  const collectionWorkspaceScopes = useMemo(
    () =>
      workspaceTabs.map((tab) => ({
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      })),
    [workspaceTabs],
  );
  const { conversationWorkspaceTabs, projectWorkspaceTabs: allProjectWorkspaceTabs } = useMemo(
    () => partitionWorkspaceTabsByPurpose(workspaceTabs),
    [workspaceTabs],
  );
  // Spaces (specs/sidebar-organization.md): the active Space shows only its own projects, in its own order.
  const sidebarSpaces = useSidebarSpacesStore((state) => state.spaces);
  const activeSpaceId = useSidebarSpacesStore((state) => state.activeSpaceId);
  const activeSpace = useMemo(
    () => findActiveSpace({ spaces: sidebarSpaces, activeSpaceId }),
    [sidebarSpaces, activeSpaceId],
  );
  const projectWorkspaceTabs = useMemo(
    () => filterProjectTabsBySpace(allProjectWorkspaceTabs, activeSpace),
    [activeSpace, allProjectWorkspaceTabs],
  );
  const spaceScopedWorkspaceTabs = useMemo(
    () =>
      activeSpace
        ? workspaceTabs.filter(
            (tab) =>
              tab.workspacePurpose === "conversation" ||
              projectWorkspaceTabs.some((project) => project.id === tab.id),
          )
        : workspaceTabs,
    [activeSpace, projectWorkspaceTabs, workspaceTabs],
  );
  // Worktree projects are named by branch and listed under their parent (specs/worktrees.md).
  const { gitService: localGitService, environmentService: localEnvironmentService } = useBaseWorkspaceServices();
  useWorktreeProjectDetection(projectWorkspaceTabs, localGitService);
  const worktreeInfoByPath = useWorktreeProjectStore((state) => state.infoByPath);
  const arrangedAllProjectTabs = useMemo(
    () => arrangeProjectTabsWithWorktrees(projectWorkspaceTabs, worktreeInfoByPath),
    [projectWorkspaceTabs, worktreeInfoByPath],
  );
  // Project pin and archive (row 3039): pinned projects lead, archived projects leave the list
  // (they stay open and keep every task) and wait under "Archived projects" to be restored.
  const projectPrefsApi = useProjectPrefs();
  const { visible: arrangedProjectTabs, archived: archivedProjectEntries } = useMemo(
    () => applyProjectPrefsToLayout(arrangedAllProjectTabs, projectPrefsApi.prefs),
    [arrangedAllProjectTabs, projectPrefsApi.prefs],
  );
  // Settled shelf (specs/worktrees.md, "Settled shelf"): worktree projects whose pull request ended, that were
  // settled by hand or that have been idle for the chosen days sit on their project's shelf. Nothing is deleted.
  const { settings: sidebarSettings } = useSettings();
  const settleIdleDays = resolveWorktreePreferences(sidebarSettings?.gitWorkflow).settleIdleDays ?? null;
  const settleLabel = useCallback((entry: { worktree: { label: string } | null; tab: { label: string } }) => entry.worktree?.label ?? entry.tab.label, []);
  const settleView = useWorkspaceSettle({ entries: arrangedProjectTabs, idleDays: settleIdleDays, gitService: localGitService, label: settleLabel });
  useRunOnSettle({ entries: arrangedProjectTabs, decisions: settleView.decisions, environmentService: localEnvironmentService });
  const [expandedShelves, setExpandedShelves] = useState<ReadonlySet<string>>(() => new Set());
  const shelfLayout = useMemo(
    () => buildSettledShelfLayout(arrangedProjectTabs, settleView.decisions, expandedShelves),
    [arrangedProjectTabs, expandedShelves, settleView.decisions],
  );
  const toggleShelf = useCallback((parentTabId: string) => {
    setExpandedShelves((current) => {
      const next = new Set(current);
      if (!next.delete(parentTabId)) next.add(parentTabId);
      return next;
    });
  }, []);
  const workspacePaths = useMemo(
    () => projectWorkspaceTabs.map((tab) => tab.workspacePath),
    [projectWorkspaceTabs],
  );
  const areAllWorkspaceGroupsExpanded = useMemo(
    () =>
      workspacePaths.length > 0 && workspacePaths.every((path) => expandedWorkspacePaths.has(path)),
    [expandedWorkspacePaths, workspacePaths],
  );
  const [showArchivedTasks, setShowArchivedTasks] = useState(false);
  const [archivedActionsContainer, setArchivedActionsContainer] = useState<HTMLDivElement | null>(
    null,
  );
  const [isFileTreeOpen, setIsFileTreeOpen] = useState(false);
  const [fileTreeTarget, setFileTreeTarget] = useState<SidebarFileTreeTarget | null>(null);
  const [groupedStickyHeader, setGroupedStickyHeader] = useState<ReactNode | null>(null);
  const [taskView, setTaskView] = useState<SidebarTaskView>(
    () => readSidebarTaskPreferences().view,
  );
  const [taskSortBy, setTaskSortBy] = useState<TaskSortBy>(
    () => readSidebarTaskPreferences().sortBy,
  );
  const [purposeSectionPreferences, setPurposeSectionPreferences] = useState(
    readSidebarPurposeSectionPreferences,
  );
  // specs/sidebar-organization.md, "Customize sidebar": section order and visibility and the pinned
  // shortcut buttons, owned by the profile-wide customization store.
  const { customization: sidebarCustomization, update: updateSidebarCustomization } =
    useSidebarCustomization();
  // The destination rows below are the labeled entries; the pinned icon strip duplicates them.
  const showDestinations = Boolean(onOpenStudio || onOpenParityLedger || onOpenModels || onOpenCouncil || onOpenRooms || onOpenWorkChat);
  const [isCustomizeSidebarOpen, setIsCustomizeSidebarOpen] = useState(false);
  const hiddenSidebarSections = sidebarCustomization.hiddenSections;
  const folderSectionOrder = useMemo(
    () =>
      sidebarCustomization.sectionOrder.filter(
        (sectionId) => !sidebarCustomization.hiddenSections.includes(sectionId),
      ),
    [sidebarCustomization],
  );
  const folderPurposeSectionOrder = useMemo(
    () =>
      folderSectionOrder.filter(
        (sectionId): sectionId is "projects" | "conversations" =>
          sectionId === "projects" || sectionId === "conversations",
      ),
    [folderSectionOrder],
  );
  const [workspaceTaskVisibleLimitByKey, setWorkspaceTaskVisibleLimitByKey] =
    useState<WorkspaceTaskVisibleLimitByKey>({});
  const [activeWorkspaceDragId, setActiveWorkspaceDragId] = useState<string | null>(null);
  const [activeWorkspaceDragWidth, setActiveWorkspaceDragWidth] = useState<number | null>(null);
  const [groupedTaskGroupIds, setGroupedTaskGroupIds] = useState<string[]>([]);
  const [groupedTaskGroupIdsHydrated, setGroupedTaskGroupIdsHydrated] = useState(false);
  const [lastNonEmptyGroupedTaskGroupIds, setLastNonEmptyGroupedTaskGroupIds] = useState<string[]>(
    [],
  );
  const [groupedTaskGroupSnapshotHasGroups, setGroupedTaskGroupSnapshotHasGroups] = useState<
    boolean | null
  >(null);
  const [collapsedGroupedTaskGroupIds, setCollapsedGroupedTaskGroupIds] = useState<Set<string>>(
    () => readGroupedTaskCollapsedGroupIds(),
  );
  const handleProjectSectionOpenChange = useCallback((projectsExpanded: boolean) => {
    setPurposeSectionPreferences((current) => {
      if (current.projectsExpanded === projectsExpanded) {
        return current;
      }
      const next = { ...current, projectsExpanded };
      persistSidebarPurposeSectionPreferences(next);
      return next;
    });
  }, []);
  const handleCollectionsSectionOpenChange = useCallback((collectionsExpanded: boolean) => {
    setPurposeSectionPreferences((current) => {
      if (current.collectionsExpanded === collectionsExpanded) {
        return current;
      }
      const next = { ...current, collectionsExpanded };
      persistSidebarPurposeSectionPreferences(next);
      return next;
    });
  }, []);
  const handleConversationSectionOpenChange = useCallback((conversationsExpanded: boolean) => {
    setPurposeSectionPreferences((current) => {
      if (current.conversationsExpanded === conversationsExpanded) {
        return current;
      }
      const next = { ...current, conversationsExpanded };
      persistSidebarPurposeSectionPreferences(next);
      return next;
    });
  }, []);
  const handlePurposeSectionDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (!event.over) {
        return;
      }
      const activeId = String(event.active.id);
      const overId = String(event.over.id);
      updateSidebarCustomization((current) => reorderSidebarSection(current, activeId, overId));
    },
    [updateSidebarCustomization],
  );
  const lastStableTaskGroupTogglePresentationRef =
    useRef<SidebarTaskGroupTogglePresentation | null>(null);
  const handleCollapsedGroupedTaskGroupIdsChange = useCallback(
    (updater: SetStateAction<Set<string>>) => {
      setCollapsedGroupedTaskGroupIds((currentGroupIds) => {
        const nextGroupIds = typeof updater === "function" ? updater(currentGroupIds) : updater;
        if (nextGroupIds === currentGroupIds) {
          return currentGroupIds;
        }
        // grouped is a user preference, so it must not be kept only in React memory.
        // Single-group clicks, bulk buttons, collapse, and restore after a temporary collapse must all be synced to localStorage.
        persistGroupedTaskCollapsedGroupIds(nextGroupIds);
        return nextGroupIds;
      });
    },
    [],
  );
  const handleGroupedTaskGroupIdsChange = useCallback(
    (nextGroupIds: string[]) => {
      if (
        nextGroupIds.length === 0 &&
        !groupedTaskGroupIdsHydrated &&
        groupedTaskGroupSnapshotHasGroups !== false &&
        (lastNonEmptyGroupedTaskGroupIds.length > 0 || collapsedGroupedTaskGroupIds.size > 0)
      ) {
        // When switching back from a project to a group or re-initializing the first group,
        // When the first sublist has not yet loaded its sqlite view, it first falls back to groupIds.
        // This momentary empty list cannot be treated as "all groups deleted", otherwise the user's preference would be
        // prune writes and writes back to localStorage.
        return;
      }

      setGroupedTaskGroupIdsHydrated(true);
      setGroupedTaskGroupSnapshotHasGroups(nextGroupIds.length > 0);
      if (nextGroupIds.length > 0) {
        setLastNonEmptyGroupedTaskGroupIds(nextGroupIds);
      }
      setGroupedTaskGroupIds((currentGroupIds) =>
        currentGroupIds.length === nextGroupIds.length &&
        currentGroupIds.every((groupId, index) => groupId === nextGroupIds[index])
          ? currentGroupIds
          : nextGroupIds,
      );
      setCollapsedGroupedTaskGroupIds((currentGroupIds) => {
        const nextCollapsedGroupIds = pruneCollapsedGroupedTaskGroupIds(
          currentGroupIds,
          nextGroupIds,
        );
        if (
          nextCollapsedGroupIds.size === currentGroupIds.size &&
          [...nextCollapsedGroupIds].every((groupId) => currentGroupIds.has(groupId))
        ) {
          return currentGroupIds;
        }
        // On upgrade or reboot, restore grouped-to-open from localStorage;
        // view Updates must be deleted group Old recording, avoiding new recording group in the old state of error.
        persistGroupedTaskCollapsedGroupIds(nextCollapsedGroupIds);
        return nextCollapsedGroupIds;
      });
    },
    [
      groupedTaskGroupIdsHydrated,
      groupedTaskGroupSnapshotHasGroups,
      collapsedGroupedTaskGroupIds.size,
      lastNonEmptyGroupedTaskGroupIds.length,
    ],
  );

  useEffect(() => {
    if (!fileTreeOpenRequest) {
      return;
    }
    if (!fileTreeOpenRequest.target) {
      setIsFileTreeOpen(false);
      return;
    }
    setFileTreeTarget(fileTreeOpenRequest.target);
    setIsFileTreeOpen(true);
  }, [fileTreeOpenRequest]);
  useEffect(() => {
    onFileTreeOpenChange?.(isFileTreeOpen);
  }, [isFileTreeOpen, onFileTreeOpenChange]);
  useEffect(() => {
    return () => onFileTreeOpenChange?.(false);
  }, [onFileTreeOpenChange]);
  useEffect(() => {
    persistSidebarTaskPreferences({
      view: taskView,
      sortBy: taskSortBy,
    });
  }, [taskView, taskSortBy]);
  const taskViewMode = resolveSidebarTaskViewMode({
    showArchivedTasks,
    taskView,
  });
  const effectiveTaskViewMode = taskViewMode;
  const visibleWorkspaceTaskKeys = useMemo(
    () =>
      resolveVisibleWorkspaceTaskKeys({
        enabled:
          effectiveTaskViewMode === "workspace" && purposeSectionPreferences.projectsExpanded,
        expandedWorkspacePaths,
        workspaces: projectWorkspaceTabs,
      }),
    [
      effectiveTaskViewMode,
      expandedWorkspacePaths,
      projectWorkspaceTabs,
      purposeSectionPreferences.projectsExpanded,
    ],
  );
  useEffect(() => {
    // Interaction Rule: The progress of the part page is only visible and already opened workspace.
    // The Single Group/Project area/All collect, change the view or remove workspace All of them are cleared through the same visible collection
    // Avoid different collection entries from the logic of their own maintenance restructuring.
    setWorkspaceTaskVisibleLimitByKey((current) =>
      retainWorkspaceTaskVisibleLimits(current, visibleWorkspaceTaskKeys),
    );
  }, [visibleWorkspaceTaskKeys]);
  useEffect(() => {
    if (taskViewMode !== "grouped") {
      setGroupedStickyHeader(null);
    }
  }, [taskViewMode]);
  const [createGroupedTaskGroupAction, setCreateGroupedTaskGroupAction] = useState<
    (() => void) | null
  >(null);
  const [createGroupedTaskDraftAction, setCreateGroupedTaskDraftAction] = useState<
    (() => void) | null
  >(null);
  const handleCreateGroupActionChange = useCallback((action: (() => void) | null) => {
    setCreateGroupedTaskGroupAction(() => action);
  }, []);
  const handleCreateDraftTaskActionChange = useCallback((action: (() => void) | null) => {
    setCreateGroupedTaskDraftAction(() => action);
  }, []);
  const shouldShowPinnedTasks =
    // grouped The subject will filter pinned task; If the page does not render the overall top area,
    // from Header The full post of the current task row It will not be shown anywhere, it looks like session was removed.
    taskViewMode === "workspace" ||
    taskViewMode === "timeline" ||
    taskViewMode === "archived" ||
    taskViewMode === "grouped";
  const workspaceScrollRef = useRef<HTMLDivElement | null>(null);
  useQuietScrollRef(workspaceScrollRef);
  const [showWorkspaceTopMask, setShowWorkspaceTopMask] = useState(false);
  const [showWorkspaceBottomMask, setShowWorkspaceBottomMask] = useState(false);
  const workspaceSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
  );
  const purposeSectionSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );
  const workspaceTaskLists = useWorkspaceTaskLists({
    workspaceTabs: projectWorkspaceTabs,
    activeWorkspacePath: workspacePath,
    activeWorkspaceIdentity: workspaceIdentity,
    sortBy: taskSortBy,
    visibleLimitByWorkspaceKey: workspaceTaskVisibleLimitByKey,
    defaultVisibleLimit: WORKSPACE_TASK_PAGE_SIZE,
  });
  const workspaceTaskGroupByKey = useMemo(
    () =>
      new Map(
        workspaceTaskLists.groups.map((group) => [
          buildTaskWorkspaceKey(group.workspacePath, group.workspaceIdentity),
          group,
        ]),
      ),
    [workspaceTaskLists.groups],
  );
  const handleShowMoreWorkspaceTasks = useCallback((workspaceKey: string) => {
    setWorkspaceTaskVisibleLimitByKey((current) =>
      increaseWorkspaceTaskVisibleLimit(current, workspaceKey),
    );
  }, []);
  const handleOpenWorkspaceFileTree = useCallback((target: SidebarFileTreeTarget) => {
    setFileTreeTarget(target);
    setIsFileTreeOpen(true);
  }, []);
  // Left edge rail (specs/side-pane-layout.md, "Edge rail"): one pane whose tools are the task list and
  // the file tree; the pressed icon is the view shown, and pressing it again folds the sidebar.
  const edgeRailEnabled = useEdgeRailStore((state) => state.enabled);
  const sidebarRailClusters = useMemo(
    () =>
      edgeRailEnabled
        ? buildRailClusters([
            {
              region: "sidebar",
              activeTabId: isFileTreeOpen ? "files" : "tasks",
              tabs: [
                { id: "tasks", title: "Tasks" },
                { id: "files", title: "Files" },
              ],
            },
          ])
        : [],
    [edgeRailEnabled, isFileTreeOpen],
  );
  const handleSidebarRailActivate = useCallback(
    (tabId: string) => {
      if (tabId === "tasks") {
        setIsFileTreeOpen(false);
        return;
      }
      setFileTreeTarget(
        (current) =>
          current ?? {
            workspacePath,
            workspaceName: getPathLeaf(workspacePath),
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            ...(workspaceRemoteSessionId ? { workspaceRemoteSessionId } : {}),
          },
      );
      setIsFileTreeOpen(true);
    },
    [workspaceIdentity, workspacePath, workspaceRemoteSessionId],
  );
  const workspaceScrollMaskStyle = useMemo<CSSProperties>(() => {
    const baseStyle: CSSProperties = { overflowAnchor: "none" };
    if (!showWorkspaceTopMask && !showWorkspaceBottomMask) {
      return baseStyle;
    }
    const topStop = showWorkspaceTopMask ? "transparent 0px, black 32px" : "black 0px, black 32px";
    const bottomStop = showWorkspaceBottomMask
      ? "black calc(100% - 32px), transparent 100%"
      : "black calc(100% - 32px), black 100%";

    return {
      ...baseStyle,
      // Apply directly to the rolling container CSS mask, Not to build a layer overlay.
      // Thus, the upper and bottom scarcity will act on the real content, and it can immediately disappear when it rolls to the boundaries.
      WebkitMaskImage: `linear-gradient(to bottom, ${topStop}, ${bottomStop})`,
      maskImage: `linear-gradient(to bottom, ${topStop}, ${bottomStop})`,
      WebkitMaskRepeat: "no-repeat",
      maskRepeat: "no-repeat",
      WebkitMaskSize: "100% 100%",
      maskSize: "100% 100%",
    };
  }, [showWorkspaceBottomMask, showWorkspaceTopMask]);

  const resetWorkspaceDrag = useCallback(() => {
    setActiveWorkspaceDragId(null);
    setActiveWorkspaceDragWidth(null);
  }, []);
  const handleWorkspaceDragStart = useCallback((event: DragStartEvent) => {
    setActiveWorkspaceDragId(String(event.active.id));
    setActiveWorkspaceDragWidth(event.active.rect.current.initial?.width ?? null);
  }, []);
  const handleWorkspaceDragCancel = useCallback(
    (_event: DragCancelEvent) => {
      resetWorkspaceDrag();
    },
    [resetWorkspaceDrag],
  );
  const handleWorkspaceDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      resetWorkspaceDrag();
      if (!over || active.id === over.id) {
        return;
      }

      // The project tracks only show project A series, but tabStore The total amount is preserved workspace in order.
      // Mixing two indices directly conversation workspace When there is, put the project in the wrong place.
      const indices = resolveWorkspaceDragGlobalIndices({
        activeId: String(active.id),
        overId: String(over.id),
        projectTabs: projectWorkspaceTabs,
        workspaceTabs,
      });
      if (indices) {
        reorderWorkspaceTabs(indices.fromIndex, indices.toIndex);
      }
    },
    [projectWorkspaceTabs, reorderWorkspaceTabs, resetWorkspaceDrag, workspaceTabs],
  );
  const activeWorkspaceDragTab = useMemo(
    () =>
      activeWorkspaceDragId
        ? (projectWorkspaceTabs.find((tab) => tab.id === activeWorkspaceDragId) ?? null)
        : null,
    [activeWorkspaceDragId, projectWorkspaceTabs],
  );

  const handleThemeChange = useCallback(
    (value: string) => {
      if (
        value === "light" ||
        value === "dim" ||
        value === "dark" ||
        value === "orvlet-light" ||
        value === "orvlet-dim" ||
        value === "orvlet-dark" ||
        value === "system"
      ) {
        setTheme(value);
      }
    },
    [setTheme],
  );

  const handleOpenPluginStoreMain = useCallback(() => {
    onOpenPluginStore?.();
  }, [onOpenPluginStore]);
  const handleOpenAutomationsMain = useCallback(() => {
    onOpenAutomations?.();
  }, [onOpenAutomations]);

  const activeTaskId = useOrvletSessionStore(
    (state) =>
      // Web Remote control from the whole task The entrance to the remote workspace Then we will first press
      // workspaceIdentity Writing activeTaskId; If the sidebar is still read-only path-only The bar,
      // Current task highlight will be lost, and the follow-up choice will be mistaken to be unactivated.
      selectWorkspaceOrvletState(state, workspacePath, workspaceIdentity).activeTaskId,
  );

  // Cmd+Shift+U / Ctrl+Shift+U: jump straight to the next unread, pinned, or needs-attention task.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const jumpNextAttention = () => {
      const state = useTaskQueryCacheStore.getState();
      const pinnedKeys = new Set<string>();
      for (const result of Object.values(state.resultsByQueryKey)) {
        if (result.descriptor.kind === "pinned") {
          for (const key of result.taskKeys) pinnedKeys.add(key);
        }
      }
      const candidates = Object.entries(state.taskMetaByEntityKey).map(([entityKey, task]) => {
        const overlay = state.taskUnreadOverlayByEntityKey[entityKey];
        const unread = overlay !== undefined ? overlay !== null : Boolean(task.unreadAt);
        return {
          workspacePath: task.workspacePath,
          ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
          taskId: task.taskId,
          unread,
          pinned: pinnedKeys.has(entityKey),
          needsAttention: unread,
        };
      });
      const target = findNextAttentionTask({ candidates, currentTaskId: activeTaskId });
      if (target) {
        onSelectTask(target.workspacePath, target.taskId, target.workspaceIdentity);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "u") {
        event.preventDefault();
        jumpNextAttention();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("orvlet:jump-next-attention-task", jumpNextAttention);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("orvlet:jump-next-attention-task", jumpNextAttention);
    };
  }, [activeTaskId, onSelectTask]);
  const anyDestinationActive =
    settingsTabOpen ||
    Boolean(studioActive) ||
    Boolean(parityLedgerActive) ||
    Boolean(roomsActive) ||
    Boolean(councilActive) ||
    Boolean(workChatActive) ||
    Boolean(automationsActive) ||
    Boolean(agentManagerActive) ||
    Boolean(effectivePluginStoreActive);
  useEffect(() => {
    if (!taskListActive || anyDestinationActive) {
      setIsFileTreeOpen(false);
    }
  }, [anyDestinationActive, taskListActive]);
  const highlightedTaskId = taskListActive && !anyDestinationActive ? activeTaskId : null;
  const activeTaskChangeSummary = useTaskQueryCacheStore((state) => {
    if (!activeTaskId) return null;
    return (
      state.taskMetaByEntityKey[
        buildTaskEntityKey({ taskId: activeTaskId, workspacePath, workspaceIdentity })
      ]?.changeSummary ?? null
    );
  });
  // The task index does not reliably carry a change summary, so the Files panel reads the active
  // task's recorded changes from its conversation projection while the panel is open (the same
  // fileChanges query as the turn's Changes card). The summary is a fallback when it exists.
  const fileTreeTargetKey = fileTreeTarget
    ? buildTaskWorkspaceKey(fileTreeTarget.workspacePath, fileTreeTarget.workspaceIdentity)
    : null;
  const fileTreeShowsActiveTask =
    isFileTreeOpen &&
    Boolean(activeTaskId) &&
    fileTreeTargetKey !== null &&
    fileTreeTargetKey === buildTaskWorkspaceKey(workspacePath, workspaceIdentity);
  const activeTaskChanges = useTaskContextData(
    {
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
      sessionId: activeTaskId ?? null,
    },
    fileTreeShowsActiveTask,
  ).changes;
  const fileTreeSessionChangedPaths = useMemo(() => {
    if (!fileTreeTarget || !fileTreeShowsActiveTask) return [];
    const fromProjection =
      activeTaskChanges.status === "ready" ? activeTaskChanges.value.files.map((file) => file.path) : [];
    const files = fromProjection.length > 0 ? fromProjection : (activeTaskChangeSummary?.files.map((file) => file.path) ?? []);
    return files.map((path) => toWorkspaceRelativePath(fileTreeTarget.workspacePath, path));
  }, [activeTaskChangeSummary, activeTaskChanges, fileTreeShowsActiveTask, fileTreeTarget]);

  useEffect(() => {
    const scrollNode = workspaceScrollRef.current;
    if (!scrollNode) {
      return;
    }

    const contentNode = scrollNode.firstElementChild;

    const updateWorkspaceScrollMask = () => {
      const hasOverflow = scrollNode.scrollHeight > scrollNode.clientHeight + 1;
      const isAtTop = scrollNode.scrollTop <= 1;
      const isAtBottom =
        scrollNode.scrollTop + scrollNode.clientHeight >= scrollNode.scrollHeight - 1;

      setShowWorkspaceTopMask(hasOverflow && !isAtTop);
      setShowWorkspaceBottomMask(hasOverflow && !isAtBottom);
    };

    // RAF-based debounce to coalesce resize events
    let rafId: number | null = null;
    let latestCallback = updateWorkspaceScrollMask;
    const debouncedUpdate = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        latestCallback();
      });
    };

    // workspace The rolling bars in the list only appear after the content is flowing.
    // If you only listen scroll, as"opened workspace After the first round"This scene will not appear at the top immediately/The bottom is hidden;
    // At the same time, the container and the content size change mask You can follow the content increase and rolling position updating together.
    updateWorkspaceScrollMask();

    const resizeObserver = new ResizeObserver(() => {
      latestCallback = updateWorkspaceScrollMask;
      debouncedUpdate();
    });
    resizeObserver.observe(scrollNode);
    if (contentNode instanceof HTMLElement) {
      resizeObserver.observe(contentNode);
    }

    scrollNode.addEventListener("scroll", updateWorkspaceScrollMask, {
      passive: true,
    });
    window.addEventListener("resize", debouncedUpdate);

    return () => {
      resizeObserver.disconnect();
      scrollNode.removeEventListener("scroll", updateWorkspaceScrollMask);
      window.removeEventListener("resize", debouncedUpdate);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [expandedWorkspacePaths, workspaceTabs.length]);

  const isGroupedTaskGroupView = !showArchivedTasks && taskView === "collections";
  const toggleableGroupedTaskGroupIds =
    groupedTaskGroupIds.length > 0
      ? groupedTaskGroupIds
      : groupedTaskGroupSnapshotHasGroups === false
        ? []
        : lastNonEmptyGroupedTaskGroupIds;
  const showOptimisticGroupedTaskGroupToggle =
    isGroupedTaskGroupView &&
    !groupedTaskGroupIdsHydrated &&
    groupedTaskGroupSnapshotHasGroups !== false;
  const showToggleAllGroupedTaskGroups =
    isGroupedTaskGroupView &&
    (groupedTaskGroupIds.length > 0 || showOptimisticGroupedTaskGroupToggle);
  const canToggleAllGroupedTaskGroups =
    isGroupedTaskGroupView && toggleableGroupedTaskGroupIds.length > 0;
  const areAllToggleableGroupedTaskGroupsOpen = areAllGroupedTaskGroupsExpanded(
    toggleableGroupedTaskGroupIds,
    collapsedGroupedTaskGroupIds,
  );
  const canToggleAllProjectTaskGroups =
    !showArchivedTasks && taskView === "folders" && projectWorkspaceTabs.length > 0;
  const showToggleAllTaskGroups = canToggleAllProjectTaskGroups || showToggleAllGroupedTaskGroups;
  const canToggleAllTaskGroups = canToggleAllProjectTaskGroups || canToggleAllGroupedTaskGroups;
  const areAllTaskGroupsExpanded =
    taskView === "collections"
      ? areAllToggleableGroupedTaskGroupsOpen
      : purposeSectionPreferences.projectsExpanded && areAllWorkspaceGroupsExpanded;
  const toggleAllTaskGroupsTransitionPending = showOptimisticGroupedTaskGroupToggle;
  const toggleAllTaskGroupsPresentation = resolveSidebarTaskGroupTogglePresentation({
    current: {
      visible: showToggleAllTaskGroups,
      canToggle: canToggleAllTaskGroups,
      areAllExpanded: areAllTaskGroupsExpanded,
      transitionPending: toggleAllTaskGroupsTransitionPending,
    },
    previous: lastStableTaskGroupTogglePresentationRef.current,
  });
  const viewMenuPresentation = resolveSidebarViewMenuPresentation({ archived: showArchivedTasks });
  const handleTaskViewChange = useCallback(
    (value: string) => {
      if (!isSidebarTaskViewValue(value)) {
        return;
      }
      logger.debug("[WorkspaceSidebar] Change the sidebar view", {
        from: taskView,
        to: value,
        groupedHydrated: groupedTaskGroupIdsHydrated,
        groupedCount: groupedTaskGroupIds.length,
        lastGroupedCount: lastNonEmptyGroupedTaskGroupIds.length,
      });
      if (value === "collections" && taskView !== "collections") {
        setGroupedTaskGroupIdsHydrated(false);
      }
      setTaskView(value);
    },
    [
      groupedTaskGroupIds.length,
      groupedTaskGroupIdsHydrated,
      lastNonEmptyGroupedTaskGroupIds.length,
      taskView,
    ],
  );
  // App control (specs/app-control-tools.md): the agent's sidebar view, through the View menu path.
  useEffect(
    () =>
      addAppControlSurfaceListener("sidebar-view", (request) => {
        handleTaskViewChange(request.view);
        return true;
      }),
    [handleTaskViewChange],
  );
  const handleToggleAllTaskGroups = useCallback(() => {
    if (!canToggleAllTaskGroups) {
      return;
    }
    if (taskView === "collections") {
      if (toggleableGroupedTaskGroupIds.length === 0) {
        return;
      }
      handleCollapsedGroupedTaskGroupIdsChange(
        areAllToggleableGroupedTaskGroupsOpen ? new Set(toggleableGroupedTaskGroupIds) : new Set(),
      );
      return;
    }
    if (purposeSectionPreferences.projectsExpanded && areAllWorkspaceGroupsExpanded) {
      handleProjectSectionOpenChange(false);
      collapseAllWorkspaceTabs(workspacePaths);
      return;
    }

    handleProjectSectionOpenChange(true);
    expandAllWorkspaceTabs(workspacePaths);
  }, [
    areAllWorkspaceGroupsExpanded,
    areAllToggleableGroupedTaskGroupsOpen,
    canToggleAllTaskGroups,
    collapseAllWorkspaceTabs,
    expandAllWorkspaceTabs,
    handleCollapsedGroupedTaskGroupIdsChange,
    handleProjectSectionOpenChange,
    purposeSectionPreferences.projectsExpanded,
    taskView,
    toggleableGroupedTaskGroupIds,
    workspacePaths,
  ]);
  useEffect(() => {
    // Group The view will return to the next wheel component rendering after switching group ids.
    // If the switch is used directly hydrate The button will turn shortly disabled/expand Symbols, causing flashing.
    // So we are waiting hydrate During the period re-use the previous one show model; the real click ability remains handleToggleAllTaskGroups The current state guard.
    if (!toggleAllTaskGroupsTransitionPending) {
      lastStableTaskGroupTogglePresentationRef.current = toggleAllTaskGroupsPresentation;
    }
  }, [toggleAllTaskGroupsPresentation, toggleAllTaskGroupsTransitionPending]);

  const archivedTasksActionLabel = intl.formatMessage({
    // After opening the archive view the button icon will be switched to X, beforehand tooltip It is still fixed to display “Archives”,
    // Symbols are not consistent with the text. open mode unified change to Close, Simultaneously synchronized aria-label.
    id: showArchivedTasks ? "common.close" : "workspaceSidebar.toggleArchivedTasks",
  });
  const currentViewOption =
    SIDEBAR_VIEW_MENU_OPTIONS.find((option) => option.value === taskView) ??
    SIDEBAR_VIEW_MENU_OPTIONS[0];
  const CurrentViewIcon = SIDEBAR_VIEW_ICONS[taskView];
  // The performance repair: workspaceTaskToolbar will follow chat streaming Repeated created and transferred to remote control tasks index.
  // here to take render prop Stable in the state that really affects the toolbar display, avoiding the news stream updating the pollution side bar task zone.
  const pinnedTasksSection = (
    <>
    <NestInFolderDialog folders={allProjectWorkspaceTabs.map((tab) => ({ workspacePath: tab.workspacePath, workspaceIdentity: tab.workspaceIdentity, label: tab.label ?? tab.workspacePath }))} />
    <WorkspacePinnedTasksSection
      workspaceTabs={spaceScopedWorkspaceTabs}
      activeWorkspacePath={workspacePath}
      activeWorkspaceIdentity={workspaceIdentity}
      activeTaskId={highlightedTaskId}
      taskSortBy={taskSortBy}
      spaceId={activeSpace?.id ?? null}
      pinnedOrder={activeSpace?.pinnedTasks ?? null}
      onSelectTask={handleTaskRowSelect}
      onOpenFileTree={(target) => {
        setFileTreeTarget(target);
        setIsFileTreeOpen(true);
      }}
    />
    </>
  );
  const workspaceTaskToolbar = useCallback(
    () => (
      <div className="pl-2.5 pr-3">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1">
            <SidebarSpacesMenu projectTabs={allProjectWorkspaceTabs} />
            <DropdownMenu>
              <ControlHintTooltip
                title={intl.formatMessage({ id: viewMenuPresentation.triggerLabelId })}
              >
                <DropdownMenuTrigger asChild>
                  {viewMenuPresentation.showViewOptions ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid="sidebar-view-menu"
                      className="min-w-0 gap-1 text-ui-sm font-medium text-foreground-subtle hover:text-foreground data-[state=open]:text-foreground"
                      aria-label={intl.formatMessage(
                        { id: "workspaceSidebar.currentView" },
                        { view: intl.formatMessage({ id: currentViewOption?.labelId ?? "" }) },
                      )}
                    >
                      <CurrentViewIcon aria-hidden="true" className="size-3.5" />
                      <span className="truncate">
                        {intl.formatMessage({ id: currentViewOption?.labelId ?? "" })}
                      </span>
                      <ChevronDown aria-hidden="true" className="size-3" />
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      data-testid="sidebar-sort-menu"
                      className="shrink-0 text-foreground-subtle hover:text-foreground"
                      aria-label={intl.formatMessage({ id: viewMenuPresentation.triggerLabelId })}
                    >
                      <ListFilter className="size-3.5" />
                    </Button>
                  )}
                </DropdownMenuTrigger>
              </ControlHintTooltip>
              <DropdownMenuContent align="start" sideOffset={6} className="w-64 p-2">
                {viewMenuPresentation.showViewOptions ? (
                  <>
                    <div className="space-y-1.5 px-1 pt-0.5 pb-1">
                      <div className="text-ui-xs font-medium text-foreground-subtlest">
                        {intl.formatMessage({ id: "workspaceSidebar.organize" })}
                      </div>
                      <div
                        role="radiogroup"
                        aria-label={intl.formatMessage({ id: "workspaceSidebar.organize" })}
                        className="grid grid-cols-3 gap-0.5 rounded-lg bg-surface p-0.5"
                      >
                        {SIDEBAR_VIEW_MENU_OPTIONS.map((option) => {
                          const OptionIcon = SIDEBAR_VIEW_ICONS[option.value];
                          const active = taskView === option.value;
                          return (
                            <button
                              key={option.value}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              data-testid={`sidebar-view-${option.value}`}
                              onClick={() => handleTaskViewChange(option.value)}
                              className={cn(
                                "flex flex-col items-center justify-center gap-1 rounded-md px-1 py-1.5 text-ui-sm font-medium transition-colors",
                                active
                                  ? "bg-background text-foreground shadow-xs"
                                  : "text-foreground-subtle hover:text-foreground",
                              )}
                            >
                              <OptionIcon className="size-3.5 shrink-0" aria-hidden="true" />
                              <span className="truncate">{intl.formatMessage({ id: option.labelId })}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <DropdownMenuSeparator />
                  </>
                ) : null}
                <DropdownMenuLabel>
                  {intl.formatMessage({ id: "workspaceSidebar.sortBy" })}
                </DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={showArchivedTasks ? taskSortBy : taskSortMode}
                  onValueChange={(value) => {
                    if (value === "created" || value === "updated") {
                      setTaskSortBy(value);
                    }
                    if (isSidebarTaskSortMode(value)) {
                      setTaskSortMode(value);
                    }
                  }}
                >
                  {SIDEBAR_SORT_MENU_OPTIONS.map((option) => {
                    const SortIcon = option.value === "updated" ? MessageCircleCheck : MessageCirclePlus;
                    return (
                      <DropdownMenuRadioItem key={option.value} value={option.value}>
                        <SortIcon className="size-4" />
                        {intl.formatMessage({ id: option.labelId })}
                      </DropdownMenuRadioItem>
                    );
                  })}
                  {showArchivedTasks
                    ? null
                    : SIDEBAR_TRIAGE_SORT_MENU_OPTIONS.map((option) => {
                        const SortIcon = option.value === "attention" ? BellDot : GripVertical;
                        return (
                          <DropdownMenuRadioItem
                            key={option.value}
                            value={option.value}
                            data-testid={`sidebar-sort-${option.value}`}
                          >
                            <SortIcon className="size-4" />
                            {intl.formatMessage({ id: option.labelId })}
                          </DropdownMenuRadioItem>
                        );
                      })}
                </DropdownMenuRadioGroup>
                {showArchivedTasks ? null : (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuCheckboxItem
                      checked={attentionOnly}
                      data-testid="sidebar-filter-attention"
                      onCheckedChange={(checked) => setAttentionOnly(checked === true)}
                    >
                      {intl.formatMessage({ id: "workspaceSidebar.filterNeedsAttention" })}
                    </DropdownMenuCheckboxItem>
                    <DropdownMenuCheckboxItem
                      checked={workingFoldEnabled}
                      data-testid="sidebar-fold-working"
                      onCheckedChange={(checked) => setWorkingFoldEnabled(checked === true)}
                    >
                      Fold working tasks
                    </DropdownMenuCheckboxItem>
                  </>
                )}
                {showArchivedTasks || projectWorkspaceTabs.length === 0 ? null : (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel>
                      {intl.formatMessage({ id: "workspaceSidebar.filterProjects" })}
                    </DropdownMenuLabel>
                    {orderProjects(projectWorkspaceTabs, projectIdentityOf, projectPrefsApi.prefs).map((tab) => {
                      const identity = projectIdentityOf(tab);
                      return (
                        <DropdownMenuCheckboxItem
                          key={identity}
                          checked={projectFilter.includes(identity)}
                          data-testid={`sidebar-filter-project-${identity}`}
                          title={tab.workspacePath}
                          onSelect={(event) => event.preventDefault()}
                          onCheckedChange={() => toggleProjectFilter(identity)}
                        >
                          <span className="min-w-0 flex-1 truncate">{tab.label}</span>
                        </DropdownMenuCheckboxItem>
                      );
                    })}
                    {projectFilter.length > 0 ? (
                      <DropdownMenuItem
                        data-testid="sidebar-filter-projects-clear"
                        onSelect={() => clearProjectFilter()}
                      >
                        {intl.formatMessage({ id: "workspaceSidebar.filterProjectsClear" })}
                      </DropdownMenuItem>
                    ) : null}
                  </>
                )}
                {showArchivedTasks ? null : (
                  <>
                    <DropdownMenuSeparator />
                    {/* Expand all and Archived live in this menu so the toolbar row stays a single
                        control (specs/sidebar-organization.md, "Space"). */}
                    {toggleAllTaskGroupsPresentation ? (
                      <DropdownMenuItem
                        data-testid="sidebar-toggle-all-groups"
                        disabled={!toggleAllTaskGroupsPresentation.canToggle}
                        onSelect={handleToggleAllTaskGroups}
                      >
                        {toggleAllTaskGroupsPresentation.areAllExpanded ? (
                          <Minimize2 className="size-4" />
                        ) : (
                          <Maximize2 className="size-4" />
                        )}
                        {intl.formatMessage({ id: toggleAllTaskGroupsPresentation.messageId })}
                      </DropdownMenuItem>
                    ) : null}
                    <DropdownMenuItem
                      data-testid="sidebar-show-archived"
                      onSelect={() => setShowArchivedTasks(true)}
                    >
                      <Archive className="size-4" />
                      {intl.formatMessage({ id: "workspaceSidebar.toggleArchivedTasks" })}
                    </DropdownMenuItem>
                  </>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  data-testid="sidebar-customize-open"
                  onSelect={() => setIsCustomizeSidebarOpen(true)}
                >
                  <SlidersHorizontal className="size-4" />
                  Customize sidebar…
                </DropdownMenuItem>
                {onOpenWorkChat ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem data-testid="sidebar-view-work-chat" onSelect={() => onOpenWorkChat()}>
                      <MessagesSquare className="size-4" />
                      Work chat
                    </DropdownMenuItem>
                  </>
                ) : null}
                {onOpenStudio ? (
                  <DropdownMenuItem data-testid="sidebar-view-studio" onSelect={() => onOpenStudio()}>
                    <FlaskConical className="size-4" />
                    Studio
                  </DropdownMenuItem>
                ) : null}
                {onOpenParityLedger ? (
                  <DropdownMenuItem data-testid="sidebar-view-parity-ledger" onSelect={() => onOpenParityLedger()}>
                    <ClipboardCheck className="size-4" />
                    Parity ledger
                  </DropdownMenuItem>
                ) : null}
                {onOpenRooms ? (
                  <>
                    {onOpenWorkChat ? null : <DropdownMenuSeparator />}
                    <DropdownMenuItem data-testid="sidebar-view-rooms" onSelect={() => onOpenRooms()}>
                      <MessagesSquare className="size-4" />
                      Rooms
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          {showArchivedTasks ? (
            <div className="flex shrink-0 items-center gap-1">
              <div
                ref={setArchivedActionsContainer}
                data-testid="archived-tasks-toolbar-actions"
                className="flex shrink-0 items-center"
              />
              {/* The archived view is left with this button; it opens from the View menu. */}
              <ControlHintTooltip title={archivedTasksActionLabel}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="shrink-0 text-foreground-subtle hover:text-foreground data-[state=on]:bg-hover data-[state=on]:text-foreground"
                  data-state="on"
                  aria-label={archivedTasksActionLabel}
                  onClick={() => {
                    setShowArchivedTasks(false);
                  }}
                >
                  <X className="size-3.5" />
                </Button>
              </ControlHintTooltip>
            </div>
          ) : null}
        </div>
        {!showArchivedTasks && projectFilter.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1 pb-1" data-testid="sidebar-project-filter-chips">
            {projectFilter.map((identity) => {
              const label =
                projectWorkspaceTabs.find((tab) => projectIdentityOf(tab) === identity)?.label ??
                (identity.split("/").filter(Boolean).at(-1) || identity);
              return (
                <span
                  key={identity}
                  className="flex min-w-0 items-center gap-0.5 rounded-full bg-selected py-0.5 pl-2 pr-0.5 text-ui-xs text-foreground"
                >
                  <span className="truncate">{label}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    data-testid={`sidebar-project-filter-chip-remove-${identity}`}
                    aria-label={intl.formatMessage(
                      { id: "workspaceSidebar.filterProjectRemove" },
                      { project: label },
                    )}
                    onClick={() => toggleProjectFilter(identity)}
                  >
                    <X aria-hidden="true" className="size-3" />
                  </Button>
                </span>
              );
            })}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="sidebar-project-filter-clear"
              className="text-ui-xs text-foreground-subtle hover:text-foreground"
              onClick={() => clearProjectFilter()}
            >
              {intl.formatMessage({ id: "workspaceSidebar.filterProjectsClear" })}
            </Button>
          </div>
        ) : null}
      </div>
    ),
    [
      archivedTasksActionLabel,
      attentionOnly,
      clearProjectFilter,
      CurrentViewIcon,
      currentViewOption,
      handleTaskViewChange,
      handleToggleAllTaskGroups,
      intl,
      projectFilter,
      allProjectWorkspaceTabs,
      projectWorkspaceTabs,
      setAttentionOnly,
      setWorkingFoldEnabled,
      workingFoldEnabled,
      setTaskSortMode,
      showArchivedTasks,
      taskSortBy,
      taskSortMode,
      taskView,
      toggleAllTaskGroupsPresentation,
      toggleProjectFilter,
      viewMenuPresentation,
    ],
  );

  // One selection encoding: raised surface in light, white tint + crisp edge in dark (DESIGN.md:580).
  const destinationActiveClass =
    "sidebar-row-selected font-medium";
  const { isFolderDragOver, folderDropHandlers } = useSidebarFolderDrop(onOpenProjectFolderPath);
  return (
    <aside
      data-testid={TID_SIDEBAR}
      data-task-list-active={taskListActive ? "true" : "false"}
      data-folder-drop-active={isFolderDragOver ? "true" : undefined}
      {...folderDropHandlers}
      // The structure of the design system token Fix the side bar layer, to avoid different synthesizers mixing the left side container into unusual grapes.
      className={cn(
        "relative flex h-full flex-col overflow-hidden",
        isFolderDragOver && "ring-2 ring-inset ring-brand/60",
      )}
    >
      {isFolderDragOver ? (
        <div
          data-testid="sidebar-folder-drop-overlay"
          className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-accent/65 px-4 text-center backdrop-blur-xs"
        >
          <span className="rounded-full border border-border bg-background px-3 py-1.5 text-ui-sm font-medium text-foreground shadow-sm">
            Drop folder to add project
          </span>
        </div>
      ) : null}
      <div className="h-10 shrink-0" />
      <div
        className="relative flex-1 min-h-0 overflow-hidden"
        // The task list and file tree slide as two panes inside this clip; focus moving to a footer button while Settings
        // opens can scroll the clip sideways, which showed the file tree's edge. Keep it at x = 0.
        onScroll={(event) => {
          if (event.currentTarget.scrollLeft !== 0) event.currentTarget.scrollLeft = 0;
        }}
      >
        {sidebarRailClusters.length > 0 ? (
          <EdgeRail
            edge="left"
            label="Sidebar rail"
            testAttribute="data-sidebar-edge-rail"
            clusters={sidebarRailClusters}
            renderIcon={({ tabId }) =>
              tabId === "files" ? <RailFilesIcon className="size-4" /> : <RailTasksIcon className="size-4" />
            }
            onActivate={handleSidebarRailActivate}
            onFold={() => _onToggleSidebar?.()}
          />
        ) : null}
        <div
          className={cn(
            "absolute inset-0 flex min-h-0 flex-col transition-transform duration-200 ease-out",
            sidebarRailClusters.length > 0 && "left-7",
            isFileTreeOpen && "-translate-x-full pointer-events-none",
          )}
          aria-hidden={isFileTreeOpen}
          inert={isFileTreeOpen || undefined}
        >
          <div className="flex flex-col gap-1 px-2 py-2">
            <WorkspaceNewTaskTooltip disabledReason={workspaceReadOnlyReason}>
              <NewTaskButtonGroup
                disabled={workspaceReadOnly}
                onCreateFromRecipe={
                  isLocalAuthoringTarget({ workspaceIdentity })
                    ? () =>
                        requestProjectAuthoring({
                          kind: "recipe-launch",
                          target: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
                        })
                    : undefined
                }
                onRunAttempts={
                  isLocalAuthoringTarget({ workspaceIdentity })
                    ? () =>
                        requestEvidence({
                          kind: "run-attempts",
                          target: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
                        })
                    : undefined
                }
                onStartRoom={onOpenRooms ? () => onOpenRooms({ create: true }) : undefined}
                onCreateTask={() => {
                  if (workspaceReadOnly) {
                    return;
                  }
                  if (taskViewMode === "grouped") {
                    if (createGroupedTaskDraftAction) {
                      createGroupedTaskDraftAction();
                      return;
                    }
                    onCreateTask({ groupedDraftPlacement: { type: "top" } });
                    return;
                  }
                  onCreateTask({ createSource: "project" });
                }}
              />
            </WorkspaceNewTaskTooltip>
            {/* Search, Automations and Plugins share one row so tasks start higher in the sidebar
                (specs/sidebar-organization.md); icon-only entries keep tooltips and accessible labels. */}
            <div className="flex min-w-0 items-center gap-0.5">
              {/* The full name "Command palette" must fit at the default sidebar width (264px) next to the
                  three icon buttons, so the icon buttons are 24px wide and the paddings compact; its
                  shortcut is in the tooltip. */}
              <ControlHintTooltip
                title={intl.formatMessage({ id: "commandCenter.open" })}
                shortcut={commandCenterShortcutLabel}
              >
                <Button
                  variant="ghost"
                  onClick={onOpenCommandCenter}
                  data-icon="inline-start"
                  size="lg"
                  className="min-w-0 flex-1 justify-start gap-1.5 pr-2 text-foreground hover:bg-surface-hover hover:text-foreground"
                >
                  <Search className="size-4" />
                  <span className="min-w-0 flex-1 truncate text-left">
                    {intl.formatMessage({ id: "commandCenter.open" })}
                  </span>
                </Button>
              </ControlHintTooltip>
              {/* Pinned shortcut buttons, in the customized order (specs/sidebar-organization.md). */}
              {showDestinations ? null : (
              <span className="flex min-w-0 items-center gap-0.5 border-l border-border pl-0.5">
              {sidebarCustomization.pinnedShortcuts.map((shortcutId: SidebarShortcutId) => {
                switch (shortcutId) {
                  case "agentManager":
                    return onOpenAgentManager ? (
                <ControlHintTooltip
                  key="agentManager"
                  title={intl.formatMessage({ id: "agentManager.title" })}
                  shortcut={agentManagerShortcutLabel}
                >
                  <Button
                    variant="ghost"
                    onClick={onOpenAgentManager}
                    data-testid="agent-manager-sidebar-open"
                    size="icon-lg"
                    aria-pressed={agentManagerActive}
                    aria-label={intl.formatMessage({ id: "agentManager.title" })}
                    className={cn(
                      "w-6 shrink-0 text-foreground-subtle hover:bg-surface-hover hover:text-foreground",
                      agentManagerActive && destinationActiveClass,
                    )}
                  >
                    <Bot className="size-4" />
                  </Button>
                </ControlHintTooltip>
              ) : null;
                  case "automations":
                    return (
                      <ControlHintTooltip
                  key="automations"
                title={intl.formatMessage({ id: "workspace.openSchedules" })}
              >
                <Button
                  variant="ghost"
                  onClick={handleOpenAutomationsMain}
                  data-testid={TID_AUTOMATIONS_OPEN}
                  size="icon-lg"
                  aria-pressed={automationsActive}
                  aria-label={intl.formatMessage({ id: "workspace.openSchedules" })}
                  className={cn(
                    "w-6 shrink-0 text-foreground-subtle hover:bg-surface-hover hover:text-foreground",
                    automationsActive && destinationActiveClass,
                  )}
                >
                  <CalendarClock className="size-4" />
                </Button>
              </ControlHintTooltip>
                    );
                  case "plugins":
                    return (
                      <ControlHintTooltip
                  key="plugins"
                title={intl.formatMessage({ id: "workspace.openPluginsSettings" })}
              >
                <Button
                  variant="ghost"
                  onClick={handleOpenPluginStoreMain}
                  data-testid="plugin-store-sidebar-open"
                  size="icon-lg"
                  aria-pressed={pluginStoreActive}
                  aria-label={intl.formatMessage({ id: "workspace.openPluginsSettings" })}
                  className={cn(
                    "w-6 shrink-0 text-foreground-subtle hover:bg-surface-hover hover:text-foreground",
                    pluginStoreActive && destinationActiveClass,
                  )}
                >
                  <Blocks className="size-4" />
                </Button>
              </ControlHintTooltip>
                    );
                  default:
                    return null;
                }
              })}
              </span>
              )}
            </div>
            {/* Remote entrance shows strategy of unification useRemoteConnectionEntryVisibility, Avoid distinctions with other entrances.*/}
            {/* {showRemoteConnectionEntry ? (
              <SSHDialog
                onConnect={onConnectRemote}
                onSelectProject={onSelectRemoteProject}
                onCancelSession={onCancelRemoteProject}
                triggerVariant="ghost"
                triggerSize="lg"
                triggerClassName="w-full justify-start gap-2 text-foreground hover:bg-surface-hover hover:text-foreground"
                trigger={
                  <>
                    <Cloud className="size-4" />
                    <span>{intl.formatMessage({ id: "remote.trigger" })}</span>
                  </>
                }
              />
            ) : null} */}
            <WaitingApprovalsIndicator
              activeTaskId={activeTaskId}
              onOpenTask={(targetWorkspacePath, taskId, targetWorkspaceIdentity) =>
                requestOpenTaskForApproval({
                  taskId,
                  workspacePath: targetWorkspacePath,
                  ...(targetWorkspaceIdentity ? { workspaceIdentity: targetWorkspaceIdentity } : {}),
                })
              }
            />
            <ApiToolApprovalsIndicator />
          </div>

          <div className="relative flex min-h-0 flex-1 flex-col">
            <StickyGroupHeaderSlot header={groupedStickyHeader} />
            <div
              ref={workspaceScrollRef}
              className={
                // grouped task The drawing preview will change the list height, disable scroll anchoring Avoid the browser automatically dnd-kit The measurement increases to trembling.
                "quiet-scroll-viewport flex flex-1 min-h-0 flex-col gap-3 overflow-y-auto"
              }
              style={workspaceScrollMaskStyle}
            >
              {workspaceTaskToolbar()}
              <TaskSelectionBar />
              {shouldShowPinnedTasks &&
              taskViewMode !== "workspace" &&
              !hiddenSidebarSections.includes("pinned") ? (
                // The archive should not be hidden when switching the main task area pinned.
                // pinned It is the overall top location area, archive status keeps the top location visible.
                // In Folders the pinned section takes its customized place among the sections below.
                pinnedTasksSection
              ) : null}
              <div className="flex min-h-0 flex-col gap-3 px-2">
                {taskViewMode === "archived" ? (
                  <WorkspaceArchivedTasksFlatSection
                    actionsContainer={archivedActionsContainer}
                    workspaceTabs={workspaceTabs}
                    activeWorkspacePath={workspacePath}
                    activeWorkspaceIdentity={workspaceIdentity}
                    activeTaskId={highlightedTaskId}
                    sortBy={taskSortBy}
                    onSelectTask={onSelectTask}
                  />
                ) : taskViewMode === "grouped" ? (
                  <SidebarCollectionsSection
                    open={purposeSectionPreferences.collectionsExpanded}
                    onOpenChange={handleCollectionsSectionOpenChange}
                    onCreateCollection={workspaceReadOnly ? null : createGroupedTaskGroupAction}
                    createDisabledReason={workspaceReadOnlyReason}
                    workspaceScopes={collectionWorkspaceScopes}
                  >
                  <WorkspaceGroupedTasksSection
                    workspaceTabs={workspaceTabs}
                    activeWorkspacePath={workspacePath}
                    activeWorkspaceIdentity={workspaceIdentity}
                    activeTaskId={highlightedTaskId}
                    onSelectTask={onSelectTask}
                    onCreateTask={onCreateTask}
                    onOpenFileTree={(target) => {
                      setFileTreeTarget(target);
                      setIsFileTreeOpen(true);
                    }}
                    onCreateGroupActionChange={handleCreateGroupActionChange}
                    onCreateDraftTaskActionChange={handleCreateDraftTaskActionChange}
                    collapsedGroupIds={collapsedGroupedTaskGroupIds}
                    onGroupedTaskGroupIdsChange={handleGroupedTaskGroupIdsChange}
                    onCollapsedGroupIdsChange={handleCollapsedGroupedTaskGroupIdsChange}
                    onStickyGroupHeaderChange={setGroupedStickyHeader}
                    onOpenAutomations={handleOpenAutomationsMain}
                  />
                  </SidebarCollectionsSection>
                ) : taskViewMode === "timeline" ? (
                  <WorkspaceTimelineTasksSection
                    workspaceTabs={spaceScopedWorkspaceTabs}
                    activeWorkspacePath={workspacePath}
                    activeWorkspaceIdentity={workspaceIdentity}
                    activeTaskId={highlightedTaskId}
                    taskSortBy={taskSortBy}
                    onSelectTask={handleTaskRowSelect}
                  />
                ) : (
                  <DndContext
                    sensors={purposeSectionSensors}
                    collisionDetection={closestCenter}
                    modifiers={[restrictVerticalDragWithinContainer]}
                    onDragEnd={handlePurposeSectionDragEnd}
                  >
                    <SortableContext
                      items={folderPurposeSectionOrder}
                      strategy={verticalListSortingStrategy}
                    >
                      <div data-purpose-section-list="true">
                        {folderSectionOrder.map((sectionId) =>
                          sectionId === "pinned" ? (
                            shouldShowPinnedTasks ? (
                              <div key={sectionId} className="-mx-2" data-sidebar-section="pinned">
                                <TaskSnoozeDialogHost />
                                {pinnedTasksSection}
                              </div>
                            ) : null
                          ) : sectionId === "projects" ? (
                            <WorkspacePurposeSection
                              key={sectionId}
                              sortableId={sectionId}
                              dragHandleLabel={intl.formatMessage(
                                { id: "workspaceSidebar.reorderSection" },
                                {
                                  section: intl.formatMessage({
                                    id: "workspaceSidebar.projectsSection",
                                  }),
                                },
                              )}
                              title={intl.formatMessage({
                                id: "workspaceSidebar.projectsSection",
                              })}
                              open={purposeSectionPreferences.projectsExpanded}
                              onOpenChange={handleProjectSectionOpenChange}
                              testId={TID_PROJECT_SECTION}
                              action={
                                <DropdownMenu>
                                  <ControlHintTooltip
                                    title={intl.formatMessage({
                                      id: "workspaceSidebar.addProject",
                                    })}
                                  >
                                    <DropdownMenuTrigger asChild>
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon-sm"
                                        className="text-foreground-subtle hover:text-foreground data-[state=open]:text-foreground"
                                        aria-label={intl.formatMessage({
                                          id: "workspaceSidebar.addProject",
                                        })}
                                        data-testid={TID_PROJECT_ADD}
                                      >
                                        <Plus className="size-3.5" />
                                      </Button>
                                    </DropdownMenuTrigger>
                                  </ControlHintTooltip>
                                  <DropdownMenuContent align="start" sideOffset={6} className="w-72">
                                    <DropdownMenuLabel className="pt-1">Add project</DropdownMenuLabel>
                                    <DropdownMenuItem
                                      onSelect={onOpenFolderFromWorkspaceMenu}
                                      className="items-start gap-2.5 py-2"
                                    >
                                      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle">
                                        <FolderOpen className="size-4" />
                                      </span>
                                      <span className="flex min-w-0 flex-col gap-0.5">
                                        <span className="font-medium text-foreground">
                                          {intl.formatMessage({ id: "workspace.openFolder" })}
                                        </span>
                                        <span className="text-ui-xs leading-snug text-foreground-subtle">
                                          Open an existing folder from this Mac.
                                        </span>
                                      </span>
                                    </DropdownMenuItem>
                                    {isDesktop ? (
                                      <>
                                        <DropdownMenuItem
                                          data-testid="sidebar-clone-repository"
                                          onSelect={() => setRepositoryDialog("clone")}
                                          className="items-start gap-2.5 py-2"
                                        >
                                          <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle">
                                            <GitFork className="size-4" />
                                          </span>
                                          <span className="flex min-w-0 flex-col gap-0.5">
                                            <span className="font-medium text-foreground">
                                              {intl.formatMessage({ id: "workspace.cloneRepository" })}
                                            </span>
                                            <span className="text-ui-xs leading-snug text-foreground-subtle">
                                              Clone from GitHub, GitLab, or any Git URL.
                                            </span>
                                          </span>
                                        </DropdownMenuItem>
                                        <DropdownMenuItem
                                          data-testid="sidebar-new-project"
                                          onSelect={() => setRepositoryDialog("new")}
                                          className="items-start gap-2.5 py-2"
                                        >
                                          <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle">
                                            <FolderOpen className="size-4" />
                                          </span>
                                          <span className="flex min-w-0 flex-col gap-0.5">
                                            <span className="font-medium text-foreground">
                                              New project…
                                            </span>
                                            <span className="text-ui-xs leading-snug text-foreground-subtle">
                                              Create a fresh workspace directory locally.
                                            </span>
                                          </span>
                                        </DropdownMenuItem>
                                        <DropdownMenuItem
                                          data-testid="sidebar-find-repositories"
                                          onSelect={() => setRepositoryDialog("find")}
                                          className="items-start gap-2.5 py-2"
                                        >
                                          <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle">
                                            <FolderSearch className="size-4" />
                                          </span>
                                          <span className="flex min-w-0 flex-col gap-0.5">
                                            <span className="font-medium text-foreground">
                                              {intl.formatMessage({ id: "workspace.findRepositories" })}
                                            </span>
                                            <span className="text-ui-xs leading-snug text-foreground-subtle">
                                              Scan your drive for Git repositories.
                                            </span>
                                          </span>
                                        </DropdownMenuItem>
                                      </>
                                    ) : null}
                                    {onOpenRemoteWorkspace ? (
                                      <>
                                        <DropdownMenuSeparator />
                                        <DropdownMenuLabel className="pt-0.5">Remote</DropdownMenuLabel>
                                        <DropdownMenuItem
                                          onSelect={onOpenRemoteWorkspace}
                                          className="items-start gap-2.5 py-2"
                                        >
                                          <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle">
                                            <Cloud className="size-4" />
                                          </span>
                                          <span className="flex min-w-0 flex-col gap-0.5">
                                            <span className="font-medium text-foreground">
                                              {intl.formatMessage({ id: "remote.trigger" })}
                                            </span>
                                            <span className="text-ui-xs leading-snug text-foreground-subtle">
                                              Connect to a workspace over SSH.
                                            </span>
                                          </span>
                                        </DropdownMenuItem>
                                      </>
                                    ) : null}
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              }
                            >
                              <PendingCloneSidebarRows />
                              {projectWorkspaceTabs.length === 0 ? (
                                <div className="px-3 py-2 text-ui-base text-foreground-subtle">
                                  {intl.formatMessage({
                                    id: "workspaceSidebar.noProjects",
                                  })}
                                </div>
                              ) : (
                                <DndContext
                                  sensors={workspaceSensors}
                                  collisionDetection={closestCenter}
                                  modifiers={[restrictVerticalDragWithinContainer]}
                                  onDragStart={handleWorkspaceDragStart}
                                  onDragEnd={handleWorkspaceDragEnd}
                                  onDragCancel={handleWorkspaceDragCancel}
                                >
                                  <SortableContext
                                    items={shelfLayout.sortableIds}
                                    strategy={workspaceVerticalListSortingStrategy}
                                  >
                                    <ul data-testid={TID_WORKSPACE_LIST} className="space-y-2 pb-4">
                                      {shelfLayout.items.map((layoutItem) => {
                                        if (layoutItem.kind === "shelf") {
                                          return (
                                            <SettledShelfHeader
                                              key={`shelf:${layoutItem.parentTabId}`}
                                              parentLabel={layoutItem.parentLabel}
                                              count={layoutItem.count}
                                              expanded={layoutItem.expanded}
                                              onToggle={() => toggleShelf(layoutItem.parentTabId)}
                                            />
                                          );
                                        }
                                        const { tab, worktree: baseWorktree } = layoutItem.entry;
                                        const decision = baseWorktree ? settleView.decisions.get(worktreeProjectKey(tab)) : undefined;
                                        const settleKey = worktreeProjectKey(tab);
                                        const worktree = baseWorktree
                                          ? {
                                              ...baseWorktree,
                                              settle: {
                                                settled: decision?.settled === true,
                                                reason: decision?.reason ?? null,
                                                onSettle: () => useWorkspaceSettleStore.getState().settle(settleKey),
                                                onKeepActive: () => useWorkspaceSettleStore.getState().keepActive(settleKey),
                                              },
                                            }
                                          : baseWorktree;
                                        // Move up/down (row 2242): the keyboard alternative to dragging.
                                        // Worktree rows stay nested under their parent and never move.
                                        const moveUpStep = worktree
                                          ? null
                                          : resolveProjectReorderStep({
                                              tabId: tab.id,
                                              direction: "up",
                                              projectTabs: projectWorkspaceTabs,
                                              workspaceTabs,
                                            });
                                        const moveDownStep = worktree
                                          ? null
                                          : resolveProjectReorderStep({
                                              tabId: tab.id,
                                              direction: "down",
                                              projectTabs: projectWorkspaceTabs,
                                              workspaceTabs,
                                            });
                                        const projectMove = worktree
                                          ? undefined
                                          : {
                                              canMoveUp: moveUpStep !== null,
                                              canMoveDown: moveDownStep !== null,
                                              onMoveUp: () => {
                                                if (moveUpStep) reorderWorkspaceTabs(moveUpStep.fromIndex, moveUpStep.toIndex);
                                              },
                                              onMoveDown: () => {
                                                if (moveDownStep) reorderWorkspaceTabs(moveDownStep.fromIndex, moveDownStep.toIndex);
                                              },
                                            };
                                        const workspaceKey = buildTaskWorkspaceKey(
                                          tab.workspacePath,
                                          tab.workspaceIdentity,
                                        );
                                        const taskGroup = workspaceTaskGroupByKey.get(workspaceKey);
                                        const taskLoading =
                                          workspaceTaskLists.loadingByWorkspaceKey[workspaceKey] ??
                                          false;

                                        return (
                                          <SortableWorkspaceSidebarItem
                                            key={tab.id}
                                            tab={tab}
                                            isActiveWorkspace={tab.workspacePath === workspacePath}
                                            isExpanded={resolveWorkspaceDragExpanded({
                                              activeDragId: activeWorkspaceDragId,
                                              expanded: expandedWorkspacePaths.has(
                                                tab.workspacePath,
                                              ),
                                              tabId: tab.id,
                                            })}
                                            activateTab={activateTab}
                                            closeTab={closeTab}
                                            toggleWorkspaceExpanded={toggleWorkspaceExpanded}
                                            onSelectTask={onSelectTask}
                                            onStartDraftInWorkspace={onStartDraftInWorkspace}
                                            taskItems={
                                              taskGroup?.items ?? EMPTY_WORKSPACE_TASK_ITEMS
                                            }
                                            taskListLoading={taskLoading}
                                            taskListHasMore={taskGroup?.hasMore ?? false}
                                            taskListHasUnread={taskGroup?.hasUnread ?? false}
                                            taskListLiveWorkflowCount={
                                              taskGroup?.liveWorkflowCount ?? 0
                                            }
                                            runningAgentCount={taskGroup?.runningAgentCount ?? 0}
                                            agentOverlaps={
                                              taskGroup?.agentOverlaps ?? EMPTY_AGENT_OVERLAPS
                                            }
                                            workspaceKey={workspaceKey}
                                            onShowMoreWorkspaceTasks={handleShowMoreWorkspaceTasks}
                                            reconnectingRemoteWorkspaceKeys={
                                              reconnectingRemoteWorkspaceKeys
                                            }
                                            remoteWorkspaceErrorByWorkspaceKey={
                                              remoteWorkspaceErrorByWorkspaceKey
                                            }
                                            reconnectingRemoteWorkspaceLogsByWorkspaceKey={
                                              reconnectingRemoteWorkspaceLogsByWorkspaceKey
                                            }
                                            onReconnectRemoteWorkspace={onReconnectRemoteWorkspace}
                                            onOpenFileTree={handleOpenWorkspaceFileTree}
                                            worktree={worktree}
                                            projectMove={projectMove}
                                          />
                                        );
                                      })}
                                    </ul>
                                  </SortableContext>
                                  {typeof document === "undefined"
                                    ? null
                                    : createPortal(
                                        <DragOverlay>
                                          {activeWorkspaceDragTab ? (
                                            <WorkspaceDragOverlay
                                              tab={activeWorkspaceDragTab}
                                              width={activeWorkspaceDragWidth}
                                            />
                                          ) : null}
                                        </DragOverlay>,
                                        document.body,
                                      )}
                                </DndContext>
                              )}
                              {archivedProjectEntries.length > 0 ? (
                                <ArchivedProjectsList
                                  entries={archivedProjectEntries}
                                  intl={intl}
                                  onRestore={(tab) => void projectPrefsApi.setArchived(tab, false)}
                                />
                              ) : null}
                            </WorkspacePurposeSection>
                          ) : (
                            <WorkspaceTimelineTasksSection
                              key={sectionId}
                              workspaceTabs={conversationWorkspaceTabs}
                              activeWorkspacePath={workspacePath}
                              activeWorkspaceIdentity={workspaceIdentity}
                              activeTaskId={highlightedTaskId}
                              taskSortBy={taskSortBy}
                              groupByDate={false}
                              // Conversation backing workspaces are internal execution details and share standard task display.
                              taskRowVariant="default"
                              emptyMessage={
                                projectWorkspaceTabs.length > 0
                                  ? null
                                  : intl.formatMessage({
                                      id: "workspaceSidebar.noConversations",
                                    })
                              }
                              renderSection={(sectionBody) => (
                                <WorkspacePurposeSection
                                  sortableId={sectionId}
                                  dragHandleLabel={intl.formatMessage(
                                    { id: "workspaceSidebar.reorderSection" },
                                    {
                                      section: intl.formatMessage({
                                        id: "workspaceSidebar.conversationsSection",
                                      }),
                                    },
                                  )}
                                  title={intl.formatMessage({
                                    id: "workspaceSidebar.conversationsSection",
                                  })}
                                  open={purposeSectionPreferences.conversationsExpanded}
                                  onOpenChange={handleConversationSectionOpenChange}
                                  testId={TID_CONVERSATION_SECTION}
                                  action={
                                    <ControlHintTooltip
                                      title={intl.formatMessage({
                                        id: "workspaceSidebar.newConversation",
                                      })}
                                    >
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon-sm"
                                        className="text-foreground-subtle hover:text-foreground"
                                        aria-label={intl.formatMessage({
                                          id: "workspaceSidebar.newConversation",
                                        })}
                                        data-testid={TID_CONVERSATION_NEW_TASK}
                                        onClick={onCreateConversationTask}
                                      >
                                        <MessageCirclePlus className="size-3.5" />
                                      </Button>
                                    </ControlHintTooltip>
                                  }
                                >
                                  {sectionBody}
                                </WorkspacePurposeSection>
                              )}
                              onSelectTask={handleTaskRowSelect}
                            />
                          ),
                        )}
                      </div>
                    </SortableContext>
                  </DndContext>
                )}
              </div>
            </div>
          </div>

          <SidebarCustomizeDialog
            open={isCustomizeSidebarOpen}
            onOpenChange={setIsCustomizeSidebarOpen}
          />
        </div>
        <div
          className={cn(
            "absolute inset-0 transition-transform duration-200 ease-out",
            sidebarRailClusters.length > 0 && "left-7",
            isFileTreeOpen ? "translate-x-0" : "translate-x-full pointer-events-none",
          )}
          aria-hidden={!isFileTreeOpen}
          inert={!isFileTreeOpen || undefined}
        >
          {fileTreeTarget ? (
            <WorkspaceFileTree
              workspacePath={fileTreeTarget.workspacePath}
              workspaceName={fileTreeTarget.workspaceName}
              workspaceIdentity={fileTreeTarget.workspaceIdentity}
              workspaceRemoteSessionId={fileTreeTarget.workspaceRemoteSessionId}
              revealPath={fileTreeTarget.revealPath}
              temporaryExternalDirectory={fileTreeTarget.temporaryExternalDirectory}
              canOpenLocalFileManager={isDesktop}
              activePreviewPath={activePreviewPath}
              sessionChangedPaths={fileTreeSessionChangedPaths}
              onClose={() => setIsFileTreeOpen(false)}
              onOpenBrowserUrl={isDesktop ? onOpenBrowserUrl : undefined}
              onOpenPreview={(source) => {
                // The document tree can be viewed not current workspace of the documents.
                // Preview source carrying workspace The area of action, PreviewPane Can be used correctly host Reading remote documents;
                // Not changing the present workspace, avoid"Add to chat"Lost to the wrong composer.
                onOpenCodeViewer?.(
                  {
                    ...source,
                    workspacePath: fileTreeTarget.workspacePath,
                    workspaceIdentity: fileTreeTarget.workspaceIdentity,
                    workspaceRemoteSessionId: fileTreeTarget.workspaceRemoteSessionId,
                  },
                  { preview: true },
                );
              }}
            />
          ) : null}
        </div>
      </div>
      {/* Labeled destinations (specs/feature-discoverability.md): the surfaces the View menu
          also opens, named in full so they can be found without opening a sort menu. They sit
          below the task list so projects and tasks keep the top of the rail, wrapped into a
          compact tools block that never hides a label. */}
      {showDestinations ? (
        <div
          className="shrink-0 space-y-3 px-2 pb-1.5 pt-3"
          data-testid="sidebar-destinations"
        >
          <div role="group" aria-labelledby="sidebar-group-models-build">
            <div
              id="sidebar-group-models-build"
              className="pb-1 pl-2.5 pr-1.5 text-ui-sm font-medium text-foreground-subtle"
            >
              Models &amp; build
            </div>
            <div className="flex flex-col gap-y-0.5">
              {onOpenModels ? (
                <ControlHintTooltip title="Download models, check they fit, manage providers" side="right">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={onOpenModels}
                    data-testid="sidebar-destination-models"
                    aria-pressed={modelsActive}
                    className={cn(
                      "h-7 w-full justify-start gap-2 pl-2.5 pr-1.5 text-ui-base font-normal text-foreground hover:bg-hover hover:text-foreground",
                      modelsActive && destinationActiveClass,
                    )}
                  >
                    <Package
                      className={cn("size-4 shrink-0", modelsActive ? "text-foreground" : "text-foreground-subtle group-hover/button:text-foreground")}
                      aria-hidden="true"
                    />
                    <span className="truncate">Models</span>
                  </Button>
                </ControlHintTooltip>
              ) : null}
              {onOpenStudio ? (
                <ControlHintTooltip title="Train, tune and improve local models" side="right">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={onOpenStudio}
                    data-testid="sidebar-destination-studio"
                    aria-pressed={studioActive}
                    className={cn(
                      "h-7 w-full justify-start gap-2 pl-2.5 pr-1.5 text-ui-base font-normal text-foreground hover:bg-hover hover:text-foreground",
                      studioActive && destinationActiveClass,
                    )}
                  >
                    <FlaskConical
                      className={cn("size-4 shrink-0", studioActive ? "text-foreground" : "text-foreground-subtle group-hover/button:text-foreground")}
                      aria-hidden="true"
                    />
                    <span className="truncate">Studio</span>
                  </Button>
                </ControlHintTooltip>
              ) : null}
              {onOpenParityLedger ? (
                <ControlHintTooltip title="Versioned feature parity, live source audits & shareable HTML ledgers" side="right">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={onOpenParityLedger}
                    data-testid="sidebar-destination-parity-ledger"
                    aria-pressed={parityLedgerActive}
                    className={cn(
                      "h-7 w-full justify-start gap-2 pl-2.5 pr-1.5 text-ui-base font-normal text-foreground hover:bg-hover hover:text-foreground",
                      parityLedgerActive && destinationActiveClass,
                    )}
                  >
                    <ClipboardCheck
                      className={cn("size-4 shrink-0", parityLedgerActive ? "text-foreground" : "text-foreground-subtle group-hover/button:text-foreground")}
                      aria-hidden="true"
                    />
                    <span className="truncate">Parity ledger</span>
                  </Button>
                </ControlHintTooltip>
              ) : null}
              <ControlHintTooltip title="Plugins, skills and MCP servers" side="right">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleOpenPluginStoreMain}
                  data-testid="sidebar-destination-plugins"
                  aria-pressed={effectivePluginStoreActive}
                  className={cn(
                    "h-7 w-full justify-start gap-2 pl-2.5 pr-1.5 text-ui-base font-normal text-foreground hover:bg-hover hover:text-foreground",
                    effectivePluginStoreActive && destinationActiveClass,
                  )}
                >
                  <Blocks
                    className={cn("size-4 shrink-0", effectivePluginStoreActive ? "text-foreground" : "text-foreground-subtle group-hover/button:text-foreground")}
                    aria-hidden="true"
                  />
                  <span className="truncate">{intl.formatMessage({ id: "workspace.openPluginsSettings" })}</span>
                </Button>
              </ControlHintTooltip>
            </div>
          </div>
          <div role="group" aria-labelledby="sidebar-group-agents-chat">
            <div
              id="sidebar-group-agents-chat"
              className="pb-1 pl-2.5 pr-1.5 text-ui-sm font-medium text-foreground-subtle"
            >
              Agents &amp; chat
            </div>
            <div className="flex flex-col gap-y-0.5">
              {onOpenAgentManager ? (
                <ControlHintTooltip title="Agents and their runs" side="right">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={onOpenAgentManager}
                    data-testid="sidebar-destination-agent-manager"
                    aria-pressed={agentManagerActive}
                    className={cn(
                      "h-7 w-full justify-start gap-2 pl-2.5 pr-1.5 text-ui-base font-normal text-foreground hover:bg-hover hover:text-foreground",
                      agentManagerActive && destinationActiveClass,
                    )}
                  >
                    <Bot
                      className={cn("size-4 shrink-0", agentManagerActive ? "text-foreground" : "text-foreground-subtle group-hover/button:text-foreground")}
                      aria-hidden="true"
                    />
                    <span className="truncate">{intl.formatMessage({ id: "agentManager.title" })}</span>
                  </Button>
                </ControlHintTooltip>
              ) : null}
              {onOpenCouncil ? (
                <ControlHintTooltip title="Blind deliberation with a rubric and chair verdict" side="right">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={onOpenCouncil}
                    data-testid="sidebar-destination-council"
                    aria-pressed={councilActive}
                    className={cn(
                      "h-7 w-full justify-start gap-2 pl-2.5 pr-1.5 text-ui-base font-normal text-foreground hover:bg-hover hover:text-foreground",
                      councilActive && destinationActiveClass,
                    )}
                  >
                    <Scale className="size-4 shrink-0 text-foreground-subtle" aria-hidden />
                    <span className="truncate">Council</span>
                  </Button>
                </ControlHintTooltip>
              ) : null}
              {onOpenRooms ? (
                <ControlHintTooltip title="Several models discuss in one room" side="right">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => onOpenRooms()}
                    data-testid="sidebar-destination-rooms"
                    aria-pressed={roomsActive}
                    className={cn(
                      "h-7 w-full justify-start gap-2 pl-2.5 pr-1.5 text-ui-base font-normal text-foreground hover:bg-hover hover:text-foreground",
                      roomsActive && destinationActiveClass,
                    )}
                  >
                    <Users
                      className={cn("size-4 shrink-0", roomsActive ? "text-foreground" : "text-foreground-subtle group-hover/button:text-foreground")}
                      aria-hidden="true"
                    />
                    <span className="truncate">Rooms</span>
                  </Button>
                </ControlHintTooltip>
              ) : null}
              {onOpenWorkChat ? (
                <ControlHintTooltip title="Chat channels for you and your agents" side="right">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => onOpenWorkChat()}
                    data-testid="sidebar-destination-work-chat"
                    aria-pressed={workChatActive}
                    className={cn(
                      "h-7 w-full justify-start gap-2 pl-2.5 pr-1.5 text-ui-base font-normal text-foreground hover:bg-hover hover:text-foreground",
                      workChatActive && destinationActiveClass,
                    )}
                  >
                    <MessagesSquare
                      className={cn("size-4 shrink-0", workChatActive ? "text-foreground" : "text-foreground-subtle group-hover/button:text-foreground")}
                      aria-hidden="true"
                    />
                    <span className="truncate">Work chat</span>
                  </Button>
                </ControlHintTooltip>
              ) : null}
              <ControlHintTooltip title="Scheduled and recurring tasks" side="right">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleOpenAutomationsMain}
                  data-testid="sidebar-destination-automations"
                  aria-pressed={automationsActive}
                  className={cn(
                    "h-7 w-full justify-start gap-2 pl-2.5 pr-1.5 text-ui-base font-normal text-foreground hover:bg-hover hover:text-foreground",
                    automationsActive && destinationActiveClass,
                  )}
                >
                  <CalendarClock
                    className={cn("size-4 shrink-0", automationsActive ? "text-foreground" : "text-foreground-subtle group-hover/button:text-foreground")}
                    aria-hidden="true"
                  />
                  <span className="truncate">{intl.formatMessage({ id: "workspace.openSchedules" })}</span>
                </Button>
              </ControlHintTooltip>
            </div>
          </div>
        </div>
      ) : null}
      {/* The footer (Settings, account) stays outside the sliding task/file panels, so it remains
          reachable while the file browser replaces the task list. */}
      <WorkspaceSidebarFooter
        className="pr-3"
        theme={theme}
        onThemeChange={handleThemeChange}
        onSettingsButtonClick={handleSettingsFooterClick}
        settingsActive={settingsActive}
        onUsageClick={openSettingsTab}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        workspaceRemoteSessionId={workspaceRemoteSessionId}
        activeTaskId={activeTaskId}
        isDesktop={isDesktop}
      />
      {repositoryDialog === "clone" ? (
        <CloneRepositoryDialog open onOpenChange={(open) => setRepositoryDialog(open ? "clone" : null)} />
      ) : null}
      {repositoryDialog === "new" ? (
        <NewProjectDialog open onOpenChange={(open) => setRepositoryDialog(open ? "new" : null)} />
      ) : null}
      {repositoryDialog === "find" ? (
        <FindRepositoriesDialog open onOpenChange={(open) => setRepositoryDialog(open ? "find" : null)} />
      ) : null}
    </aside>
  );
});
