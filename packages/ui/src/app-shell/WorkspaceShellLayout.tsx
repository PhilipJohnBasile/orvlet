import { useExperimentalWorkspaceTools } from "@/hooks/useSettingService.js";
import { formatRemoteWorkspaceHeaderHostLabel } from "@/lib/remoteWorkspaceHistoryIdentity.js";
import { WorkspaceAreaPlacementControls } from "./WorkspaceAreaPlacementControls.js";
import { WorkspaceAreaDropLayer } from "./WorkspaceAreaDropLayer.js";
import { McpAppLiveLayer } from "@/artifacts/McpAppLiveLayer.js";
import { createCodePresentation, revealCodePresentationChat, placeCodePresentationArea, type WorkspaceArea } from "./workspaceMainPanelPlacement.js";
import { useWorkspaceAreaPointerDrag } from "./useWorkspaceAreaPointerDrag.js";
import { requestTaskWorkbenchAction } from "@/task-context/taskWorkbenchActions.js";
/* eslint-disable max-lines -- workspace shell Currently concentrated sidebar, chat, terminal and browser pane layout coupling. Keep it centralized in one file for now; do not split critical layout state merely to satisfy a line-count limit.*/
import {
  windowControlsInsetTarget,
  windowControlsPaddingClass,
} from "@/lib/windowControlsInset.js";
import { OpenTaskTabStrip } from "@/app-shell/OpenTaskTabStrip.js";
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { addAppControlSurfaceListener } from "@/app-control/appControlRequests.js";
import { ProjectAuthoringHost } from "@/project-authoring/ProjectAuthoringHost.js";
import { GitWorkbenchHost } from "@/git-graph/GitWorkbenchHost.js";
import { ProjectStatePurgeHost } from "@/settings/ProjectStatePurgeSetting.js";
import { LocalFileSearchHost } from "@/local-search/LocalFileSearchDialog.js";
import { QuickOpenHost } from "@/quick-open/QuickOpenDialog.js";
import { EvidenceHost } from "@/attempts/EvidenceHost.js";
import { AgentLaunchTerminalHost } from "@/agent-launchers/AgentLaunchTerminalHost.js";
import { addWelcomeTerminalListener } from "@/onboarding/welcomeTerminalRequests.js";
import { AgentPaneRestoreOffer } from "@/agent-launchers/AgentPaneRestoreOffer.js";
import { TerminalHandoffHost } from "@/terminal-handoff/TerminalHandoffHost.js";
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from "react";

import { TID_APP_HEADER } from "@orvlet/shared";
// to preserve: workspace tab When it is really closed, workspaceKey Recycled side pane terminal The permanent PTY/xterm.
// Comparison on the bottom Terminal.tsx of openWorkspaceKeys and recycling.
import { sidePaneTerminalSessionRegistry } from "@/terminal/sidePaneTerminalSessionRegistry.js";
import { V4WorkspaceChatArea } from "@/v4/V4WorkspaceChatArea.js";
import {
  V4SplitPaneEntryProvider,
  type V4SplitPaneSessionTarget,
} from "@/v4/splitPaneEntryContext.js";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import {
  WorkflowRunOpenProvider,
  type WorkflowRunOpenTarget,
} from "@/v4/workflowRunOpenContext.js";
import type { ConversationDropTargetController } from "@/v4/composer/conversationDropTarget.js";
import type { WorkbenchSessionBinding } from "@/v4/workbenchGroupStore.js";
import {
  canMoveWorkbenchSessionToRightPane,
  moveWorkbenchSessionToRightPane,
  canPlaceWorkbenchSessionInSplit,
  placeWorkbenchSessionInSplit,
  selectWorkbenchSession,
} from "@/v4/workbenchSessionPlacement.js";
import { usePaneSessionPersistence } from "@/v4/usePaneSessionPersistence.js";
import { requestV4ComposerDraftWorkspaceTransfer } from "@/v4/composer/composerDraftWorkspaceTransfer.js";
import { WorkspaceStatusBar } from "@/status-bar/WorkspaceStatusBar.js";
import { ProjectPromptSuggestions } from "@/v4/composer/ProjectPromptSuggestions.js";
import { ComposerOneTimeTips } from "@/v4/composer/ComposerOneTimeTips.js";
import { ChatEmptyWorkspacePreviewMenu } from "@/ChatEmptyState.js";
import { DesktopTopOverlay } from "@/DesktopTopOverlay.js";
import { DesktopWindowFrame } from "@/DesktopWindowFrame.js";
import { WorkspacePluginPreview } from "@/WorkspacePluginPreview.js";
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import { GitBranchSwitcher } from "@/GitBranchSwitcher.js";
import { ScopedErrorBoundary } from "@/ErrorBoundary.js";

import { AUTOMATIONS_TOAST_ANCHOR_ID } from "@/settings/automationsConstants.js";
import { PullRequestWatchCoordinator } from "@/pull-request-watch/PullRequestWatchCoordinator.js";
import { PendingCloneHost } from "@/repositories/PendingCloneHost.js";
import { PendingCloneView } from "@/repositories/PendingCloneView.js";
import type {
  SavedWorkflowLaunchTarget,
  SavedWorkflowsOpenArtifactParams,
  SavedWorkflowsOpenRunParams,
} from "@/settings/saved-workflows/SavedWorkflowsSection.js";
import { AutomationsMainBreadcrumbFrame } from "@/settings/AutomationsMainBreadcrumbFrame.js";
import { TaskFindDialog } from "@/quickpick/TaskFindDialog.js";
import { WorkspaceHeader } from "@/WorkspaceHeader.js";
import { WorkspaceHeaderActionSection } from "@/WorkspaceHeaderSections/WorkspaceHeaderActionSection.js";
import { WorkspaceSidebar, type SidebarFileTreeOpenRequest } from "@/WorkspaceSidebar.js";
import { AnimatedSidePanePanel } from "@/app-shell/AnimatedSidePanePanel.js";
import { WorkspaceBodyPanelGroup } from "@/app-shell/workspaceBodyPanelGroup.js";
import {
  WorkspaceEditorWelcome,
  WorkbenchModeSwitch,
  WorkspaceWorkbenchToolbar,
} from "@/app-shell/WorkspaceWorkbenchToolbar.js";
import { useSidePaneRegionLayoutStore } from "@/lib/sidePaneRegionLayoutStore.js";
import {
  findScreenshotSurfaceTabForRender,
  useBrowserScreenshotSurfaceRequest,
} from "@/browser-use/useBrowserScreenshotSurfaceRequest.js";
import { AnimatedTerminalPanel } from "@/app-shell/AnimatedTerminalPanel.js";
import { BottomPaneDock } from "@/app-shell/BottomPaneDock.js";
import { resolveBottomDockTargets, useBottomAlignmentStore } from "@/lib/bottomAlignment.js";
import {
  SIDE_PANE_DEFAULT_EXPANDED_SIZE,
  resolveSidePaneAutoCollapseAction,
  resolveSidePaneDefaultExpandedWidthPx,
} from "@/app-shell/sidePaneLayout.js";
import { useAnimatedResizablePanel } from "@/app-shell/useAnimatedResizablePanel.js";
import { resolveSidebarAutoCollapseAction } from "@/app-shell/sidebarAutoCollapse.js";
import { ensureTaskNavigationWorkspace } from "@/app-shell/taskNavigationWorkspace.js";

import { cn } from "@/components/lib/utils.js";
import { ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable.js";
import { toast } from "@/components/ui/toast.js";
import { getGitDirtyFileCount } from "@/git-branch-switcher/display.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { fileLinkPreviewSource } from "@/lib/codeViewerSource.js";
import { getPathLeaf, toFileUrl } from "@/lib/path.js";
import { shouldOpenLocalFileInBrowserPane } from "@/lib/localFileBrowserOpen.js";
import { setWorkspaceSidebarResizeActive } from "@/lib/workspaceSidebarResizeState.js";
import {
  COMPOSER_MODEL_HANDOFF_EVENT,
  COMPOSER_THOUGHT_HANDOFF_EVENT,
  type ComposerModelHandoffRequest,
  type ComposerThoughtHandoffRequest,
} from "@/lib/composerModelHandoff.js";
import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import {
  addWorkspacePathOpenRequestListener,
  selectWorkspacePathFileService,
  shouldFallbackWorkspacePathToCodeViewer,
  type WorkspacePathOpenRequest,
} from "@/lib/workspacePathNavigation.js";
import {
  buildSelectionSideChatKey,
  requestSelectionSideChatOpen,
  getSelectionSideChatOpenState,
  subscribeSelectionSideChatRuntime,
} from "@/lib/selectionSideChatRuntime.js";
import { getActiveSelectionSideChatTab, getVisibleSidePaneTabs } from "@/lib/workspaceSidePane.js";
import { logger } from "@/logger.js";
import {
  areWorkspaceFilePathsEqual,
  isWorkspaceFilePathInside,
} from "@/workspace-file-tree/model.js";
import { PageShell } from "@/components/ui/page-shell.js";
import { BugPlayIcon, FileDiffIcon, FolderOpenIcon, PanelTopIcon, SquareTerminalIcon } from "lucide-react";
import type { WorkspaceHeaderMenuEntry } from "@/WorkspaceHeaderSections/WorkspaceToolsMenu.js";
import { registerSettingsHost } from "@/app-shell/settingsHost.js";
import { isFullPageWorkspaceMainView, type WorkspaceShellLayoutProps } from "@/app-shell/types.js";
import { requestModelLibraryTab } from "@/settings/model-library/modelLibraryTabRequest.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";
import type { RoomPresetId } from "@orvlet/shared/model-rooms";
import type { ComparisonOrigin, CouncilWorkspaceRef } from "@orvlet/shared/model-comparisons";
import { onNewCouncilRequested, type CouncilDraft } from "@/council/councilNavigation.js";
import { stageComposerAppendForNavigation } from "@/v4/composer/composerQuoteInsert.js";
import { requestNewRoom, requestOpenRoom } from "@/rooms/roomsEvents.js";
import { requestAgentManagerFocus } from "@/agent-manager/agentManagerEvents.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import type { ComposerMentionPrefill } from "@/store/orvletSessionStoreTypes.js";
import { VoiceMicIndicator } from "@/voice/VoiceMicIndicator.js";

// Secondary full-page views are code-split off the cold-start renderer entry chunk and loaded on demand.
const AutomationsSection = lazy(() =>
  import("@/settings/AutomationsSection.js").then((module) => ({ default: module.AutomationsSection })),
);
const PluginStorePage = lazy(() =>
  import("@/settings/PluginStorePage.js").then((module) => ({ default: module.PluginStorePage })),
);
const AgentManagerView = lazy(() =>
  import("@/agent-manager/AgentManagerView.js").then((module) => ({ default: module.AgentManagerView })),
);
const CouncilWorkspaceView = lazy(() =>
  import("@/council/CouncilWorkspaceView.js").then((module) => ({ default: module.CouncilWorkspaceView })),
);
const RoomsView = lazy(() =>
  import("@/rooms/RoomsView.js").then((module) => ({ default: module.RoomsView })),
);
const StudioView = lazy(() =>
  import("@/studio/StudioView.js").then((module) => ({ default: module.StudioView })),
);
const ParityLedgerView = lazy(() =>
  import("@/parity-ledger/ParityLedgerView.js").then((module) => ({ default: module.ParityLedgerView })),
);
const WorkChatView = lazy(() =>
  import("@/work-chat/WorkChatView.js").then((module) => ({ default: module.WorkChatView })),
);
const RemoteFilesView = lazy(() =>
  import("@/remote-files/RemoteFilesView.js").then((module) => ({ default: module.RemoteFilesView })),
);

const WORKSPACE_SIDEBAR_DEFAULT_WIDTH_PX = 264;
const WORKSPACE_SIDEBAR_MIN_WIDTH_PX = 264;
const WORKSPACE_SIDEBAR_MAX_WIDTH_RATIO = 0.5;
const WORKSPACE_SIDEBAR_WIDTH_STORAGE_KEY = "orvlet:workspace-shell:sidebar-width-px";
const LEGACY_WORKSPACE_SHELL_LAYOUT_STORAGE_KEY =
  "react-resizable-panels:workspace-shell-layout:sidebar:content";
const WORKSPACE_SIDEBAR_RESIZE_KEYBOARD_STEP_PX = 16;
const WORKSPACE_SIDEBAR_PANEL_WIDTH_CSS_VAR = "--workspace-sidebar-panel-width";
const WORKSPACE_SIDEBAR_WIDTH_CSS_VAR = "--workspace-sidebar-width";
const CONVERSATION_AUTO_COLLAPSE_SIDE_PANE_WIDTH_PX = 480;
// WorkspaceShellLayout is memo The component, presumed []/{} New references will be created every time the province is called;
// The entrance is missing to reuse the constant quantity of these assemblies, to avoid low comparison errors props The change.
const EMPTY_RECONNECTING_REMOTE_WORKSPACE_LOGS_BY_WORKSPACE_KEY: NonNullable<
  WorkspaceShellLayoutProps["reconnectingRemoteWorkspaceLogsByWorkspaceKey"]
> = {};
const EMPTY_REMOTE_WORKSPACE_SESSIONS: NonNullable<
  WorkspaceShellLayoutProps["remoteWorkspaceSessions"]
> = [];
const CONVERSATION_AUTO_COLLAPSE_SIDEBAR_WIDTH_PX = 360;
const CONVERSATION_AUTO_COLLAPSE_RESIZE_IDLE_MS = 300;
// The performance repair: ResizablePanelGroup Get a deep equal new panelIds The number,
// will follow chat streaming render The re-calculation layout is written below; the fixed number is not changed in terms of the message.
const WORKSPACE_CONVERSATION_PANEL_IDS = ["conversation", "terminal"];

type WorkspaceSidebarResizeSession = {
  containerWidthPx: number;
  pointerId: number;
  startWidthPx: number;
  startX: number;
};

function clampWorkspaceSidebarWidth(widthPx: number, containerWidthPx?: number) {
  const maxWidthPx =
    containerWidthPx && containerWidthPx > 0
      ? Math.max(
          WORKSPACE_SIDEBAR_MIN_WIDTH_PX,
          containerWidthPx * WORKSPACE_SIDEBAR_MAX_WIDTH_RATIO,
        )
      : Number.POSITIVE_INFINITY;

  return Math.round(Math.max(WORKSPACE_SIDEBAR_MIN_WIDTH_PX, Math.min(widthPx, maxWidthPx)));
}

function readStoredWorkspaceSidebarWidthPx(): number | null {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    const raw = window.localStorage.getItem(WORKSPACE_SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? clampWorkspaceSidebarWidth(parsed) : null;
  } catch {
    return null;
  }
}

function readLegacyWorkspaceSidebarWidthRatio(): number | null {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    const raw = window.localStorage.getItem(LEGACY_WORKSPACE_SHELL_LAYOUT_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as { sidebar?: unknown };
    const ratio = Number(parsed.sidebar);
    return Number.isFinite(ratio) && ratio > 0 ? ratio / 100 : null;
  } catch {
    return null;
  }
}

function persistWorkspaceSidebarWidthPx(widthPx: number) {
  if (typeof window === "undefined") {
    return;
  }

  try {
    window.localStorage.setItem(WORKSPACE_SIDEBAR_WIDTH_STORAGE_KEY, String(Math.round(widthPx)));
  } catch {
    // ignore
  }
}

export const WorkspaceShellLayout = memo(function WorkspaceShellLayoutComponent({
  services,
  workspaceReadOnlyReason,
  workspaceMainView,
  codePresentation,
  onCodePresentationChange,
  pluginStoreOpenVersion,
  openAutomationId,
  openAutomationTab,
  onWorkspaceMainViewChange,
  onOpenAutomationConsumed,
  handleOpenAutomations,
  handleOpenPluginStore,
  handleManageInstalledPlugins,
  onConnectRemote,
  onSelectRemoteProject,
  onCancelRemoteProject,
  onReconnectRemoteWorkspace,
  reconnectingRemoteWorkspaceKeys,
  remoteWorkspaceErrorByWorkspaceKey,
  reconnectingRemoteWorkspaceLogsByWorkspaceKey = EMPTY_RECONNECTING_REMOTE_WORKSPACE_LOGS_BY_WORKSPACE_KEY,
  onCreateTask,
  onCreateConversationTask,
  onResolveConversationWorkspace,
  onOpenWorkspace,
  onOpenFolderFromWorkspaceMenu,
  onOpenProjectFolderPath,
  onOpenRemoteWorkspace,
  allowOpenWorkspace = true,
  allowRemoteWorkspace = true,
  remoteWorkspaceSessions = EMPTY_REMOTE_WORKSPACE_SESSIONS,
  workspaceAbsPath,
  workspaceRemoteSessionId,
  workspaceIdentity,
  isWorkspaceVisible = true,
  onSidebarUsedFromSettings,
  isDesktop,
  isMacDesktop,
  workspaceShellOrvletState,
  theme,
  isMacFullscreen,
  macWindowControlsLeftPaddingPx,
  sidebarContainerRef,
  toggleSidebarShortcutLabel,
  newTaskShortcutLabel,
  goBackShortcutLabel,
  goForwardShortcutLabel,
  toggleSidePaneShortcutLabel,
  canGoBack,
  canGoForward,
  canTaskNavBack,
  canTaskNavForward,
  isTerminalOpen,
  isWorkChatOpen,
  isSidebarVisible,
  isSidePaneOpen,
  isBrowserOpen,
  supportsEmbeddedBrowser,
  summaryPanelVariantOverride,
  onSummaryPanelVariantOverrideChange,
  sidePaneState,
  recentClosedSidePaneTabs,
  projectName,
  workspaceTabs,
  activeTaskId,
  sidePaneOwnerId,
  sidePaneTaskId,
  activeTraceId,
  activeSessionId,
  activeTaskProvider,
  resolvedActiveTaskMeta,
  activeTaskTitle,
  activeTaskChangeSummary,
  gitWorktreeReviewSourceId,
  gitWorktreeChangeSummary,
  activeGitSourceId,
  requestedReviewCommit,
  onReviewCommitConsumed,
  gitState,
  browserNavigationRequest,
  browserRestoreUrls,
  taskNativeSessionLogFile,
  taskSessionFile,
  conversationFindActiveIndex,
  conversationFindNavigationRequestId,
  conversationFindQuery,
  onConversationFindMatchStateChange,
  searchResultHighlightRequest,
  onSearchResultHighlightDone,
  fileChangeFindActiveIndex,
  fileChangeFindNavigationRequestId,
  fileChangeFindQuery,
  onFileChangeFindMatchCountChange,
  reloadSessionDisabled,
  reloadSessionPending,
  handleReloadSession,
  handleSelectTask,
  handleTaskNavBack,
  handleTaskNavForward,
  handleStartDraftInWorkspace,
  handleOpenCommandCenter,
  handleRefreshGit,
  handleBrowserUrlChange,
  handleBrowserPageMetadataChange,
  handleToggleSidebar,
  handleToggleTerminal,
  handleToggleBrowser,
  handleOpenBrowserTab,
  handleOpenTemporarySession,
  handleEndTemporarySession,
  handleOpenWhiteboard,
  handleOpenDeveloperTools,
  handleOpenRunDebug,
  handleOpenFindInFiles,
  handleOpenSpecs,
  handleOpenNotes,
  handleOpenTerminalTab,
  handleTerminalInitialInputConsumed,
  handleToggleGit,
  handleToggleWorkChat,
  handleOpenWorkChatPane,
  handleOpenGitReview,
  handleToggleSidePane,
  handleOpenBrowserUrl,
  handleOpenCodeViewer,
  handleAutoOpenAssistantPptx,
  handleOpenSubagentSession,
  handleOpenBackgroundBash,
  handleOpenBackgroundTasks,
  handleOpenAgentOffice,
  handleOpenTerminalAt,
  handleMoveSidePaneTab,
  handleSplitSidePane,
  handleResizeSidePaneSplit,
  handleCloseSidePaneRegion,
  handleFocusSidePaneRegion,
  handleCloseSidePaneLowerRegion,
  handleOpenSubagentDirectory,
  handleSyncSubagentSessionTabs,
  handleOpenSelectionSideChat,
  handleOpenPlanDetail,
  handleOpenWorkflowRun,
  handleOpenWorkflowRunDirectory,
  handleOpenWorkflowActorSession,
  handleOpenWorkflowWorkspace,
  handleOpenWorkflowArtifact,
  handleCloseCodeViewer,
  handleCloseGit,
  handleActivateSidePaneTab,
  handleReorderSidePaneTab,
  handleCloseSidePaneTab,
  handleCloseOtherSidePaneTabs,
  handleKeepSidePaneTab,
  handleCloseAllSidePaneTabs,
  handleReopenClosedSidePaneTab,
  handleBrowserNavigationRequestHandled,
  setIsTerminalOpen,
  setGitSelectedSourceId,
  taskFindDialogProps,
  councilSlot,
}: WorkspaceShellLayoutProps & { readonly councilSlot?: ReactNode }) {
  const experimentalTools = useExperimentalWorkspaceTools();
  const { intl } = useOrvletIntl();
  const isOfficeMode = useIsOfficeMode();
  const baseServices = useBaseWorkspaceServices();
  const tabStoreApi = useTabStoreApi();
  // One canvas (DESIGN.md "Clean pro direction", phase 2a): no floating panel frames, no window-edge
  // inset; the sidebar, conversation, side pane and terminal are separated by 1px hairlines.
  const collapsedSidebarWidthPx = 0;
  const [draftHeaderDropTargetController, setDraftHeaderDropTargetController] =
    useState<ConversationDropTargetController | null>(null);
  const fileTreeOpenRequestIdRef = useRef(0);
  const [fileTreeOpenRequest, setFileTreeOpenRequest] = useState<SidebarFileTreeOpenRequest | null>(
    null,
  );
  const [isSidebarFileTreeOpen, setIsSidebarFileTreeOpen] = useState(false);
  const workspaceKey = workspaceIdentity?.trim() || workspaceAbsPath;
  const [chatLayoutControlsTarget, setChatLayoutControlsTarget] = useState<HTMLDivElement | null>(
    null,
  );
  const [chatLayoutMoreEntries, setChatLayoutMoreEntries] = useState<WorkspaceHeaderMenuEntry[]>([]);
  // Full-width bottom split host (specs/desktop-windows.md): always mounted so the
  // body panel group above it is never reparented; zero height while inactive.
  const [fullWidthBottomHost, setFullWidthBottomHost] = useState<HTMLDivElement | null>(null);
  const [fullWidthBottomBoundary, setFullWidthBottomBoundary] = useState<number | null>(null);
  const handleFullWidthBottomProjectionChange = useCallback((boundary: number | null) => {
    setFullWidthBottomBoundary((current) => (current === boundary ? current : boundary));
  }, []);
  const isCodeView = workspaceMainView === "chat" && codePresentation !== null;
  const isCodeOnly = isCodeView && !codePresentation.chatVisible;
  const prevIsCodeViewRef = useRef(isCodeView);
  useEffect(() => {
    const wasCodeView = prevIsCodeViewRef.current;
    prevIsCodeViewRef.current = isCodeView;
    if (wasCodeView && !isCodeView && isSidebarFileTreeOpen) {
      setIsSidebarFileTreeOpen(false);
    }
  }, [isCodeView, isSidebarFileTreeOpen]);
  const handleMoveWorkspaceArea = useCallback((area: WorkspaceArea, side: "left" | "right") => {
    if (workspaceReadOnlyReason || isTaskWindow()) return;
    const current = codePresentation ?? createCodePresentation(workspaceKey, sidePaneOwnerId, sidePaneTaskId);
    onCodePresentationChange(placeCodePresentationArea(current, workspaceKey, area, side));
    onWorkspaceMainViewChange("chat");
  }, [codePresentation, onCodePresentationChange, onWorkspaceMainViewChange, sidePaneOwnerId, sidePaneTaskId, workspaceKey, workspaceReadOnlyReason]);
  const areaPointerDrag = useWorkspaceAreaPointerDrag({
    workspaceKey,
    disabled: Boolean(workspaceReadOnlyReason) || isTaskWindow(),
    onMove: handleMoveWorkspaceArea,
  });
  const areaControls = (area: WorkspaceArea) => (
    <WorkspaceAreaPlacementControls
      workspaceKey={workspaceKey}
      area={area}
      disabled={Boolean(workspaceReadOnlyReason) || isTaskWindow()}
      onMove={(side) => { areaPointerDrag.cancel(); handleMoveWorkspaceArea(area, side); }}
      onAreaPointerDown={(event) => areaPointerDrag.start(area, event)}
    />
  );
  const screenshotSurfaceRequest = useBrowserScreenshotSurfaceRequest(sidePaneState?.tabs ?? []);
  const screenshotSurfaceTab = screenshotSurfaceRequest
    ? findScreenshotSurfaceTabForRender(sidePaneState?.tabs ?? [], screenshotSurfaceRequest)
    : undefined;
  // v4 pane Bind persistence (out refreshing): renderer Updated after the last election
  // session; CLI/host The process is not dead pane Re-abonnement is now snapshot+The continuation.
  usePaneSessionPersistence({
    workspaceKey,
    activeSessionId: activeTaskId,
    draftFocusVersion: workspaceShellOrvletState.draftFocusVersion,
    selectSession: (sessionId) => handleSelectTask(workspaceAbsPath, sessionId, workspaceIdentity),
  });
  const workspaceShellRef = useRef<HTMLDivElement | null>(null);
  const [workspaceShellElement, setWorkspaceShellElement] = useState<HTMLDivElement | null>(null);
  useEffect(() => setWorkspaceShellElement(workspaceShellRef.current), []);

  // Row 3197: the welcome wizard opens a terminal with its install/sign-in command typed at
  // the prompt; the user presses Enter. Nothing is executed by this request.
  useEffect(
    () =>
      addWelcomeTerminalListener((request) =>
        handleOpenTerminalAt(request.cwd, {
          title: request.title,
          initialInput: request.initialInput,
        }),
      ),
    [handleOpenTerminalAt],
  );
  const workspaceSidebarPanelElementRef = useRef<HTMLDivElement | null>(null);
  const conversationPanelElementRef = useRef<HTMLDivElement | null>(null);
  const conversationAutoCollapseStateRef = useRef({
    handleToggleSidebar,
    handleToggleSidePane,
    isSidebarVisible,
    isSidePaneOpen,
    workspaceKey,
  });
  const conversationAutoCollapseResizeTimerRef = useRef<number | null>(null);
  // True only while the sidebar is collapsed because the window got narrow; a manual toggle
  // clears it, so widening the window never re-opens a sidebar the user collapsed.
  const sidebarAutoCollapsedRef = useRef(false);
  // True only while the side pane is closed because the window got narrow; see sidePaneLayout.ts.
  const sidePaneAutoCollapsedRef = useRef(false);
  const sidePaneAutoCollapsedRatioRef = useRef(0);
  const workspaceSidebarResizeSessionRef = useRef<WorkspaceSidebarResizeSession | null>(null);
  const [workspaceSidebarPanelWidthPx, setWorkspaceSidebarPanelWidthPx] = useState(
    () => readStoredWorkspaceSidebarWidthPx() ?? WORKSPACE_SIDEBAR_DEFAULT_WIDTH_PX,
  );
  const workspaceSidebarPanelWidthPxRef = useRef(workspaceSidebarPanelWidthPx);
  const openWorkspaceKeys = useMemo(
    () => workspaceTabs.map((tab) => tab.workspaceIdentity?.trim() || tab.workspacePath),
    [workspaceTabs],
  );
  // Recycling of maintenance: workspace tab It is really closed (from openWorkspaceKeys When recycling is the workspace of
  // side pane terminal permanently session (Killed PTY + The loss xterm), Avoid the orphanage process.
  // Cut workspace not to allow workspaceKey Leave this collection, so save it session not affected.
  // Comparison on the bottom Terminal.tsx:145-177 of openWorkspaceKeys The logic of recycling.
  useEffect(() => {
    const retained = new Set(openWorkspaceKeys);
    sidePaneTerminalSessionRegistry.releaseByPredicate(
      (entry) => Boolean(entry.workspaceKey) && !retained.has(entry.workspaceKey),
    );
  }, [openWorkspaceKeys]);
  const isSidebarPanelVisible = isSidebarVisible;
  const preferredSidePaneDockForBottom = useSidePaneRegionLayoutStore((state) => state.dock);
  // The first opening of the side pane sizes it from the workspace body's real width
  // (specs/side-pane-layout.md, "Default width"); a size the user dragged is remembered instead.
  const resolveSidePaneExpandedSize = useCallback(() => {
    const body = workspaceShellRef.current?.querySelector<HTMLElement>(
      '[data-workspace-body-panel-group="true"]',
    );
    const bodyWidthPx = body?.getBoundingClientRect().width ?? 0;
    const widthPx = resolveSidePaneDefaultExpandedWidthPx(bodyWidthPx);
    if (widthPx === null || bodyWidthPx <= 0) {
      return SIDE_PANE_DEFAULT_EXPANDED_SIZE;
    }
    return `${((widthPx / bodyWidthPx) * 100).toFixed(2)}%`;
  }, []);
  // Leaving Code while the side pane is closed in Chat closes the pane as a presentation change,
  // not a user close: it collapses before paint instead of sliding shut from its saved size
  // (row 1609; Chat -> Code likewise shows the pane in one frame).
  const [wasCodeView, setWasCodeView] = useState(isCodeView);
  const leavingCodeView = wasCodeView && !isCodeView;
  if (wasCodeView !== isCodeView) {
    setWasCodeView(isCodeView);
  }
  const {
    panelRef: sidePanePanelRef,
    panelElementRef: sidePanePanelElementRef,
    isVisible: isSidePaneVisible,
  } = useAnimatedResizablePanel({
    // The picture surface by browser-use tab own fixed The carrier layer provides size, no longer can put the whole right side
    // ResizablePanel Open; otherwise the automated page will shine empty tab Bar and panel during the transition guest surface
    // It may still be Chromium Deciding non-combinable.
    open: workspaceMainView === "chat" && (isSidePaneOpen || isCodeView),
    expandedSize: resolveSidePaneExpandedSize,
    rememberExpandedSize: true,
    resizeOnInitialVisibleMount: false,
    closeInstantly: leavingCodeView,
  });
  // When transitioning from Code focus back to Chat with a side-pane file open, ensure an unsized
  // side pane expands to its comfortable default (~380–440 px) on the post-layout frame rather than
  // remaining clamped at the 240 px minimum floor.
  const justLeftCodeViewRef = useRef(false);
  if (leavingCodeView) {
    justLeftCodeViewRef.current = true;
  }
  useEffect(() => {
    if (isCodeView || !isSidePaneOpen || workspaceMainView !== "chat") return;
    if (!justLeftCodeViewRef.current) return;
    justLeftCodeViewRef.current = false;
    const rafId = window.requestAnimationFrame(() => {
      const widthPx = sidePanePanelElementRef.current?.getBoundingClientRect().width ?? 0;
      if (widthPx > 0 && widthPx < 310) {
        const next = resolveSidePaneExpandedSize();
        if (next) sidePanePanelRef.current?.resize(next);
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [isCodeView, isSidePaneOpen, resolveSidePaneExpandedSize, sidePanePanelElementRef, sidePanePanelRef, workspaceMainView]);
  // Bottom pane alignment (specs/side-pane-layout.md, "Bottom alignment"): Centre only keeps the pane in the
  // conversation column; a mode that spans more columns lays it over the bottom of the shell instead
  // (BottomPaneDock), and the in-column panel then stays collapsed.
  const bottomAlignment = useBottomAlignmentStore((state) => state.alignment);
  const bottomDockTargets = resolveBottomDockTargets(bottomAlignment, {
    sidebarVisible: isSidebarPanelVisible,
    sidePaneVisible: isSidePaneVisible,
    sidePaneDock: (codePresentation?.dock ?? preferredSidePaneDockForBottom),
    conversationHidden: isCodeOnly,
  });
  const {
    panelRef: terminalPanelRef,
    panelElementRef: terminalPanelElementRef,
    isVisible: isTerminalVisible,
  } = useAnimatedResizablePanel({
    open: isTerminalOpen && bottomDockTargets === null,
    expandedSize: "30%",
    rememberExpandedSize: true,
  });
  const workspaceSessionActionDisabled =
    Boolean(workspaceReadOnlyReason) || reloadSessionDisabled || reloadSessionPending;
  // when the file tree opens, the task list slides completely out of view; the sidebar's New Task The entrance is also unseen.
  // The top floating layer needs to be temporarily exposed New Task, After closing the document tree, continue to follow the side bar collection rules.
  const showTopOverlayNewTaskButton = !isSidebarVisible;
  const workspaceSidebarResizeLabel = intl.formatMessage({
    id: "workspaceSidebar.resizeSidebar",
  });

  useEffect(() => {
    conversationAutoCollapseStateRef.current = {
      handleToggleSidebar,
      handleToggleSidePane,
      isSidebarVisible,
      isSidePaneOpen,
      workspaceKey,
    };
  }, [handleToggleSidebar, handleToggleSidePane, isSidebarVisible, isSidePaneOpen, workspaceKey]);

  useEffect(() => {
    if (isSidebarVisible) {
      sidebarAutoCollapsedRef.current = false;
    }
  }, [isSidebarVisible]);

  useEffect(() => {
    // Any opening (the user's or the re-open rule's) ends an automatic collapse.
    if (isSidePaneOpen) {
      sidePaneAutoCollapsedRef.current = false;
    }
  }, [isSidePaneOpen]);

  useEffect(() => {
    // An automatic collapse belongs to the workspace whose pane it closed.
    sidePaneAutoCollapsedRef.current = false;
  }, [workspaceKey]);

  useEffect(() => {
    if (workspaceMainView !== "chat" || isCodeView) {
      return;
    }

    if (typeof window === "undefined") {
      return;
    }

    const readConversationWidthPx = () =>
      conversationPanelElementRef.current?.getBoundingClientRect().width ?? null;

    const applySidebarAutoCollapse = () => {
      const widthPx = readConversationWidthPx();
      if (widthPx === null) {
        return;
      }

      const {
        handleToggleSidebar: toggleSidebar,
        isSidebarVisible: latestIsSidebarVisible,
        workspaceKey: latestWorkspaceKey,
      } = conversationAutoCollapseStateRef.current;

      const action = resolveSidebarAutoCollapseAction({
        conversationWidthPx: widthPx,
        isSidebarVisible: latestIsSidebarVisible,
        sidebarAutoCollapsed: sidebarAutoCollapsedRef.current,
        sidebarWidthPx: workspaceSidebarPanelWidthPxRef.current,
        collapsedSidebarWidthPx,
        thresholdPx: CONVERSATION_AUTO_COLLAPSE_SIDEBAR_WIDTH_PX,
      });
      if (action === "collapse") {
        logger.info("[WorkspaceShellLayout] Conversation too narrow; auto-collapsing sidebar", {
          widthPx: Math.round(widthPx),
          thresholdPx: CONVERSATION_AUTO_COLLAPSE_SIDEBAR_WIDTH_PX,
          workspaceKey: latestWorkspaceKey,
        });
        toggleSidebar();
        sidebarAutoCollapsedRef.current = true;
      } else if (action === "expand") {
        logger.info(
          "[WorkspaceShellLayout] Window wide enough again; re-expanding auto-collapsed sidebar",
          {
            widthPx: Math.round(widthPx),
            workspaceKey: latestWorkspaceKey,
          },
        );
        sidebarAutoCollapsedRef.current = false;
        toggleSidebar();
      }
    };

    const runAutoCollapseForWindowResize = () => {
      const widthPx = readConversationWidthPx();
      if (widthPx === null) {
        return;
      }

      const {
        handleToggleSidePane: collapseSidePane,
        isSidePaneOpen: latestIsSidePaneOpen,
        workspaceKey: latestWorkspaceKey,
      } = conversationAutoCollapseStateRef.current;

      // When a window resize leaves the conversation too narrow beside the open side pane, the
      // sidebar yields first when that is enough; otherwise the pane closes and re-opens once the
      // window is wide enough again (specs/side-pane-layout.md, "Narrow windows").
      // Do not listen to the conversation element's ResizeObserver directly, avoiding feedback loops when manually toggling.
      const { isSidebarVisible: latestIsSidebarVisible } = conversationAutoCollapseStateRef.current;
      const sidePaneWidthPx = latestIsSidePaneOpen
        ? (sidePanePanelElementRef.current?.getBoundingClientRect().width ?? 0)
        : 0;
      const sidePaneAction = resolveSidePaneAutoCollapseAction({
        conversationWidthPx: widthPx,
        sidePaneWidthPx,
        isSidePaneOpen: latestIsSidePaneOpen,
        sidePaneAutoCollapsed: sidePaneAutoCollapsedRef.current,
        collapsedSidePaneRatio: sidePaneAutoCollapsedRatioRef.current,
        isSidebarVisible: latestIsSidebarVisible,
        sidebarFreedWidthPx: Math.max(
          0,
          workspaceSidebarPanelWidthPxRef.current - collapsedSidebarWidthPx,
        ),
        thresholdPx: CONVERSATION_AUTO_COLLAPSE_SIDE_PANE_WIDTH_PX,
      });
      if (sidePaneAction === "collapse-sidebar") {
        logger.info(
          "[WorkspaceShellLayout] Conversation too narrow beside the side pane; auto-collapsing sidebar",
          {
            widthPx: Math.round(widthPx),
            thresholdPx: CONVERSATION_AUTO_COLLAPSE_SIDE_PANE_WIDTH_PX,
            workspaceKey: latestWorkspaceKey,
          },
        );
        conversationAutoCollapseStateRef.current.handleToggleSidebar();
        sidebarAutoCollapsedRef.current = true;
        return;
      }
      if (sidePaneAction === "collapse-side-pane" || sidePaneAction === "reopen-side-pane") {
        const collapsing = sidePaneAction === "collapse-side-pane";
        logger.info(
          collapsing
            ? "[WorkspaceShellLayout] Conversation container too narrow; auto-collapsing side pane"
            : "[WorkspaceShellLayout] Window wide enough again; re-opening auto-collapsed side pane",
          {
            widthPx: Math.round(widthPx),
            thresholdPx: CONVERSATION_AUTO_COLLAPSE_SIDE_PANE_WIDTH_PX,
            workspaceKey: latestWorkspaceKey,
          },
        );
        if (collapsing) {
          sidePaneAutoCollapsedRatioRef.current =
            widthPx + sidePaneWidthPx > 0 ? sidePaneWidthPx / (widthPx + sidePaneWidthPx) : 0;
        }
        collapseSidePane();
        // Set after the toggle: the open-state effect clears the flag when the pane opens.
        sidePaneAutoCollapsedRef.current = collapsing;
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(applySidebarAutoCollapse);
        });
        return;
      }

      applySidebarAutoCollapse();
    };

    const handleWindowResize = () => {
      if (conversationAutoCollapseResizeTimerRef.current !== null) {
        window.clearTimeout(conversationAutoCollapseResizeTimerRef.current);
      }

      // Large Session resize trace Automatic collection of the side bar will trigger WorkspaceSidebar
      // and a lot of tooltip/menu The tree weight rendering; pull the window first to wait resize idle, Restore the original word.
      conversationAutoCollapseResizeTimerRef.current = window.setTimeout(() => {
        conversationAutoCollapseResizeTimerRef.current = null;
        runAutoCollapseForWindowResize();
      }, CONVERSATION_AUTO_COLLAPSE_RESIZE_IDLE_MS);
    };

    window.addEventListener("resize", handleWindowResize);

    return () => {
      if (conversationAutoCollapseResizeTimerRef.current !== null) {
        window.clearTimeout(conversationAutoCollapseResizeTimerRef.current);
        conversationAutoCollapseResizeTimerRef.current = null;
      }
      window.removeEventListener("resize", handleWindowResize);
    };
  }, [collapsedSidebarWidthPx, isCodeView, sidePanePanelElementRef, workspaceMainView]);

  useEffect(() => {
    workspaceSidebarPanelWidthPxRef.current = workspaceSidebarPanelWidthPx;
  }, [workspaceSidebarPanelWidthPx]);

  const applyWorkspaceSidebarWidthDuringDrag = useCallback(
    (nextWidthPx: number) => {
      workspaceSidebarPanelWidthPxRef.current = nextWidthPx;
      const shellElement = workspaceShellRef.current;
      if (!shellElement) {
        return;
      }

      // Large Session trace Showing each side bar when pulling pointermove All of setState,
      // will give WorkspaceShellLayout, WorkspaceSidebar and ChatView The tree repeats render.
      // The width in the drag is just instantly layout value, directly written CSS Variable: Re-signed when released React state.
      shellElement.style.setProperty(
        WORKSPACE_SIDEBAR_PANEL_WIDTH_CSS_VAR,
        `${isSidebarPanelVisible ? nextWidthPx : collapsedSidebarWidthPx}px`,
      );
      shellElement.style.setProperty(WORKSPACE_SIDEBAR_WIDTH_CSS_VAR, `${nextWidthPx}px`);
    },
    [collapsedSidebarWidthPx, isSidebarPanelVisible],
  );

  useEffect(() => {
    if (readStoredWorkspaceSidebarWidthPx() !== null) {
      return;
    }

    const legacyRatio = readLegacyWorkspaceSidebarWidthRatio();
    const shellElement = workspaceShellRef.current;
    if (legacyRatio === null || !shellElement) {
      return;
    }

    const containerWidthPx = shellElement.getBoundingClientRect().width;
    if (!Number.isFinite(containerWidthPx) || containerWidthPx <= 0) {
      return;
    }

    // The external workspace shell no longer used react-resizable-panels,
    // The old version is permanent sidebar/content After the transfer of the pixels width,
    // The ordinary window resize No more trigger RRP layout store, At the same time, the user retains the side bar width.
    const migratedWidthPx = clampWorkspaceSidebarWidth(
      containerWidthPx * legacyRatio,
      containerWidthPx,
    );
    workspaceSidebarPanelWidthPxRef.current = migratedWidthPx;
    setWorkspaceSidebarPanelWidthPx(migratedWidthPx);
    persistWorkspaceSidebarWidthPx(migratedWidthPx);
  }, []);

  const applyWorkspaceSidebarWidth = useCallback(
    (nextWidthPx: number, options: { persist: boolean }) => {
      const containerWidthPx = workspaceShellRef.current?.getBoundingClientRect().width;
      const resolvedWidthPx = clampWorkspaceSidebarWidth(nextWidthPx, containerWidthPx);
      workspaceSidebarPanelWidthPxRef.current = resolvedWidthPx;
      setWorkspaceSidebarPanelWidthPx((currentWidthPx) =>
        currentWidthPx === resolvedWidthPx ? currentWidthPx : resolvedWidthPx,
      );
      if (options.persist) {
        persistWorkspaceSidebarWidthPx(resolvedWidthPx);
      }
      return resolvedWidthPx;
    },
    [],
  );

  const handleWorkspaceSidebarResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!isSidebarPanelVisible || (event.pointerType === "mouse" && event.button !== 0)) {
        return;
      }

      const shellElement = workspaceShellRef.current;
      if (!shellElement) {
        return;
      }

      const containerWidthPx = shellElement.getBoundingClientRect().width;
      workspaceSidebarResizeSessionRef.current = {
        containerWidthPx,
        pointerId: event.pointerId,
        startWidthPx: workspaceSidebarPanelWidthPxRef.current,
        startX: event.clientX,
      };
      setWorkspaceSidebarResizeActive({
        active: true,
        panelElement: workspaceSidebarPanelElementRef.current,
        shellElement,
      });
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
    },
    [isSidebarPanelVisible],
  );

  const handleWorkspaceSidebarResizeMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const resizeSession = workspaceSidebarResizeSessionRef.current;
      if (!resizeSession || resizeSession.pointerId !== event.pointerId) {
        return;
      }

      event.preventDefault();
      const nextWidthPx = clampWorkspaceSidebarWidth(
        resizeSession.startWidthPx + event.clientX - resizeSession.startX,
        resizeSession.containerWidthPx,
      );
      applyWorkspaceSidebarWidthDuringDrag(nextWidthPx);
      event.currentTarget.setAttribute("aria-valuenow", String(Math.round(nextWidthPx)));
    },
    [applyWorkspaceSidebarWidthDuringDrag],
  );

  const finishWorkspaceSidebarResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, cancelled = false) => {
      const resizeSession = workspaceSidebarResizeSessionRef.current;
      if (!resizeSession || resizeSession.pointerId !== event.pointerId) {
        return;
      }

      workspaceSidebarResizeSessionRef.current = null;
      setWorkspaceSidebarResizeActive({
        active: false,
        panelElement: workspaceSidebarPanelElementRef.current,
        shellElement: workspaceShellRef.current,
      });
      setWorkspaceSidebarPanelWidthPx((currentWidthPx) => {
        const finalWidthPx = workspaceSidebarPanelWidthPxRef.current;
        return currentWidthPx === finalWidthPx ? currentWidthPx : finalWidthPx;
      });
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      if (!cancelled) {
        persistWorkspaceSidebarWidthPx(workspaceSidebarPanelWidthPxRef.current);
      }
    },
    [],
  );

  const handleWorkspaceSidebarResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!isSidebarPanelVisible) {
        return;
      }

      const containerWidthPx = workspaceShellRef.current?.getBoundingClientRect().width;
      const maxWidthPx =
        containerWidthPx && containerWidthPx > 0
          ? containerWidthPx * WORKSPACE_SIDEBAR_MAX_WIDTH_RATIO
          : workspaceSidebarPanelWidthPxRef.current;
      let nextWidthPx: number | null = null;

      if (event.key === "ArrowLeft") {
        nextWidthPx =
          workspaceSidebarPanelWidthPxRef.current - WORKSPACE_SIDEBAR_RESIZE_KEYBOARD_STEP_PX;
      } else if (event.key === "ArrowRight") {
        nextWidthPx =
          workspaceSidebarPanelWidthPxRef.current + WORKSPACE_SIDEBAR_RESIZE_KEYBOARD_STEP_PX;
      } else if (event.key === "Home") {
        nextWidthPx = WORKSPACE_SIDEBAR_MIN_WIDTH_PX;
      } else if (event.key === "End") {
        nextWidthPx = maxWidthPx;
      }

      if (nextWidthPx === null) {
        return;
      }

      event.preventDefault();
      applyWorkspaceSidebarWidth(nextWidthPx, { persist: true });
    },
    [applyWorkspaceSidebarWidth, isSidebarPanelVisible],
  );

  useEffect(() => {
    return () => {
      setWorkspaceSidebarResizeActive({
        active: false,
        panelElement: workspaceSidebarPanelElementRef.current,
        shellElement: workspaceShellRef.current,
      });
    };
  }, []);

  const activeSearchResultHighlightRequest = useMemo(() => {
    if (!searchResultHighlightRequest || searchResultHighlightRequest.taskId !== activeTaskId) {
      return null;
    }

    const activeWorkspaceKey = buildTaskWorkspaceKey(workspaceAbsPath, workspaceIdentity);
    const requestWorkspaceKey = buildTaskWorkspaceKey(
      searchResultHighlightRequest.workspacePath,
      searchResultHighlightRequest.workspaceIdentity,
    );
    return activeWorkspaceKey === requestWorkspaceKey ? searchResultHighlightRequest : null;
  }, [activeTaskId, searchResultHighlightRequest, workspaceAbsPath, workspaceIdentity]);
  const renderChatFindDialog = () => <TaskFindDialog {...taskFindDialogProps} placement="chat" />;
  const gitDirtyFileCount = useMemo(() => {
    // Key business logic: a file may appear in both staged and unstaged datasets.
    // getGitDirtyFileCount deduplicates by path so dirty file counts are calculated consistently.
    return getGitDirtyFileCount(gitState.datasets);
  }, [gitState.datasets.staged, gitState.datasets.unstaged]);
  const workspaceRemoteTarget = useMemo(
    () =>
      workspaceTabs.find(
        (tab) =>
          tab.workspacePath === workspaceAbsPath &&
          (!workspaceIdentity || tab.workspaceIdentity === workspaceIdentity),
      )?.remoteTarget,
    [workspaceAbsPath, workspaceIdentity, workspaceTabs],
  );
  const workspaceLocalPathForRemoteMcpSync = useMemo(
    () =>
      workspaceTabs.find(
        (tab) =>
          tab.workspacePath === workspaceAbsPath &&
          (!workspaceIdentity || tab.workspaceIdentity === workspaceIdentity),
      )?.localWorkspacePath,
    [workspaceAbsPath, workspaceIdentity, workspaceTabs],
  );
  const workspaceShellSplitStyle = useMemo(
    () =>
      ({
        "--workspace-sidebar-panel-width": `${
          isSidebarPanelVisible ? workspaceSidebarPanelWidthPx : collapsedSidebarWidthPx
        }px`,
        "--workspace-sidebar-width": `${workspaceSidebarPanelWidthPx}px`,
        "--workspace-panel-radius": "0px",
      }) as CSSProperties,
    [collapsedSidebarWidthPx, isSidebarPanelVisible, workspaceSidebarPanelWidthPx],
  );
  const activePreviewPath = useMemo(() => {
    const activeSidePaneTab =
      sidePaneState?.tabs.find((tab) => tab.id === sidePaneState.activeTabId) ?? null;
    return activeSidePaneTab?.type === "code-viewer"
      ? (activeSidePaneTab.source.path ?? null)
      : null;
  }, [sidePaneState]);
  const findFileLinkOwnerWorkspace = useCallback(
    (
      targetPath: string,
      targetWorkspaceIdentity?: string,
      targetWorkspaceRemoteSessionId?: string,
    ) => {
      const matches = workspaceTabs.filter(
        (tab) =>
          isWorkspaceFilePathInside(tab.workspacePath, targetPath) &&
          (!targetWorkspaceIdentity || tab.workspaceIdentity === targetWorkspaceIdentity) &&
          (!targetWorkspaceRemoteSessionId ||
            tab.remoteSessionId === targetWorkspaceRemoteSessionId),
      );
      if (matches.length === 0) {
        return null;
      }
      return (
        matches.sort((left, right) => {
          const leftActive = left.workspaceIdentity === workspaceIdentity ? 1 : 0;
          const rightActive = right.workspaceIdentity === workspaceIdentity ? 1 : 0;
          if (leftActive !== rightActive) {
            return rightActive - leftActive;
          }
          return right.workspacePath.length - left.workspacePath.length;
        })[0] ?? null
      );
    },
    [workspaceIdentity, workspaceTabs],
  );
  const openFileTreeRequest = useCallback((request: Omit<SidebarFileTreeOpenRequest, "id">) => {
    fileTreeOpenRequestIdRef.current += 1;
    setFileTreeOpenRequest({
      id: fileTreeOpenRequestIdRef.current,
      ...request,
    });
  }, []);
  // App control (specs/app-control-tools.md): the agent's "files" pane for this workspace.
  useEffect(
    () =>
      addAppControlSurfaceListener("files", (request) => {
        if (request.workspaceKey !== workspaceKey) return false;
        openFileTreeRequest({
          target: {
            workspacePath: workspaceAbsPath,
            workspaceName: getPathLeaf(workspaceAbsPath),
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            ...(workspaceRemoteSessionId ? { workspaceRemoteSessionId } : {}),
          },
        });
        return true;
      }),
    [
      openFileTreeRequest,
      workspaceAbsPath,
      workspaceIdentity,
      workspaceKey,
      workspaceRemoteSessionId,
    ],
  );
  const showChatMainView = useCallback(() => {
    onCodePresentationChange(null);
    openFileTreeRequest({ target: null });
    onWorkspaceMainViewChange("chat");
  }, [onCodePresentationChange, onWorkspaceMainViewChange, openFileTreeRequest]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onHandoff = (event: Event) => {
      const detail = (
        event as CustomEvent<ComposerModelHandoffRequest | ComposerThoughtHandoffRequest>
      ).detail;
      if (detail?.workspaceKey === workspaceKey) {
        showChatMainView();
      }
    };
    window.addEventListener(COMPOSER_MODEL_HANDOFF_EVENT, onHandoff);
    window.addEventListener(COMPOSER_THOUGHT_HANDOFF_EVENT, onHandoff);
    return () => {
      window.removeEventListener(COMPOSER_MODEL_HANDOFF_EVENT, onHandoff);
      window.removeEventListener(COMPOSER_THOUGHT_HANDOFF_EVENT, onHandoff);
    };
  }, [showChatMainView, workspaceKey]);
  const handleOpenWorkspaceFiles = useCallback(() => {
    if (workspaceReadOnlyReason) return;
    if (!isSidebarVisible) handleToggleSidebar();
    openFileTreeRequest({
      target: {
        workspacePath: workspaceAbsPath,
        workspaceName: projectName,
        workspaceIdentity,
        workspaceRemoteSessionId,
      },
    });
  }, [
    handleToggleSidebar,
    isSidebarVisible,
    openFileTreeRequest,
    projectName,
    workspaceAbsPath,
    workspaceIdentity,
    workspaceReadOnlyReason,
    workspaceRemoteSessionId,
  ]);
  const handleShowCodeWorkspace = useCallback(() => {
    if (workspaceReadOnlyReason) return;
    onCodePresentationChange(
      createCodePresentation(workspaceKey, sidePaneOwnerId, sidePaneTaskId),
    );
    onWorkspaceMainViewChange("chat");
    handleOpenWorkspaceFiles();
    const files = getVisibleSidePaneTabs(sidePaneState?.tabs ?? [], {
      workspaceKey,
      ownerTaskId: sidePaneOwnerId,
    }).filter((tab) => tab.type === "code-viewer" && tab.source.type === "file");
    const file = files.find((tab) => tab.id === sidePaneState?.activeTabId) ?? files.at(-1);
    if (file) handleActivateSidePaneTab(file.id);
  }, [
    handleActivateSidePaneTab,
    handleOpenWorkspaceFiles,
    onWorkspaceMainViewChange,
    onCodePresentationChange,
    sidePaneOwnerId,
    sidePaneTaskId,
    sidePaneState,
    workspaceKey,
    workspaceReadOnlyReason,
  ]);
  // specs/agent-manager.md: the sidebar entry opens the view, or focuses its list when shown.
  const handleOpenAgentManager = useCallback(() => {
    if (workspaceMainView === "agent-manager") requestAgentManagerFocus();
    else onWorkspaceMainViewChange("agent-manager");
  }, [onWorkspaceMainViewChange, workspaceMainView]);
  const handleCloseAgentManager = showChatMainView;
  // Studio (specs/studio.md): the View menu, the palette and ⌘⇧S open the view.
  const handleOpenStudio = useCallback(() => onWorkspaceMainViewChange("studio"), [onWorkspaceMainViewChange]);
  const handleOpenParityLedger = useCallback(() => onWorkspaceMainViewChange("parity-ledger"), [onWorkspaceMainViewChange]);
  // Models destination (specs/feature-discoverability.md): downloads, fit checks and providers
  // live on the Settings models surface; deep-link its Local models section like Train tools do.
  const handleOpenModels = useCallback(() => {
    setPendingSettingsSection("localModels");
    tabStoreApi.getState().openSettingsTab();
  }, []);
  // Studio's "Check or compare models" opens Settings → Compare models with its two chosen models.
  const handleOpenModelComparisons = useCallback(() => {
    setPendingSettingsSectionIntent("modelComparisons");
    tabStoreApi.getState().openSettingsTab();
  }, []);
  // Until Studio hosts every step itself, a step it cannot do opens Models → Training & lab → Train.
  const handleOpenTrainTools = useCallback(() => {
    requestModelLibraryTab("train");
    setPendingSettingsSection("modelLab");
    tabStoreApi.getState().openSettingsTab();
  }, []);
  // Work chat (specs/bot-rooms.md): the sidebar section opens the view, optionally at a channel.
  const [workChatRequest, setWorkChatRequest] = useState<{ roomId: string | null; nonce: number }>({
    roomId: null,
    nonce: 0,
  });
  const handleOpenWorkChat = useCallback(
    (roomId?: string) => {
      if (roomId) setWorkChatRequest((current) => ({ roomId, nonce: current.nonce + 1 }));
      onWorkspaceMainViewChange("work-chat");
    },
    [onWorkspaceMainViewChange],
  );
  const [councilOpen, setCouncilOpen] = useState<{ version: number; draft?: CouncilDraft }>({ version: 0 });
  const handleOpenCouncil = useCallback(() => onWorkspaceMainViewChange("council"), [onWorkspaceMainViewChange]);
  useEffect(() => {
    if (!isDesktop) return;
    return onNewCouncilRequested((draft) => {
      setCouncilOpen(({ version }) => ({ version: version + 1, draft }));
      handleOpenCouncil();
    });
  }, [handleOpenCouncil, isDesktop]);
  useEffect(() => {
    if (workspaceMainView !== "council") {
      setCouncilOpen((current) => current.draft ? { version: current.version } : current);
    }
  }, [workspaceMainView]);
  // Rooms (specs/model-rooms.md): the sidebar entry opens the view; New room… also opens the setup sheet.
  // The Agent Office and the Tools landing's Debate room action (specs/agent-office.md) use the
  // same path, optionally selecting one room.
  const handleOpenRooms = useCallback(
    (options?: { create?: boolean; preset?: RoomPresetId; roomId?: string }) => {
      if (options?.create) requestNewRoom(options.preset ? { preset: options.preset } : undefined);
      if (options?.roomId) requestOpenRoom(options.roomId);
      onWorkspaceMainViewChange("rooms");
    },
    [onWorkspaceMainViewChange],
  );
  const primaryNavigationBack =
    workspaceMainView === "plugin-store" ? handleManageInstalledPlugins : handleTaskNavBack;
  const canPrimaryNavigationBack = workspaceMainView === "plugin-store" || canTaskNavBack;
  const handleCreateTaskInChat = useCallback(
    (request?: Parameters<typeof onCreateTask>[0]) => {
      // workspaceReadOnlyReason It is determined by activity workspace; when request The clear belt targetWorkspace when
      // The objective is other than his project (the workflow has been saved through the project launched),
      // Activity workspace The only reading is not applicable, the true guardian is root Action to target of isWorkspaceReadOnly.
      const hasTargetWorkspace =
        typeof request === "object" && request !== null && Boolean(request.targetWorkspace);
      if (!hasTargetWorkspace && workspaceReadOnlyReason) {
        return;
      }
      showChatMainView();
      onCreateTask(request);
    },
    [onCreateTask, showChatMainView, workspaceReadOnlyReason],
  );
  const shellWorkbenchBinding = useMemo<WorkbenchSessionBinding | null>(
    () =>
      activeTaskId
        ? {
            workspaceScope: {
              workspacePath: workspaceAbsPath,
              ...(workspaceIdentity?.trim() ? { workspaceIdentity } : {}),
              ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
            },
            sessionId: activeTaskId,
          }
        : null,
    [activeTaskId, workspaceAbsPath, workspaceIdentity, workspaceRemoteSessionId],
  );
  const handleCreateAutomationInChat = useCallback(
    (prompt: string, targetWorkspace?: { workspacePath: string; workspaceIdentity?: string }) => {
      // with target Time to jump through activity workspace read-only check, pass handleCreateTaskInChat / root Moving in
      // target The school; no target The shape is constant.
      if (!targetWorkspace && workspaceReadOnlyReason) return;
      handleCreateTaskInChat({
        initialPrompt: prompt,
        ...(targetWorkspace ? { targetWorkspace } : {}),
      });
    },
    [handleCreateTaskInChat, workspaceReadOnlyReason],
  );
  // Workflow runs launched directly from the workflow center dispatch startSavedWorkflow
  // commands directly rather than synthesizing prompt text. Here we switch the session to the foreground upon acceptance.
  const handleSelectTaskInChat = useCallback(
    (
      targetWorkspacePath: string,
      taskId: string,
      targetWorkspaceIdentity?: string,
      targetRemoteSessionId?: string,
      expectedUnreadAt?: number,
      preserveCode = false,
    ) => {
      {
        const workspaceResult = ensureTaskNavigationWorkspace({
          workspacePath: targetWorkspacePath,
          workspaceIdentity: targetWorkspaceIdentity,
          activateTabByPath: tabStoreApi.getState().activateTabByPath,
          addLocalWorkspaceTab: (workspacePath) => {
            tabStoreApi.getState().addTab(workspacePath);
          },
        });
        if (!workspaceResult.accepted) {
          logger.warn(
            "[automations] Run historical targets from a distance workspace Not connected, keep the current page",
            {
              sessionId: taskId,
              workspaceIdentity: targetWorkspaceIdentity,
              workspacePath: targetWorkspacePath,
            },
          );
          toast(intl.formatMessage({ id: "automations.runs.openSessionFailed" }));
          return;
        }
        if (workspaceResult.openedLocalTab) {
          logger.info("[automations] Cascade local for running history session workspace tab", {
            sessionId: taskId,
            workspacePath: targetWorkspacePath,
          });
        }
        const resolvedRemoteSessionId =
          targetRemoteSessionId ??
          workspaceTabs.find(
            (tab) =>
              (tab.workspaceIdentity?.trim() || tab.workspacePath) ===
              (targetWorkspaceIdentity?.trim() || targetWorkspacePath),
          )?.remoteSessionId;
        const target: V4SplitPaneSessionTarget = {
          workspacePath: targetWorkspacePath,
          ...(targetWorkspaceIdentity?.trim()
            ? { workspaceIdentity: targetWorkspaceIdentity }
            : {}),
          ...(resolvedRemoteSessionId ? { remoteSessionId: resolvedRemoteSessionId } : {}),
          sessionId: taskId,
        };
        selectWorkbenchSession(shellWorkbenchBinding, target);
      }
      // Only the goal workspace It is activated or completed after successfully closed Automations, When avoiding failure looks like jumping success.
      const retainedCode = preserveCode
        ? revealCodePresentationChat(codePresentation, targetWorkspaceIdentity?.trim() || targetWorkspacePath)
        : null;
      if (retainedCode) {
        onCodePresentationChange(retainedCode);
        // Return the navigator to tasks without touching editor tabs or their owner.
        openFileTreeRequest({ target: null });
      } else showChatMainView();
      if (typeof expectedUnreadAt === "number") {
        handleSelectTask(targetWorkspacePath, taskId, targetWorkspaceIdentity, expectedUnreadAt);
      } else {
        handleSelectTask(targetWorkspacePath, taskId, targetWorkspaceIdentity);
      }
    },
    [codePresentation, handleSelectTask, intl, onCodePresentationChange, openFileTreeRequest, shellWorkbenchBinding, showChatMainView, tabStoreApi, workspaceTabs],
  );
  const handleSelectSidebarTask = useCallback(
    (...args: Parameters<typeof handleSelectTaskInChat>) =>
      handleSelectTaskInChat(args[0], args[1], args[2], args[3], args[4], true),
    [handleSelectTaskInChat],
  );
  // The center starts directly accepted Cut to the new session run The card is at the top): Repeat running the history of the navigation,
  // target Project coordinates belonging to the permanent workflow (unchanged) 7), remoteSessionId Deciding to connect endpoint.
  const handleNavigateToLaunchedRun = useCallback(
    (target: SavedWorkflowLaunchTarget, sessionId: string) => {
      handleSelectTaskInChat(
        target.workspacePath,
        sessionId,
        target.workspaceIdentity,
        target.remoteSessionId,
      );
    },
    [handleSelectTaskInChat],
  );
  // Open workflow run from history: activate the originating session and open the run detail side pane.
  const handleOpenSavedWorkflowRun = useCallback(
    (params: SavedWorkflowsOpenRunParams) => {
      // The workflow center is cross-workspace: open the instance in its originating workspace.
      // Fall back to active workspace only if unspecified.
      const targetWorkspacePath = params.workspacePath || workspaceAbsPath;
      const targetWorkspaceIdentity =
        params.workspaceIdentity ?? (workspaceIdentity?.trim() ? workspaceIdentity : undefined);
      // Resolve remoteSessionId from existing workspace tabs if available.
      const targetRemoteSessionId = workspaceTabs.find(
        (tab) =>
          tab.workspacePath === targetWorkspacePath &&
          (!targetWorkspaceIdentity || tab.workspaceIdentity === targetWorkspaceIdentity),
      )?.remoteSessionId;
      handleSelectTaskInChat(
        targetWorkspacePath,
        params.sessionId,
        targetWorkspaceIdentity,
        targetRemoteSessionId,
      );
      handleOpenWorkflowRun({
        workspacePath: targetWorkspacePath,
        ...(targetWorkspaceIdentity ? { workspaceIdentity: targetWorkspaceIdentity } : {}),
        ...(targetRemoteSessionId ? { remoteSessionId: targetRemoteSessionId } : {}),
        parentSessionId: params.sessionId,
        toolCallId: params.toolCallId,
        runId: params.runId,
        workflowName: params.workflowName,
      });
    },
    [
      handleOpenWorkflowRun,
      handleSelectTaskInChat,
      workspaceAbsPath,
      workspaceIdentity,
      workspaceTabs,
    ],
  );
  // Side bar operating line: with composer The Label
  // The same jump — select session before opening run pane. No toolCallId
  // of run (not to be) only to select the meeting.
  const handleOpenSidebarWorkflowRun = useCallback(
    (target: WorkflowRunOpenTarget) => {
      if (target.run.toolCallId === undefined) {
        const targetRemoteSessionId = workspaceTabs.find(
          (tab) =>
            tab.workspacePath === target.workspacePath &&
            (!target.workspaceIdentity || tab.workspaceIdentity === target.workspaceIdentity),
        )?.remoteSessionId;
        handleSelectTaskInChat(
          target.workspacePath,
          target.sessionId,
          target.workspaceIdentity,
          targetRemoteSessionId,
        );
        return;
      }
      handleOpenSavedWorkflowRun({
        sessionId: target.sessionId,
        runId: target.run.runId,
        toolCallId: target.run.toolCallId,
        workflowName: target.run.name ?? "",
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      });
    },
    [handleOpenSavedWorkflowRun, handleSelectTaskInChat, workspaceTabs],
  );
  // Open artifact from workflow center: activates the session and opens the workflow artifact tab.
  const handleOpenSavedWorkflowArtifact = useCallback(
    (params: SavedWorkflowsOpenArtifactParams) => {
      const targetWorkspacePath = params.workspacePath || workspaceAbsPath;
      const targetWorkspaceIdentity =
        params.workspaceIdentity ?? (workspaceIdentity?.trim() ? workspaceIdentity : undefined);
      const targetRemoteSessionId = workspaceTabs.find(
        (tab) =>
          tab.workspacePath === targetWorkspacePath &&
          (!targetWorkspaceIdentity || tab.workspaceIdentity === targetWorkspaceIdentity),
      )?.remoteSessionId;
      handleSelectTaskInChat(
        targetWorkspacePath,
        params.sessionId,
        targetWorkspaceIdentity,
        targetRemoteSessionId,
      );
      handleOpenWorkflowArtifact({
        workspacePath: targetWorkspacePath,
        ...(targetWorkspaceIdentity ? { workspaceIdentity: targetWorkspaceIdentity } : {}),
        ...(targetRemoteSessionId ? { remoteSessionId: targetRemoteSessionId } : {}),
        parentSessionId: params.sessionId,
        runId: params.runId,
        artifactId: params.artifactId,
        ...(params.title === undefined ? {} : { title: params.title }),
        // The center chip The baggage is received contentType (html The product is based on it directly opens the browser tab); `sourcePath`
        // No cargo, by `handleOpenWorkflowArtifact` check yourself journal to add.
        ...(params.contentType === undefined ? {} : { contentType: params.contentType }),
      });
    },
    [
      handleOpenWorkflowArtifact,
      handleSelectTaskInChat,
      workspaceAbsPath,
      workspaceIdentity,
      workspaceTabs,
    ],
  );
  const handlePaneActiveSessionChange = useCallback(
    (
      scope: {
        workspacePath: string;
        workspaceIdentity?: string;
        remoteSessionId?: string;
      },
      sessionId: string,
    ) => {
      // Composer autofocus synchronizes the chat owner; it does not request Chat-only layout.
      handleSelectTaskInChat(
        scope.workspacePath,
        sessionId,
        scope.workspaceIdentity,
        scope.remoteSessionId,
        undefined,
        true,
      );
    },
    [handleSelectTaskInChat],
  );

  const handleCouncilSendToChat = useCallback((markdown: string, target: CouncilWorkspaceRef, origin?: ComparisonOrigin) => {
    const workspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
    if (origin && origin.workspaceKey === workspaceKey) {
      stageComposerAppendForNavigation({ workspaceKey, targetSessionId: origin.sessionId, markdown });
      handleSelectTaskInChat(target.workspacePath, origin.sessionId, target.workspaceIdentity);
      return;
    }
    handleCreateTaskInChat({ initialPrompt: markdown, targetWorkspace: target });
  }, [handleCreateTaskInChat, handleSelectTaskInChat]);

  const canOpenSessionInSplitPane = useCallback(
    (target: V4SplitPaneSessionTarget) => {
      return canPlaceWorkbenchSessionInSplit(shellWorkbenchBinding, target, {
        mode: "context-menu",
        side: "right",
      });
    },
    [shellWorkbenchBinding],
  );
  const handleOpenSessionInSplitPane = useCallback(
    (target: V4SplitPaneSessionTarget) => {
      showChatMainView();
      const shouldSelectTarget = placeWorkbenchSessionInSplit(shellWorkbenchBinding, target, {
        mode: "context-menu",
        side: "right",
      });
      if (shouldSelectTarget) {
        handleSelectTask(target.workspacePath, target.sessionId, target.workspaceIdentity);
      }
    },
    [handleSelectTask, shellWorkbenchBinding, showChatMainView],
  );
  const handleStartDraftInWorkspaceInChat = useCallback(
    (
      targetWorkspacePath: string,
      targetWorkspaceIdentity?: string,
      targetWorkspacePurpose?: import("@orvlet/shared").WorkspacePurpose,
      createSource?: import("@orvlet/shared").SessionCreateSource,
    ) => {
      showChatMainView();
      handleStartDraftInWorkspace(
        targetWorkspacePath,
        targetWorkspaceIdentity,
        targetWorkspacePurpose,
        createSource,
      );
    },
    [handleStartDraftInWorkspace, showChatMainView],
  );
  const handleCreateProjectDraft = useCallback(
    (path: string, identity?: string) =>
      handleStartDraftInWorkspaceInChat(path, identity, undefined, "project"),
    [handleStartDraftInWorkspaceInChat],
  );
  const activeWorkspacePurpose =
    workspaceTabs.find(
      (tab) =>
        tab.workspacePath === workspaceAbsPath &&
        (!workspaceIdentity || tab.workspaceIdentity === workspaceIdentity),
    )?.workspacePurpose ?? "project";
  const handleSelectConversationWorkspace = useCallback(async () => {
    if (!onResolveConversationWorkspace) {
      return;
    }
    let targetWorkspacePath: string;
    try {
      targetWorkspacePath = await onResolveConversationWorkspace();
    } catch (error) {
      logger.error("[WorkspaceShellLayout] Change the dialogue workspace failed", {
        error,
      });
      return;
    }
    if ((workspaceIdentity?.trim() || workspaceAbsPath) !== targetWorkspacePath) {
      requestV4ComposerDraftWorkspaceTransfer({
        sourceWorkspacePath: workspaceAbsPath,
        sourceWorkspaceIdentity: workspaceIdentity,
        targetWorkspacePath,
      });
    }
    handleStartDraftInWorkspaceInChat(targetWorkspacePath, undefined, "conversation");
  }, [
    handleStartDraftInWorkspaceInChat,
    onResolveConversationWorkspace,
    workspaceAbsPath,
    workspaceIdentity,
  ]);
  const handleSelectComposerPlugin = useCallback(
    (mention: ComposerMentionPrefill) => {
      if (activeTaskId) {
        const accepted = requestTaskWorkbenchAction(
          "prepare-plugin",
          {
            sessionId: activeTaskId,
            workspacePath: workspaceAbsPath,
            workspaceIdentity,
            remoteSessionId: workspaceRemoteSessionId,
          },
          mention,
        );
        if (!accepted) toast("Open this chat's composer before adding a plugin.");
        return;
      }
      useOrvletSessionStore
        .getState()
        .requestComposerTextInsert(
          workspaceAbsPath,
          mention.markdown,
          workspaceIdentity,
          mention,
          "prepend-if-missing",
        );
    },
    [activeTaskId, workspaceAbsPath, workspaceIdentity, workspaceRemoteSessionId],
  );
  // v4 pane Life cycle reversal (stable reference, for memo Friendly pane Consumption of hosts:
  // createSession/fork After access there is both a choice of route; remove the session after return draft.
  const handleV4SessionCreated = useCallback(
    (sessionId: string) => {
      handleSelectTask(workspaceAbsPath, sessionId, workspaceIdentity);
    },
    [handleSelectTask, workspaceAbsPath, workspaceIdentity],
  );
  // The draft composer contextHeader: workspace Change the menu +
  // Git Switches with the old ChatView The empty contextHeaderContent Capacity of Shell
  // (workspaceTabs / the remote-connection callback) completes here, pane Only receiving ReactNode.
  // onSelectWorkspace Compatible with the old version: Cut to the goal workspace The new draft.
  const draftComposerHeader = useMemo(
    () => (
      <>
        <ChatEmptyWorkspacePreviewMenu
          workspacePath={workspaceAbsPath}
          workspaceIdentity={workspaceIdentity}
          workspaceTabs={workspaceTabs}
          onSelectWorkspace={(workspaceTab) =>
            handleStartDraftInWorkspaceInChat(
              workspaceTab.workspacePath,
              workspaceTab.workspaceIdentity,
              workspaceTab.workspacePurpose,
            )
          }
          onSelectConversationWorkspace={handleSelectConversationWorkspace}
          onOpenFolder={onOpenFolderFromWorkspaceMenu}
          allowOpenWorkspace={allowOpenWorkspace}
          allowRemoteWorkspace={allowRemoteWorkspace}
          remoteWorkspaceSessions={remoteWorkspaceSessions}
          onConnectRemote={onConnectRemote}
          onSelectRemoteProject={onSelectRemoteProject}
          onCancelRemoteProject={onCancelRemoteProject}
        />
        {isOfficeMode ? (
          <WorkspacePluginPreview
            onOpen={handleOpenPluginStore}
            onSelectPlugin={handleSelectComposerPlugin}
            workspacePath={workspaceAbsPath}
            workspaceIdentity={workspaceIdentity}
            remoteSessionId={workspaceRemoteSessionId ?? undefined}
          />
        ) : !isOfficeMode && activeWorkspacePurpose === "project" ? (
          <GitBranchSwitcher
            workspacePath={workspaceAbsPath}
            workspaceIdentity={workspaceIdentity}
            gitSummary={gitState.summary}
            dirtyFileCount={gitDirtyFileCount}
            onRefreshGit={handleRefreshGit}
            className="px-0 pt-0"
            popoverClassName="w-72"
            branchListClassName="max-h-48"
            // Enter the box area at the bottom, Radix A collision avoidance will turn the branch menu to the bottom.
            // Here lock upper out, avoid the menu covering the entrance area and keep the operating direction stable.
            avoidPopoverCollisions={false}
          />
        ) : null}
      </>
    ),
    [
      isOfficeMode,
      workspaceRemoteSessionId,
      handleOpenPluginStore,
      handleSelectComposerPlugin,
      allowOpenWorkspace,
      allowRemoteWorkspace,
      activeWorkspacePurpose,
      gitDirtyFileCount,
      gitState.summary,
      handleRefreshGit,
      handleSelectConversationWorkspace,
      handleStartDraftInWorkspaceInChat,
      onCancelRemoteProject,
      onConnectRemote,
      onOpenFolderFromWorkspaceMenu,
      onSelectRemoteProject,
      remoteWorkspaceSessions,
      workspaceAbsPath,
      workspaceIdentity,
      workspaceTabs,
    ],
  );
  const draftComposerFooter = useMemo(
    () => (
      <>
        <ComposerOneTimeTips />
        {!isOfficeMode && activeWorkspacePurpose === "project" ? (
          <ProjectPromptSuggestions
            workspacePath={workspaceAbsPath}
            workspaceIdentity={workspaceIdentity}
            uncommittedChanges={gitDirtyFileCount}
            onPick={(text) =>
              useOrvletSessionStore
                .getState()
                .requestComposerTextInsert(
                  workspaceAbsPath,
                  text,
                  workspaceIdentity,
                  undefined,
                  "replace",
                )
            }
          />
        ) : null}
      </>
    ),
    [isOfficeMode, activeWorkspacePurpose, workspaceAbsPath, workspaceIdentity, gitDirtyFileCount],
  );
  const handleV4SessionDeleted = useCallback(() => {
    if (activeTaskId) {
      for (const tab of sidePaneState?.tabs ?? []) {
        if (tab.type === "selection-side-chat" && tab.parentSessionId === activeTaskId) {
          handleCloseSidePaneTab(tab.id);
        }
      }
    }
    handleStartDraftInWorkspaceInChat(workspaceAbsPath, workspaceIdentity);
  }, [
    activeTaskId,
    handleCloseSidePaneTab,
    handleStartDraftInWorkspaceInChat,
    sidePaneState?.tabs,
    workspaceAbsPath,
    workspaceIdentity,
  ]);
  const handleOpenMarkdownFileLink = useCallback(
    async (target: WorkspacePathOpenRequest) => {
      if (workspaceReadOnlyReason && target.serviceScope !== "base-local") {
        return;
      }
      try {
        const fileService = selectWorkspacePathFileService(
          target,
          services.fileService,
          baseServices.fileService,
        );
        const fileStat = await fileService.stat({
          path: target.path,
        });
        if (fileStat.type === "file") {
          if (
            // HTML, PDF and video paths open in the browser pane (row 1901).
            shouldOpenLocalFileInBrowserPane({
              path: target.path,
              workspaceIdentity: target.workspaceIdentity,
              workspaceRemoteSessionId: target.workspaceRemoteSessionId,
            })
          ) {
            handleOpenBrowserUrl(toFileUrl(target.path));
            return;
          }
          handleOpenCodeViewer(fileLinkPreviewSource(target));
          return;
        }

        if (target.serviceScope === "base-local") {
          openFileTreeRequest({
            target: {
              workspacePath: target.path,
              workspaceName: target.label || getPathLeaf(target.path),
              revealPath: target.path,
              temporaryExternalDirectory: true,
            },
          });
          return;
        }

        const ownerWorkspace = findFileLinkOwnerWorkspace(
          target.path,
          target.workspaceIdentity,
          target.workspaceRemoteSessionId,
        );
        if (ownerWorkspace) {
          openFileTreeRequest({
            target: {
              workspacePath: ownerWorkspace.workspacePath,
              workspaceName: ownerWorkspace.label,
              workspaceIdentity: ownerWorkspace.workspaceIdentity,
              workspaceRemoteSessionId: ownerWorkspace.remoteSessionId,
              revealPath: areWorkspaceFilePathsEqual(ownerWorkspace.workspacePath, target.path)
                ? undefined
                : target.path,
            },
          });
          return;
        }

        openFileTreeRequest({
          target: {
            workspacePath: target.path,
            workspaceName: target.label || getPathLeaf(target.path),
            revealPath: target.path,
            temporaryExternalDirectory: true,
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[WorkspaceShell] opened markdown File link failed", {
          path: target.path,
          error: message,
        });
        if (shouldFallbackWorkspacePathToCodeViewer(target)) {
          // markdown file link It may indicate a path that does not exist.
          // stat It is still delivered when failing CodeViewer Show specific reading files errors, and avoid clicking without any feedback.
          handleOpenCodeViewer(fileLinkPreviewSource(target));
        }
        toast(intl.formatMessage({ id: "workspaceFileTree.openFailed" }));
      }
    },
    [
      findFileLinkOwnerWorkspace,
      baseServices.fileService,
      handleOpenBrowserUrl,
      handleOpenCodeViewer,
      intl,
      openFileTreeRequest,
      services.fileService,
      workspaceReadOnlyReason,
    ],
  );
  useEffect(
    () =>
      addWorkspacePathOpenRequestListener((target) => {
        void handleOpenMarkdownFileLink(target);
      }),
    [handleOpenMarkdownFileLink],
  );
  const handleRevealGitFileInTree = useCallback(
    (path: string) => {
      if (workspaceReadOnlyReason) {
        return;
      }
      openFileTreeRequest({
        target: {
          workspacePath: workspaceAbsPath,
          workspaceName: projectName,
          workspaceIdentity,
          workspaceRemoteSessionId,
          revealPath: path,
        },
      });
    },
    [
      openFileTreeRequest,
      projectName,
      workspaceAbsPath,
      workspaceIdentity,
      workspaceRemoteSessionId,
      workspaceReadOnlyReason,
    ],
  );
  const activeSelectionSideChatSessionId = activeTaskId
    ? (getActiveSelectionSideChatTab(sidePaneState, {
        workspaceKey,
        parentSessionId: activeTaskId,
      })?.childSessionId ?? null)
    : null;
  const editorSideChatKey = sidePaneTaskId
    ? buildSelectionSideChatKey(workspaceKey, sidePaneTaskId)
    : null;
  const editorSideChatState = useSyncExternalStore(
    subscribeSelectionSideChatRuntime,
    () => editorSideChatKey ? getSelectionSideChatOpenState(editorSideChatKey) : "unavailable",
  );
  const handleOpenSelectionSideConversationLauncher = useCallback(() => {
    if (!editorSideChatKey) return;
    if (!requestSelectionSideChatOpen(editorSideChatKey)) {
      toast("Open the editor's chat to start a side chat.");
    }
  }, [editorSideChatKey]);
  const preferredSidePaneDock = useSidePaneRegionLayoutStore((state) => state.dock);
  const sidePaneDock = codePresentation?.dock ?? preferredSidePaneDock;
  const windowControlsTarget = windowControlsInsetTarget({
    isSidebarVisible,
    sidePaneDock,
    isSidePaneVisible,
  });
  const renderSidePanePanel = () => {
    const hasTopWindowBar = showStandaloneModeBar || (shouldRenderWorkspaceHeader && !isCodeOnly);
    return (
    <AnimatedSidePanePanel
      dock={sidePaneDock}
      areaControls={isCodeView && (sidePaneState?.tabs.length ?? 0) > 0 ? areaControls("code") : undefined}
      {...(!hasTopWindowBar && windowControlsTarget === "side-pane"
        ? {
            windowControlsInsetClass: windowControlsPaddingClass({ isMacDesktop, isMacFullscreen }),
          }
        : {})}
      services={services}
      isDesktop={isDesktop}
      isVisible={isSidePaneVisible}
      allowCollapse={isCodeOnly}
      isCodeOnly={isCodeOnly}
      hideCloseToggle={shouldRenderWorkspaceHeader || showStandaloneModeBar}
      fadeVisibility={!isCodeView}
      onCloseSidePane={isCodeView ? showChatMainView : handleToggleSidePane}
      emptyState={
        isCodeView ? (
          <WorkspaceEditorWelcome
            projectName={projectName}
            onFiles={handleOpenWorkspaceFiles}
            onSearch={handleOpenFindInFiles}
            disabledReason={workspaceReadOnlyReason}
          />
        ) : undefined
      }
      toggleSidePaneShortcutLabel={toggleSidePaneShortcutLabel}
      sidePaneState={sidePaneState}
      recentClosedSidePaneTabs={recentClosedSidePaneTabs}
      isBrowserOpen={isBrowserOpen}
      supportsEmbeddedBrowser={supportsEmbeddedBrowser}
      workspaceAbsPath={workspaceAbsPath}
      workspaceIdentity={workspaceIdentity}
      workspaceRemoteSessionId={workspaceRemoteSessionId}
      activeTaskId={sidePaneTaskId}
      sidePaneOwnerId={sidePaneOwnerId}
      gitState={gitState}
      activeGitSourceId={activeGitSourceId}
      requestedReviewCommit={requestedReviewCommit}
      onReviewCommitConsumed={onReviewCommitConsumed}
      panelRef={sidePanePanelRef}
      panelElementRef={sidePanePanelElementRef}
      browserNavigationRequest={browserNavigationRequest}
      browserRestoreUrls={browserRestoreUrls}
      screenshotSurfaceRequest={screenshotSurfaceRequest}
      screenshotSurfaceTabId={screenshotSurfaceTab?.id ?? null}
      fileChangeFindActiveIndex={fileChangeFindActiveIndex}
      fileChangeFindNavigationRequestId={fileChangeFindNavigationRequestId}
      fileChangeFindQuery={fileChangeFindQuery}
      onFileChangeFindMatchCountChange={onFileChangeFindMatchCountChange}
      onCloseCodeViewer={handleCloseCodeViewer}
      onCloseGit={handleCloseGit}
      onActivateTab={handleActivateSidePaneTab}
      onReorderTab={handleReorderSidePaneTab}
      onCloseTab={handleCloseSidePaneTab}
      onCloseOtherTabs={handleCloseOtherSidePaneTabs}
      onKeepTab={handleKeepSidePaneTab}
      onCloseAllTabs={handleCloseAllSidePaneTabs}
      onReopenClosedTab={handleReopenClosedSidePaneTab}
      onOpenBrowserTab={handleOpenBrowserTab}
      onOpenTemporarySession={handleOpenTemporarySession}
      onEndTemporarySession={handleEndTemporarySession}
      onOpenWhiteboard={handleOpenWhiteboard}
      onOpenDeveloperTools={handleOpenDeveloperTools}
      onOpenRunDebug={handleOpenRunDebug}
      onOpenFindInFiles={handleOpenFindInFiles}
      onOpenSpecs={handleOpenSpecs}
      onOpenNotes={handleOpenNotes}
      onOpenTerminalTab={handleOpenTerminalTab}
      onTerminalInitialInputConsumed={handleTerminalInitialInputConsumed}
      onOpenReviewTab={handleToggleGit}
      onOpenSelectionSideConversation={handleOpenSelectionSideConversationLauncher}
      selectionSideConversationDisabledReason={
        editorSideChatState === "unavailable" ? "Open the editor's chat to start a side chat." : undefined
      }
      onRevealGitFileInTree={handleRevealGitFileInTree}
      onOpenBrowserUrl={handleOpenBrowserUrl}
      onOpenCodeViewer={handleOpenCodeViewer}
      onOpenFileLink={handleOpenMarkdownFileLink}
      onOpenBackgroundBash={handleOpenBackgroundBash}
      onOpenBackgroundTasks={handleOpenBackgroundTasks}
      onOpenAgentOffice={handleOpenAgentOffice}
      onOpenWorkChat={experimentalTools ? handleOpenWorkChatPane : undefined}
      onOpenWorkChatTask={handleSelectTaskInChat}
      onExpandWorkChat={() => handleOpenWorkChat()}
      {...(workspaceRemoteTarget
        ? { workspaceRemoteHostLabel: formatRemoteWorkspaceHeaderHostLabel(workspaceRemoteTarget) }
        : {})}
      onOpenRooms={experimentalTools ? handleOpenRooms : undefined}
      onOpenTerminalAt={handleOpenTerminalAt}
      onMoveTab={handleMoveSidePaneTab}
      onSplitRegion={handleSplitSidePane}
      onResizeRegionSplit={handleResizeSidePaneSplit}
      onCloseRegion={handleCloseSidePaneRegion}
      onFocusRegion={handleFocusSidePaneRegion}
      toolsReadOnlyReason={workspaceReadOnlyReason}
      onOpenFiles={handleOpenWorkspaceFiles}
      isFilesOpen={isSidebarFileTreeOpen && isSidebarVisible}
      onTogglePreview={handleToggleBrowser}
      onSelectPlugin={handleSelectComposerPlugin}
      onOpenToolSettings={(target) => {
        setPendingSettingsSectionIntent("plugin", {
          pluginTab: target.section === "mcp" ? "mcps" : "plugins",
        });
        tabStoreApi.getState().openSettingsTab();
      }}
      onCloseLowerRegion={handleCloseSidePaneLowerRegion}
      onOpenSubagentSession={handleOpenSubagentSession}
      onOpenWorkflowActorSession={handleOpenWorkflowActorSession}
      onOpenWorkflowWorkspace={handleOpenWorkflowWorkspace}
      onOpenWorkflowArtifact={handleOpenWorkflowArtifact}
      onOpenWorkflowRun={handleOpenWorkflowRun}
      onRefreshGit={handleRefreshGit}
      onBrowserNavigationRequestHandled={handleBrowserNavigationRequestHandled}
      onBrowserUrlChange={handleBrowserUrlChange}
      onBrowserPageMetadataChange={handleBrowserPageMetadataChange}
      onSelectGitSource={setGitSelectedSourceId}
    />
    );
  };
  // Full-page destinations use the same window bar as the task view; with the sidebar hidden it clears the window controls.
  const fullPageBarClassName = !isSidebarVisible
    ? windowControlsPaddingClass({ isMacDesktop, isMacFullscreen })
    : undefined;
  // Draft Preserving an independent light header, causes side pane, caption Safety area and pulling entrance
  // and Task Header Unified desktop replication WorkspaceHeader, Only by variant Cut off task the exclusive content;
  // No remote control active task Not yet rendering the desk chrome, Continue to follow replayable overlay The border.
  const shouldRenderMainViewHeader = !isFullPageWorkspaceMainView(workspaceMainView);
  const shouldRenderWorkspaceHeader =
    shouldRenderMainViewHeader && (activeTaskId !== null || isDesktop);
  // The task header's labeled Panels menu (DESIGN.md "Shell and pages"): the five project tools, each with its name.
  const headerToolsEntries: readonly WorkspaceHeaderMenuEntry[] = [
    { id: "files", label: "Files", icon: FolderOpenIcon, onSelect: handleOpenWorkspaceFiles, ...(workspaceReadOnlyReason ? { disabledReason: workspaceReadOnlyReason } : {}) },
    { id: "changes", label: "Changes", icon: FileDiffIcon, onSelect: handleToggleGit, ...(workspaceReadOnlyReason ? { disabledReason: workspaceReadOnlyReason } : {}) },
    { id: "terminal", label: "Terminal", icon: SquareTerminalIcon, onSelect: handleToggleTerminal, active: isTerminalOpen, ...(workspaceReadOnlyReason ? { disabledReason: workspaceReadOnlyReason } : {}) },
    { id: "run-debug", label: "Run & debug", icon: BugPlayIcon, onSelect: handleOpenRunDebug, ...(workspaceReadOnlyReason ? { disabledReason: workspaceReadOnlyReason } : {}) },
    ...(supportsEmbeddedBrowser ? [{ id: "preview", label: "Preview", icon: PanelTopIcon, onSelect: handleToggleBrowser }] : []),
  ];
  // Chat view: the mode switch and the chat layout controls live in the task header's bar. Code-only mode (the
  // chat column is hidden) and windows without a header keep the standalone bar.
  const headerModeSwitch = (
    <>
      <WorkbenchModeSwitch
        mode={isCodeView ? "code" : "chat"}
        disabledReason={workspaceReadOnlyReason}
        onChat={showChatMainView}
        onCode={handleShowCodeWorkspace}
      />
      <div ref={setChatLayoutControlsTarget} data-workspace-layout-controls="true" className="shrink-0 empty:hidden" />
    </>
  );
  const showStandaloneModeBar =
    workspaceMainView === "chat" && (isCodeOnly || !shouldRenderWorkspaceHeader);
  const sidePanePanel = renderSidePanePanel();
  // ErrorBoundary resetKeys The number of times render They are re-created,
  // Even though workspace/task No change will be there React DevTools Components The trail continues to appear as a tree props The change.
  const workspaceOnlyResetKeys = useMemo(() => [workspaceKey], [workspaceKey]);
  const workspaceDraftResetKeys = useMemo(
    () => [workspaceKey, activeTaskId ?? "draft"],
    [workspaceKey, activeTaskId],
  );
  const workspaceSidebarVisibilityResetKeys = useMemo(
    () => [workspaceKey, isSidebarVisible],
    [workspaceKey, isSidebarVisible],
  );

  return (
    <V4SplitPaneEntryProvider
      enabled={!isTaskWindow()}
      canOpenSession={canOpenSessionInSplitPane}
      onOpenSession={handleOpenSessionInSplitPane}
      canMoveSession={(target) => canMoveWorkbenchSessionToRightPane(shellWorkbenchBinding, target)}
      onMoveSession={(target) => {
        if (moveWorkbenchSessionToRightPane(shellWorkbenchBinding, target)) showChatMainView();
      }}
    >
      <DesktopWindowFrame
        title={`Orvlet / ${getPathLeaf(workspaceAbsPath)}`}
        showHeader
        isDesktop={isDesktop}
        isMacDesktop={isMacDesktop}
        headerTestId={TID_APP_HEADER}
      >
        <div
          ref={workspaceShellRef}
          data-workspace-shell="true"
          style={workspaceShellSplitStyle}
          className={cn(
            "relative flex h-full min-h-0 w-full overflow-hidden",
            // Original window resize The time, the outside react-resizable-panels They will put every one
            // It is all written layout store, The side bar tooltip/menu The tree repeats commit. Change here
            // CSS Variable Driving split, The ordinary window resize Just go to the browser layout, not trigger React The state.
          )}
        >
          {/* Register the native drag backdrop before every interactive exclusion. Later sibling
            drag regions reclaim earlier no-drag buttons regardless of their visual z-index. */}
          {isDesktop ? (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 h-14 [app-region:drag]"
            />
          ) : null}
          {/* Microphone pill and wake word routing (specs/voice-conversation.md). */}
          <VoiceMicIndicator />
          {/* Walkthrough and best-of-N attempt dialogs (specs/task-walkthrough.md, specs/attempts.md). */}
          <EvidenceHost
            onOpenTask={(taskWorkspacePath, taskId, taskWorkspaceIdentity, taskRemoteSessionId) =>
              handleSelectTaskInChat(
                taskWorkspacePath,
                taskId,
                taskWorkspaceIdentity,
                taskRemoteSessionId,
              )
            }
          />
          {/* Open in terminal (specs/terminal-handoff.md): the Host hands the task over, the side pane runs the TUI. */}
          <TerminalHandoffHost
            currentWorkspaceKey={workspaceKey}
            onOpenTask={(taskWorkspacePath, taskId, taskWorkspaceIdentity) =>
              handleSelectTaskInChat(taskWorkspacePath, taskId, taskWorkspaceIdentity)
            }
            onOpenHandoffTerminal={(request) =>
              handleOpenTerminalAt(request.cwd, {
                handoffId: request.handoffId,
                title: request.title,
              })
            }
          />
          {/* Agent launchers (specs/agent-launchers.md): the Host prepared the program; the side pane runs it. */}
          <AgentLaunchTerminalHost
            onOpenTerminal={(request) =>
              handleOpenTerminalAt(request.cwd, {
                handoffId: request.launchId,
                title: request.title,
              })
            }
          />
          {/* Coding-agent panes after a restart (specs/agent-pane-restart-restore.md); local projects only. */}
          <AgentPaneRestoreOffer
            workspaceKey={workspaceKey}
            {...(workspaceIdentity ? { workspaceIdentity } : {})}
            enabled={Boolean(workspaceAbsPath) && !workspaceRemoteSessionId}
          />
          {/* Git workbench opened by `orvlet git` and the command palette (specs/git-cli-open.md). */}
          <GitWorkbenchHost />
          {/* Local file search of this Mac (specs/local-file-search.md). */}
          <LocalFileSearchHost />
          {/* Quick open file finder of this workspace (specs/quick-open-file-finder.md). */}
          {workspaceAbsPath && !workspaceReadOnlyReason ? (
            <QuickOpenHost
              workspacePath={workspaceAbsPath}
              {...(workspaceIdentity ? { workspaceIdentity } : {})}
              workspaceRemoteSessionId={workspaceRemoteSessionId ?? null}
              onOpenCodeViewer={handleOpenCodeViewer}
            />
          ) : null}
          <ProjectStatePurgeHost />
          {/* Instructions & knowledge and recipe dialogs (specs/project-knowledge.md, specs/recipes.md). */}
          <ProjectAuthoringHost
            onOpenTask={(taskWorkspacePath, taskId, taskWorkspaceIdentity) =>
              handleSelectTaskInChat(taskWorkspacePath, taskId, taskWorkspaceIdentity)
            }
            onStartTask={(prompt, target) =>
              handleCreateTaskInChat({
                initialPrompt: prompt,
                submitInitialPrompt: true,
                targetWorkspace: target,
              })
            }
          />
          {/* First in the DOM so Tab starts at the window's top-left controls (sidebar toggle, back,
            forward, new task), then the sidebar, main content, composer and side pane. It is
            positioned absolutely with z-20, so moving it here does not change stacking. */}
          <ScopedErrorBoundary
            scope="desktop-top-overlay"
            resetKeys={workspaceSidebarVisibilityResetKeys}
            variant="silent"
          >
            <DesktopTopOverlay
              newTaskDisabledReason={workspaceReadOnlyReason}
              workspaceAbsPath={workspaceAbsPath}
              isMacDesktop={isMacDesktop}
              isMacFullscreen={isMacFullscreen}
              macWindowControlsLeftPaddingPx={macWindowControlsLeftPaddingPx}
              isDesktop={isDesktop}
              isSidebarVisible={isSidebarVisible}
              toggleSidebarShortcutLabel={toggleSidebarShortcutLabel}
              newTaskShortcutLabel={newTaskShortcutLabel}
              goBackShortcutLabel={goBackShortcutLabel}
              goForwardShortcutLabel={goForwardShortcutLabel}
              canTaskNavBack={canPrimaryNavigationBack}
              canTaskNavForward={canTaskNavForward}
              canGoBack={canGoBack}
              canGoForward={canGoForward}
              showNewTaskButton={showTopOverlayNewTaskButton}
              onToggleSidebar={handleToggleSidebar}
              onCreateTask={handleCreateTaskInChat}
              onGoBack={primaryNavigationBack}
              onGoForward={handleTaskNavForward}
            />
          </ScopedErrorBoundary>
          <div
            ref={workspaceSidebarPanelElementRef}
            data-panel=""
            data-workspace-sidebar-panel="true"
            data-focus-area="sidebar"
            id="sidebar"
            onClickCapture={(event) => {
              // Settings and Models sit beside this sidebar: using it leaves them first (chrome controls excepted).
              if (isWorkspaceVisible || !onSidebarUsedFromSettings) return;
              if (event.target instanceof Element && event.target.closest("[data-sidebar-chrome-control]")) return;
              onSidebarUsedFromSettings();
            }}
            className={cn(
              "w-[var(--workspace-sidebar-panel-width)] max-w-[50%] flex-none overflow-hidden duration-200 ease-out transition-[width,opacity] data-[workspace-sidebar-resizing=true]:transition-opacity",
              // Disable width transitions while resizing the sidebar to keep pointer drag synchronous with panel width.
              // Active resize state is tracked via DOM attribute to avoid triggering full tree re-renders on pointerdown/up.
              isSidebarPanelVisible ? "opacity-100" : "pointer-events-none opacity-0",
            )}
          >
            <aside
              ref={sidebarContainerRef}
              className="h-full overflow-hidden border-r border-border bg-sidebar select-none"
              // overflow-hidden still scrolls programmatically (focus moves while Settings opens); keep the sidebar at x = 0.
              onScroll={(event) => {
                if (event.currentTarget.scrollLeft !== 0) event.currentTarget.scrollLeft = 0;
              }}
              aria-hidden={!isSidebarPanelVisible}
              inert={!isSidebarPanelVisible || undefined}
            >
              <ScopedErrorBoundary
                scope="workspace-sidebar"
                resetKeys={workspaceOnlyResetKeys}
                variant="panel"
                className="h-full"
              >
                {/* session workbench groups: Table and Normal web app can be divided. */}
                <WorkflowRunOpenProvider onOpenRun={handleOpenSidebarWorkflowRun}>
                  <WorkspaceSidebar
                    workspacePath={workspaceAbsPath}
                    workspaceRemoteSessionId={workspaceRemoteSessionId}
                    activePreviewPath={activePreviewPath}
                    onSelectTask={handleSelectSidebarTask}
                    onStartDraftInWorkspace={handleCreateProjectDraft}
                    onOpenCodeViewer={handleOpenCodeViewer}
                    onOpenBrowserUrl={handleOpenBrowserUrl}
                    fileTreeOpenRequest={fileTreeOpenRequest}
                    onCreateTask={handleCreateTaskInChat}
                    onCreateConversationTask={onCreateConversationTask ?? handleCreateTaskInChat}
                    onOpenFolderFromWorkspaceMenu={onOpenFolderFromWorkspaceMenu}
                    onOpenProjectFolderPath={onOpenProjectFolderPath}
                    onOpenRemoteWorkspace={onOpenRemoteWorkspace}
                    theme={theme}
                    onConnectRemote={onConnectRemote}
                    onSelectRemoteProject={onSelectRemoteProject}
                    onCancelRemoteProject={onCancelRemoteProject}
                    onReconnectRemoteWorkspace={onReconnectRemoteWorkspace}
                    reconnectingRemoteWorkspaceKeys={reconnectingRemoteWorkspaceKeys}
                    remoteWorkspaceErrorByWorkspaceKey={remoteWorkspaceErrorByWorkspaceKey}
                    reconnectingRemoteWorkspaceLogsByWorkspaceKey={
                      reconnectingRemoteWorkspaceLogsByWorkspaceKey
                    }
                    isDesktop={isDesktop}
                    isMacDesktop={isMacDesktop}
                    isSidebarVisible={isSidebarVisible}
                    onToggleSidebar={handleToggleSidebar}
                    toggleSidebarShortcutLabel={toggleSidebarShortcutLabel}
                    canGoBack={canPrimaryNavigationBack}
                    canGoForward={canTaskNavForward}
                    onGoBack={primaryNavigationBack}
                    onGoForward={handleTaskNavForward}
                    goBackShortcutLabel={goBackShortcutLabel}
                    goForwardShortcutLabel={goForwardShortcutLabel}
                    onOpenCommandCenter={handleOpenCommandCenter}
                    taskListActive={isWorkspaceVisible && workspaceMainView === "chat"}
                    onOpenAutomations={handleOpenAutomations}
                    automationsActive={isWorkspaceVisible && workspaceMainView === "automations"}
                    onOpenPluginStore={handleOpenPluginStore}
                    pluginStoreActive={isWorkspaceVisible && workspaceMainView === "plugin-store"}
                    onOpenAgentManager={handleOpenAgentManager}
                    agentManagerActive={isWorkspaceVisible && workspaceMainView === "agent-manager"}
                    onOpenWorkChat={experimentalTools ? handleOpenWorkChat : undefined}
                    workChatActive={isWorkspaceVisible && workspaceMainView === "work-chat"}
                    onOpenCouncil={isDesktop ? handleOpenCouncil : undefined}
                    councilActive={isWorkspaceVisible && workspaceMainView === "council"}
                    onOpenRooms={experimentalTools ? handleOpenRooms : undefined}
                    roomsActive={isWorkspaceVisible && workspaceMainView === "rooms"}
      onOpenStudio={handleOpenStudio}
                    studioActive={isWorkspaceVisible && workspaceMainView === "studio"}
                    onOpenParityLedger={handleOpenParityLedger}
                    parityLedgerActive={isWorkspaceVisible && workspaceMainView === "parity-ledger"}
                    onOpenModels={handleOpenModels}
                    onOpenModelComparisons={handleOpenModelComparisons}
                    onFileTreeOpenChange={setIsSidebarFileTreeOpen}
                  />
                </WorkflowRunOpenProvider>
              </ScopedErrorBoundary>
            </aside>
          </div>

          {isSidebarVisible ? (
            <div
              role="separator"
              tabIndex={0}
              aria-controls="sidebar"
              aria-label={workspaceSidebarResizeLabel}
              aria-orientation="vertical"
              aria-valuemin={WORKSPACE_SIDEBAR_MIN_WIDTH_PX}
              aria-valuenow={Math.round(workspaceSidebarPanelWidthPx)}
              data-testid="resizable-handle"
              onKeyDown={handleWorkspaceSidebarResizeKeyDown}
              onPointerCancel={(event) => finishWorkspaceSidebarResize(event, true)}
              onPointerDown={handleWorkspaceSidebarResizeStart}
              onPointerMove={handleWorkspaceSidebarResizeMove}
              onPointerUp={(event) => finishWorkspaceSidebarResize(event)}
              className={cn(
                "group/handle relative z-20 -mx-[2px] flex h-full w-1 shrink-0 touch-none cursor-ew-resize items-center justify-center bg-transparent outline-none [app-region:no-drag] focus:outline-none focus-visible:ring-0",
                "after:pointer-events-none after:absolute after:rounded-full after:bg-foreground-subtlest/50 after:opacity-0 after:transition-opacity after:content-[''] after:inset-y-[var(--workspace-panel-radius)] after:w-0.5",
                "hover:after:opacity-100 data-[separator=hover]:after:opacity-100 data-[separator=active]:after:opacity-100 focus-visible:after:opacity-100 [[data-workspace-sidebar-resizing=true]_&]:after:opacity-100",
              )}
            />
          ) : null}
          {/* Right column: workspace content and settings/models overlay above one persistent bottom status line. */}
          <div className="flex min-w-[320px] flex-1 flex-col p-0">
            <div className="relative flex min-h-0 flex-1 flex-col">
              {/* Workspace: Top header, Lower left meeting+Terminal on the right side browser/code-viewer The place */}
              <div
                data-panel=""
                id="content"
                data-workspace-visible={isWorkspaceVisible ? "true" : "false"}
                aria-hidden={!isWorkspaceVisible || undefined}
                inert={!isWorkspaceVisible || undefined}
                className={cn(
                  "flex min-h-0 flex-1 flex-col p-0",
                )}
              >
            {showStandaloneModeBar ? (
              <WorkspaceWorkbenchToolbar
                mode={isCodeView ? "code" : "chat"}
                chatVisible={!isCodeOnly}
                projectLabel={workspaceAbsPath.split(/[\\/]/u).filter(Boolean).pop()}
                taskTitle={activeTaskId ? activeTaskTitle : undefined}
                disabledReason={workspaceReadOnlyReason}
                onChat={showChatMainView}
                onCode={handleShowCodeWorkspace}
                layoutControlsRef={setChatLayoutControlsTarget}
                actions={
                  <WorkspaceHeaderActionSection
                    variant="draft"
                    activeTaskId={activeTaskId}
                    readOnlyReason={workspaceReadOnlyReason}
                    workspaceAbsPath={workspaceAbsPath}
                    workspaceIdentity={workspaceIdentity}
                    remoteSessionId={workspaceRemoteSessionId}
                    isDesktop={isDesktop}
                    isTerminalOpen={isTerminalOpen}
                    isWorkChatOpen={isWorkChatOpen}
                    onToggleWorkChat={experimentalTools ? handleToggleWorkChat : undefined}
                    isSidePaneOpen={isSidePaneOpen}
                    sidePaneDock={sidePaneDock}
                    onToggleTerminal={handleToggleTerminal}
                    onToggleSidePane={handleToggleSidePane}
                    toggleSidePaneShortcutLabel={toggleSidePaneShortcutLabel}
                    hideHelpMenu={false}
                    toolsEntries={headerToolsEntries}
                  />
                }
                className={
                  !isSidebarVisible
                    ? windowControlsPaddingClass({ isMacDesktop, isMacFullscreen })
                    : undefined
                }
              />
            ) : shouldRenderWorkspaceHeader && !isCodeOnly ? (
              <ScopedErrorBoundary
                scope="workspace-header"
                resetKeys={workspaceOnlyResetKeys}
                variant="compact"
                className="border-b"
              >
                <WorkspaceHeader
                  modeSwitch={workspaceMainView === "chat" ? headerModeSwitch : undefined}
                  toolsEntries={headerToolsEntries}
                  extraMoreEntries={workspaceMainView === "chat" ? chatLayoutMoreEntries : undefined}
                  areaControls={undefined}
                  councilSlot={councilSlot}
                  reserveWindowControls
                  alwaysShowSidePaneToggle
                  variant={activeTaskId === null ? "draft" : "task"}
                  draftDropTargetController={
                    activeTaskId === null ? draftHeaderDropTargetController : undefined
                  }
                  readOnlyReason={workspaceReadOnlyReason}
                  workspaceAbsPath={workspaceAbsPath}
                  remoteSessionId={workspaceRemoteSessionId}
                  workspaceIdentity={workspaceIdentity}
                  remoteTarget={workspaceRemoteTarget}
                  localWorkspacePath={workspaceLocalPathForRemoteMcpSync}
                  projectName={projectName}
                  activeTaskTitle={activeTaskTitle}
                  activeTaskChangeSummary={activeTaskChangeSummary}
                  activeTaskId={activeTaskId}
                  activeTraceId={activeTraceId}
                  activeSessionId={activeSessionId}
                  activeTaskProvider={activeTaskProvider}
                  resolvedActiveTaskMeta={resolvedActiveTaskMeta}
                  sessionLogPath={taskSessionFile.path}
                  nativeSessionLogProvider={taskNativeSessionLogFile.provider}
                  nativeSessionLogPath={taskNativeSessionLogFile.path}
                  nativeSessionLogExists={taskNativeSessionLogFile.exists}
                  nativeSessionLogLoading={taskNativeSessionLogFile.loading}
                  workspaceHeaderState={workspaceShellOrvletState}
                  gitSummary={gitState.summary}
                  gitDirtyFileCount={gitDirtyFileCount}
                  isMacDesktop={isMacDesktop}
                  isMacFullscreen={isMacFullscreen}
                  isDesktop={isDesktop}
                  isSidebarVisible={isSidebarVisible}
                  isTerminalOpen={isTerminalOpen}
                  isWorkChatOpen={isWorkChatOpen}
                  onToggleWorkChat={experimentalTools ? handleToggleWorkChat : undefined}
                  isSidePaneOpen={isSidePaneVisible}
                  sidePaneDock={sidePaneDock}
                  onRefreshGit={handleRefreshGit}
                  onToggleTerminal={handleToggleTerminal}
                  onToggleBrowser={handleToggleBrowser}
                  onToggleSidePane={isCodeView ? showChatMainView : handleToggleSidePane}
                  toggleSidePaneShortcutLabel={toggleSidePaneShortcutLabel}
                  onReloadSession={handleReloadSession}
                  reloadSessionDisabled={workspaceSessionActionDisabled}
                  reloadSessionPending={reloadSessionPending}
                  onCreateTask={handleCreateTaskInChat}
                  onOpenWorkspace={onOpenWorkspace}
                  allowOpenWorkspace={allowOpenWorkspace}
                />
              </ScopedErrorBoundary>
            ) : null}
            {/* Row 1621: this workspace's live MCP Apps, placed over their chat or panel slot. */}
            <McpAppLiveLayer workspaceKey={workspaceKey} />
            <WorkspaceAreaDropLayer
              workspaceKey={workspaceKey}
              activeDrag={areaPointerDrag.activeDrag}
              preview={areaPointerDrag.preview}
              targetRef={areaPointerDrag.targetRef}
            >
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <div
                className="flex min-h-0 min-w-0 flex-col"
                style={
                  fullWidthBottomBoundary !== null
                    ? { height: `${fullWidthBottomBoundary * 100}%`, flex: "none" }
                    : { flex: 1 }
                }
              >
            <WorkspaceBodyPanelGroup
              dock={sidePaneDock}
              sidePane={sidePanePanel}
              sidePaneVisible={isSidePaneVisible}
              focusSidePane={isCodeOnly}
              fullPage={isFullPageWorkspaceMainView(workspaceMainView)}
            >
              <ResizablePanel
                id="conversation-column"
                minSize="35%"
                defaultSize={isSidePaneVisible ? "52%" : undefined}
              >
                <ResizablePanelGroup
                  orientation="vertical"
                  layoutId="workspace-conversation-column-layout"
                  panelIds={WORKSPACE_CONVERSATION_PANEL_IDS}
                  className="h-full min-h-0"
                >
                  <ResizablePanel
                    id="conversation"
                    elementRef={conversationPanelElementRef}
                    minSize="35%"
                  >
                    <section
                      data-workspace-conversation-frame="true"
                      className={cn(
                        // One canvas (phase 2a): the conversation shares the window surface; the
                        // sidebar, side pane and terminal are separated by 1px hairlines.
                        "relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background",
                        // One canvas: the sidebar's own right hairline separates it from the sidebar.
                        "rounded-none border-0",
                      )}
                    >
                      {/* One per window: PR watch status, follow-up notices and merge confirmations (specs/pull-request-watch.md). */}
                      <PullRequestWatchCoordinator />
                      {/* One per window: background clones, their projects and the prompt held for each (row 3037). */}
                      <PendingCloneHost />
                      <div className="min-h-0 flex-1 overflow-hidden">
                        {workspaceMainView === "pending-clone" ? (
                          <main data-workspace-surface="full-page" className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto bg-background">
                            <PendingCloneView />
                          </main>
                        ) : workspaceMainView === "automations" ? (
                          <main
                            id={AUTOMATIONS_TOAST_ANCHOR_ID}
                            data-workspace-surface="full-page"
                            className="flex h-full min-h-0 flex-1 flex-col bg-background"
                          >
                            <AutomationsMainBreadcrumbFrame
                              barClassName={fullPageBarClassName}
                              onBackToWorkspace={() => onWorkspaceMainViewChange("chat")}
                              sectionLabel={intl.formatMessage({
                                id: "settings.automations.title",
                              })}
                              ariaLabel={intl.formatMessage({
                                id: "automations.breadcrumbLabel",
                              })}
                            >
                              <div
                                // differently Automations tab The content is very different, the rolling line appears/Disappearance will change
                                // mx-auto The width of the content column is available, causing the whole page to be flushing right; the stable reservation of the storage place keeps the residential reference unchanged.
                                className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]"
                              >
                                <ScopedErrorBoundary
                                  scope="automations-main"
                                  resetKeys={workspaceOnlyResetKeys}
                                  variant="panel"
                                  className="min-h-full"
                                >
                                  <PageShell width="wide">
                                    <Suspense fallback={null}>
                                      <AutomationsSection
                                        workspacePath={workspaceAbsPath}
                                        workspaceIdentity={workspaceIdentity}
                                        isDesktop={isDesktop}
                                        onCreateViaChat={handleCreateAutomationInChat}
                                        onNavigateToLaunchedRun={handleNavigateToLaunchedRun}
                                        onOpenWorkflowRun={handleOpenSavedWorkflowRun}
                                        onOpenWorkflowArtifact={handleOpenSavedWorkflowArtifact}
                                        openAutomationId={openAutomationId}
                                        openAutomationTab={openAutomationTab}
                                        onOpenAutomationConsumed={onOpenAutomationConsumed}
                                        onOpenSession={({
                                          sessionId,
                                          workspacePath,
                                          workspaceIdentity,
                                        }) =>
                                          handleSelectTaskInChat(
                                            workspacePath,
                                            sessionId,
                                            workspaceIdentity,
                                          )
                                        }
                                      />
                                    </Suspense>
                                  </PageShell>
                                </ScopedErrorBoundary>
                              </div>
                            </AutomationsMainBreadcrumbFrame>
                          </main>
                        ) : workspaceMainView === "agent-manager" ? (
                          <main data-workspace-surface="full-page" className="flex h-full min-h-0 flex-1 flex-col bg-background">
                            <AutomationsMainBreadcrumbFrame
                              barClassName={fullPageBarClassName}
                              onBackToWorkspace={() => onWorkspaceMainViewChange("chat")}
                              sectionLabel={intl.formatMessage({ id: "agentManager.title" })}
                              ariaLabel={intl.formatMessage({ id: "agentManager.breadcrumbLabel" })}
                            >
                              <ScopedErrorBoundary
                                scope="agent-manager-main"
                                resetKeys={workspaceOnlyResetKeys}
                                variant="panel"
                                className="min-h-0 flex-1"
                              >
                                <Suspense fallback={null}>
                                  <AgentManagerView
                                    workspacePath={workspaceAbsPath}
                                    workspaceIdentity={workspaceIdentity}
                                    onOpenTask={handleSelectTaskInChat}
                                    onNewTask={() => handleCreateTaskInChat({})}
                                    onOpenAutomation={(automationId) =>
                                      handleOpenAutomations(automationId)
                                    }
                                    onClose={handleCloseAgentManager}
                                  />
                                </Suspense>
                              </ScopedErrorBoundary>
                            </AutomationsMainBreadcrumbFrame>
                          </main>
                        ) : workspaceMainView === "work-chat" ? (
                          <main data-workspace-surface="full-page" className="flex h-full min-h-0 flex-1 flex-col bg-background">
                            <AutomationsMainBreadcrumbFrame
                              alignSubNav
                              barClassName={fullPageBarClassName}
                              onBackToWorkspace={() => onWorkspaceMainViewChange("chat")}
                              sectionLabel="Work chat"
                              ariaLabel="Work chat"
                            >
                              <ScopedErrorBoundary
                                scope="work-chat-main"
                                resetKeys={workspaceOnlyResetKeys}
                                variant="panel"
                                className="flex min-h-0 flex-1"
                              >
                                <Suspense fallback={null}>
                                  <WorkChatView
                                    workspacePath={workspaceAbsPath}
                                    workspaceIdentity={workspaceIdentity}
                                    requestedRoomId={workChatRequest.roomId}
                                    requestedRoomNonce={workChatRequest.nonce}
                                    onOpenTask={handleSelectTaskInChat}
                                    onOpenWorkspace={onOpenFolderFromWorkspaceMenu}
                                  />
                                </Suspense>
                              </ScopedErrorBoundary>
                            </AutomationsMainBreadcrumbFrame>
                          </main>
                        ) : workspaceMainView === "studio" ? (
                          <main data-workspace-surface="full-page" className="flex h-full min-h-0 flex-1 flex-col bg-background">
                            <AutomationsMainBreadcrumbFrame alignSubNav rootTitleAsSpan barClassName={fullPageBarClassName} onBackToWorkspace={() => onWorkspaceMainViewChange("chat")} sectionLabel="Studio" ariaLabel="Studio">
                              <ScopedErrorBoundary scope="studio-main" resetKeys={workspaceOnlyResetKeys} variant="panel" className="flex min-h-0 flex-1">
                                <Suspense fallback={null}>
                                  <StudioView
                                    onOpenTrainTools={handleOpenTrainTools}
                                    onOpenModels={handleOpenModels}
                                    onReturnToChat={showChatMainView}
                                    workspacePath={workspaceAbsPath}
                                    workspaceIdentity={workspaceIdentity}
                                    onOpenCompare={handleOpenModelComparisons}
                                  />
                                </Suspense>
                              </ScopedErrorBoundary>
                            </AutomationsMainBreadcrumbFrame>
                          </main>
                        ) : workspaceMainView === "council" ? (
                          <main data-workspace-surface="full-page" className="flex h-full min-h-0 flex-1 flex-col bg-background">
                            <AutomationsMainBreadcrumbFrame alignSubNav barClassName={fullPageBarClassName}
                              onBackToWorkspace={showChatMainView} sectionLabel="Council" ariaLabel="Council">
                              <ScopedErrorBoundary scope="council-main" resetKeys={workspaceOnlyResetKeys} variant="panel" className="flex min-h-0 flex-1">
                                <Suspense fallback={<p className="p-4 text-ui-sm text-foreground-subtle" role="status">Opening Council…</p>}>
                                  <CouncilWorkspaceView key={councilOpen.version} initialDraft={councilOpen.draft}
                                    workspacePath={workspaceAbsPath} workspaceIdentity={workspaceIdentity}
                                    onOpenModels={handleOpenModels} onSendToChat={handleCouncilSendToChat} />
                                </Suspense>
                              </ScopedErrorBoundary>
                            </AutomationsMainBreadcrumbFrame>
                          </main>
                        ) : workspaceMainView === "rooms" ? (
                          <main data-workspace-surface="full-page" className="flex h-full min-h-0 flex-1 flex-col bg-background">
                            <AutomationsMainBreadcrumbFrame
                              alignSubNav
                              hideRootTitle
                              barClassName={fullPageBarClassName}
                              onBackToWorkspace={() => onWorkspaceMainViewChange("chat")}
                              sectionLabel="Rooms"
                              ariaLabel="Rooms"
                            >
                              <ScopedErrorBoundary
                                scope="rooms-main"
                                resetKeys={workspaceOnlyResetKeys}
                                variant="panel"
                                className="flex min-h-0 flex-1"
                              >
                                <Suspense fallback={null}>
                                  <RoomsView
                                    workspacePath={workspaceAbsPath}
                                    workspaceIdentity={workspaceIdentity}
                                    onOpenModels={handleOpenModels}
                                    onContinueAsTask={(prompt, target) =>
                                      handleCreateTaskInChat({
                                        initialPrompt: prompt,
                                        ...(target &&
                                        (target.workspaceIdentity?.trim() || target.workspacePath) !==
                                          (workspaceIdentity?.trim() || workspaceAbsPath)
                                          ? { targetWorkspace: target }
                                          : {}),
                                      })
                                    }
                                  />
                                </Suspense>
                              </ScopedErrorBoundary>
                            </AutomationsMainBreadcrumbFrame>
                          </main>
                        ) : workspaceMainView === "parity-ledger" ? (
                          <main data-workspace-surface="full-page" className="flex h-full min-h-0 flex-1 flex-col bg-background">
                            <AutomationsMainBreadcrumbFrame
                              barClassName={fullPageBarClassName}
                              onBackToWorkspace={() => onWorkspaceMainViewChange("chat")}
                              sectionLabel="Parity ledger"
                              ariaLabel="Parity ledger"
                            >
                              <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
                                <ScopedErrorBoundary
                                  scope="parity-ledger-main"
                                  resetKeys={workspaceOnlyResetKeys}
                                  variant="panel"
                                  className="min-h-full"
                                >
                                  <Suspense
                                    fallback={
                                      <p className="p-6 text-ui-sm text-foreground-subtle" role="status">
                                        Loading Parity Ledger…
                                      </p>
                                    }
                                  >
                                    <ParityLedgerView
                                      workspacePath={workspaceAbsPath}
                                      workspaceIdentity={workspaceIdentity}
                                      onCreateTask={(options) => handleCreateTaskInChat(options)}
                                    />
                                  </Suspense>
                                </ScopedErrorBoundary>
                              </div>
                            </AutomationsMainBreadcrumbFrame>
                          </main>
                        ) : workspaceMainView === "remote-files" ? (
                          <main data-workspace-surface="full-page" className="flex h-full min-h-0 flex-1 flex-col bg-background">
                            <AutomationsMainBreadcrumbFrame
                              barClassName={fullPageBarClassName}
                              onBackToWorkspace={() => onWorkspaceMainViewChange("chat")}
                              sectionLabel="Remote Files"
                              ariaLabel="Remote Files"
                            >
                              <ScopedErrorBoundary
                                scope="remote-files-main"
                                resetKeys={workspaceOnlyResetKeys}
                                variant="panel"
                                className="flex min-h-0 flex-1"
                              >
                                <Suspense fallback={null}>
                                  <RemoteFilesView
                                    workspacePath={workspaceAbsPath}
                                    workspaceIdentity={workspaceIdentity}
                                  />
                                </Suspense>
                              </ScopedErrorBoundary>
                            </AutomationsMainBreadcrumbFrame>
                          </main>
                        ) : workspaceMainView === "plugin-store" ? (
                          <main data-workspace-surface="full-page" className="flex h-full min-h-0 flex-1 flex-col bg-background">
                            <AutomationsMainBreadcrumbFrame
                              barClassName={fullPageBarClassName}
                              onBackToWorkspace={() => onWorkspaceMainViewChange("chat")}
                              sectionLabel={intl.formatMessage({
                                id: "workspace.openPluginsSettings",
                              })}
                              ariaLabel={intl.formatMessage({
                                id: "settings.breadcrumbLabel",
                              })}
                            >
                              <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
                                <PageShell width="wide">
                                  <Suspense fallback={null}>
                                    <PluginStorePage
                                      key={`plugin-store:${pluginStoreOpenVersion}`}
                                      workspacePath={workspaceAbsPath}
                                      workspaceIdentity={workspaceIdentity}
                                      onCreateTask={handleCreateTaskInChat}
                                      onManageInstalled={handleManageInstalledPlugins}
                                    />
                                  </Suspense>
                                </PageShell>
                              </div>
                            </AutomationsMainBreadcrumbFrame>
                          </main>
                        ) : (
                          <main className="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden">
                            {/* specs/session-tab-strip.md */}
                            <OpenTaskTabStrip onOpenTask={handleSelectSidebarTask} />
                            {renderChatFindDialog()}
                            {/* The status line sits at the window bottom, outside this column (specs/status-bar.md). */}
                            <div data-workspace-surface="chat" className="min-h-0 flex-1 bg-background">
                              <ScopedErrorBoundary
                                scope="workspace-chat"
                                resetKeys={workspaceDraftResetKeys}
                                variant="panel"
                                className="h-full"
                              >
                                {/* pane The link must be used in the original selection activeTaskId,
                                  cannot be used meta: the fine activeSessionId
                                  — v4 createSession new session
                                  Not in taskListCache/optimistic in the storage, meta analyzed as null will give pane
                                  to forever stop draft.v4 Under the word sessionId ≡ taskId,meta Only service Header to show.
                                  Upgrade to the desktop host area ( Layout/Focus two layers; primary pane
                                  Connecting the meaning and testid The Contract ( paneId=workspace-main)not changed. */}
                                <V4WorkspaceChatArea
                                  layoutControlsTarget={
                                    isCodeOnly ? null : chatLayoutControlsTarget
                                  }
                                  onLayoutMoreEntriesChange={
                                    isCodeOnly ? undefined : setChatLayoutMoreEntries
                                  }
                                  fullWidthBottomHost={isCodeOnly ? null : fullWidthBottomHost}
                                  onFullWidthBottomProjectionChange={
                                    handleFullWidthBottomProjectionChange
                                  }
                                  readOnly={Boolean(workspaceReadOnlyReason)}
                                  foregroundEnabled={isWorkspaceVisible}
                                  workspacePath={workspaceAbsPath}
                                  workspaceIdentity={workspaceIdentity}
                                  isDesktop={isDesktop === true}
                                  remoteSessionId={workspaceRemoteSessionId}
                                  sessionId={activeTaskId}
                                  activeSelectionSideChatSessionId={
                                    activeSelectionSideChatSessionId
                                  }
                                  provider={activeTaskProvider ?? undefined}
                                  onSessionCreated={handleV4SessionCreated}
                                  onSessionDeleted={handleV4SessionDeleted}
                                  draftComposerHeader={draftComposerHeader}
                                  draftComposerFooter={draftComposerFooter}
                                  onPrimaryDraftDropTargetControllerChange={
                                    setDraftHeaderDropTargetController
                                  }
                                  gitSummary={gitState.summary}
                                  gitDirtyFileCount={gitDirtyFileCount}
                                  activeTaskChangeSummary={activeTaskChangeSummary}
                                  gitWorktreeReviewSourceId={gitWorktreeReviewSourceId}
                                  gitWorktreeChangeSummary={gitWorktreeChangeSummary}
                                  summaryPanelVariantOverride={summaryPanelVariantOverride}
                                  onSummaryPanelVariantOverrideChange={
                                    onSummaryPanelVariantOverrideChange
                                  }
                                  onRefreshGit={handleRefreshGit}
                                  onOpenGitReview={handleOpenGitReview}
                                  onPaneActiveSessionChange={handlePaneActiveSessionChange}
                                  onOpenBrowserUrl={handleOpenBrowserUrl}
                                  onOpenAutomationsMain={handleOpenAutomations}
                                  onOpenCodeViewer={handleOpenCodeViewer}
                                  onAutoOpenAssistantPptx={
                                    isDesktop ? handleAutoOpenAssistantPptx : undefined
                                  }
                                  onOpenBackgroundBash={handleOpenBackgroundBash}
                                  onOpenSubagentSession={handleOpenSubagentSession}
                                  onOpenSubagentDirectory={handleOpenSubagentDirectory}
                                  onSyncSubagentSessionTabs={handleSyncSubagentSessionTabs}
                                  onOpenSelectionSideChat={handleOpenSelectionSideChat}
                                  onOpenPlanDetail={handleOpenPlanDetail}
                                  onOpenWorkflowRun={handleOpenWorkflowRun}
                                  onOpenWorkflowArtifact={handleOpenWorkflowArtifact}
                                  onOpenWorkflowRunDirectory={handleOpenWorkflowRunDirectory}
                                  onOpenWorkflowActorSession={handleOpenWorkflowActorSession}
                                  onOpenWorkflowWorkspace={handleOpenWorkflowWorkspace}
                                  onOpenFileLink={handleOpenMarkdownFileLink}
                                  conversationFindQuery={conversationFindQuery}
                                  conversationFindActiveIndex={conversationFindActiveIndex}
                                  conversationFindNavigationRequestId={
                                    conversationFindNavigationRequestId
                                  }
                                  onConversationFindMatchStateChange={
                                    onConversationFindMatchStateChange
                                  }
                                  searchResultHighlightRequest={activeSearchResultHighlightRequest}
                                  onSearchResultHighlightDone={onSearchResultHighlightDone}
                                />
                              </ScopedErrorBoundary>
                            </div>
                          </main>
                        )}
                      </div>
                    </section>
                  </ResizablePanel>
                  {!isFullPageWorkspaceMainView(workspaceMainView) ? (
                    <AnimatedTerminalPanel
                      frameClassName="rounded-none border-0 border-t border-border"
                      services={services}
                      workspaceAbsPath={workspaceAbsPath}
                      workspaceIdentity={workspaceIdentity}
                      openWorkspaceKeys={openWorkspaceKeys}
                      isVisible={isTerminalVisible}
                      mountTerminal={bottomDockTargets === null}
                      panelRef={terminalPanelRef}
                      panelElementRef={terminalPanelElementRef}
                      onClose={() => setIsTerminalOpen(false)}
                      onOpenBrowserUrl={handleOpenBrowserUrl}
                    />
                  ) : null}
                </ResizablePanelGroup>
              </ResizablePanel>
              {/* Browser Guest Host It must be disconnected with the main viewing route, avoiding automations/plugin
                    Remove when switching Guest;During the screenshot request, the real panel can be synthesized from the upper layer to be temporary WebContents. */}
            </WorkspaceBodyPanelGroup>
              </div>
              <div
                ref={setFullWidthBottomHost}
                data-v4-full-width-bottom-host="true"
                data-active={fullWidthBottomBoundary !== null ? "true" : "false"}
                className={
                  fullWidthBottomBoundary !== null
                    ? "relative min-h-0 flex-1 overflow-hidden bg-background"
                    : "relative h-0 overflow-hidden"
                }
              />
            </div>
            </WorkspaceAreaDropLayer>
              </div>
              {/* Settings and Models render here, in the content column beside the one app sidebar and above the window-bottom status line. */}
              <div
                ref={registerSettingsHost}
                data-settings-host="true"
                className={cn(
                  "absolute inset-0 z-20 min-w-0 overflow-clip bg-background empty:hidden",
                  // With the sidebar hidden the page's bar clears the window controls and notification cluster.
                  !isSidebarVisible &&
                    (isMacDesktop && !isMacFullscreen
                      ? "[&_[data-window-bar]]:pl-[var(--desktop-top-overlay-inset,18.5rem)]"
                      : "[&_[data-window-bar]]:pl-[var(--desktop-top-overlay-inset,13.5rem)]"),
                )}
              />
            </div>
            {/* One quiet status line at the window's bottom edge across every destination; per-task telemetry scopes to the active task surface (specs/status-bar.md). */}
            <ScopedErrorBoundary scope="workspace-status-bar" variant="silent">
              <WorkspaceStatusBar
                workspacePath={workspaceAbsPath}
                workspaceIdentity={workspaceIdentity}
                taskId={
                  isWorkspaceVisible && !isFullPageWorkspaceMainView(workspaceMainView)
                    ? (activeTaskId ?? null)
                    : null
                }
                taskTitle={activeTaskTitle ?? undefined}
              />
            </ScopedErrorBoundary>
          </div>
          {bottomDockTargets && !isFullPageWorkspaceMainView(workspaceMainView) ? (
            <BottomPaneDock
              shell={workspaceShellElement}
              targets={bottomDockTargets}
              open={isTerminalOpen}
              services={services}
              workspaceAbsPath={workspaceAbsPath}
              workspaceIdentity={workspaceIdentity}
              openWorkspaceKeys={openWorkspaceKeys}
              onClose={() => setIsTerminalOpen(false)}
              onOpenBrowserUrl={handleOpenBrowserUrl}
            />
          ) : null}
        </div>
      </DesktopWindowFrame>
    </V4SplitPaneEntryProvider>
  );
});
