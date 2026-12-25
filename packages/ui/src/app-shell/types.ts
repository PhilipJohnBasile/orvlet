import type { CodePresentation } from "./workspaceMainPanelPlacement.js";
import type { BrowserNavigationRequest, RecentClosedSidePaneTab } from "@/hooks/useAppPanels.js";
import type { RemoteConnectionLogEntry } from "@/hooks/useRemoteConnectionLogs.js";
import type { AssistantPreviewCardsAutoOpenRequest } from "@/lib/assistantPreviewCards.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { AutomationsNavigationTab, OpenAutomationsMain } from "@/lib/taskNavigationHistory.js";
import type {
  BrowserSidePaneMetadata,
  OpenBackgroundBashSideTabRequest,
  OpenScopedPlanDetailSideTabRequest,
  OpenScopedSubagentSideTabRequest,
  OpenScopedWorkflowActorSessionSideTabRequest,
  OpenScopedWorkflowArtifactSideTabRequest,
  OpenScopedWorkflowRunSideTabRequest,
  OpenScopedWorkflowWorkspaceSideTabRequest,
  OpenSelectionSideChatRequest,
  TreemappingSidePaneTab,
  WorkspaceSidePaneState,
} from "@/lib/workspaceSidePane.js";
import type { TaskFindDialogProps } from "@/quickpick/TaskFindDialog.js";
import type { WorkspaceOrvletUIState } from "@/store/orvletSessionStore.js";
import type {
  ComposerMentionPrefill,
  GroupedDraftTaskPlacement,
} from "@/store/orvletSessionStoreTypes.js";
import type { Theme } from "@/useTheme.js";
import type {
  ChatSearchResultHighlightRequest,
  ChatViewSummaryPanelVariant,
  ConversationFindMatchState,
} from "@/v4/legacyChatViewTypes.js";
import type { IServiceAccessor } from "@orvlet/services";
import type { ModelSelection } from "@orvlet/shared";
import type {
  DesktopWindowChromeState,
  GitChangeSourceId,
  RemoteTarget,
  RemoteWorkspaceSessionEntry,
  SessionCreateSource,
  UserInfo,
  OrvletProvider,
  OrvletTaskMeta,
  OrvletTaskRuntimeStatus,
} from "@orvlet/shared";
import type { RefObject } from "react";

export interface WorkspaceShellOrvletState {
  activeTaskId: WorkspaceOrvletUIState["activeTaskId"];
  draftFocusVersion: WorkspaceOrvletUIState["draftFocusVersion"];
  modelSwitchPending: WorkspaceOrvletUIState["modelSwitchPending"];
  modelSwitchStage: WorkspaceOrvletUIState["modelSwitchStage"];
  selectedProvider: WorkspaceOrvletUIState["selectedProvider"];
  optimisticTaskListByTaskId: WorkspaceOrvletUIState["optimisticTaskListByTaskId"];
  workspaceInit: WorkspaceOrvletUIState["workspaceInit"];
  taskStatus: OrvletTaskRuntimeStatus;
  taskError: string | null;
}

export interface CreateTaskOptions {
  /** Exceptional pre-fills can only be submitted to the same new-task target as the analysis Skill. */
  expectedWorkspaceKey?: string;
  provider?: OrvletProvider;
  groupedDraftPlacement?: GroupedDraftTaskPlacement;
  createSource?: SessionCreateSource;
  /** The new-draft entry box pre-fills the text; it only writes the draft and does not send automatically. */
  initialPrompt?: string;
  /** and the canonical structure of initialPrompt mentioned above; for editor display only. */
  initialPromptMention?: ComposerMentionPrefill;
  /** Quick Entry (specs/desktop-windows.md): send `initialPrompt` once the draft composer is ready. */
  submitInitialPrompt?: boolean;
  /** Which new task is in the workspace; absent when there is no active workspace. */
  targetWorkspace?: {
    workspacePath: string;
    workspaceIdentity?: string;
    /** Exact connected Host for a remote task; never inferred from the path. */
    remoteSessionId?: string;
    /** Credential-free snapshot used by the new workspace tab's reconnect lifecycle. */
    remoteTarget?: RemoteTarget;
  };
  /** New Temporary Chat (specs/temporary-chat.md): the draft is never saved. */
  temporary?: boolean;
  /** The draft's model (retry from a checkpoint, specs/trajectory-time-travel-row3408.md). */
  modelSelection?: ModelSelection;
  /** The draft's main agent profile (same retry). */
  agentProfile?: { profileId: string; profileName: string };
}

export type CreateTaskRequest = OrvletProvider | CreateTaskOptions;

export interface AppProps {
  services: IServiceAccessor;
  onConnectRemote: (options: RemoteTarget, requestId?: string) => Promise<string>;
  onSelectRemoteProject: (
    sessionId: string,
    path: string,
    localWorkspacePath?: string,
  ) => Promise<void>;
  onCancelRemoteProject: (sessionId: string) => Promise<void>;
  onReconnectRemoteWorkspace: (workspaceKey: string) => Promise<void>;
  onLogout?: () => void;
  onLogin?: () => void;
  user?: UserInfo | null;
  reconnectingRemoteWorkspaceKeys: string[];
  remoteWorkspaceErrorByWorkspaceKey: Record<string, string>;
  reconnectingRemoteWorkspaceLogsByWorkspaceKey?: Record<string, RemoteConnectionLogEntry[]>;
  remoteConnectionLogs?: RemoteConnectionLogEntry[];
  onCreateTask: (request?: CreateTaskRequest) => void;
  onCreateConversationTask?: () => void;
  onResolveConversationWorkspace?: () => Promise<string>;
  onOpenWorkspace: () => void;
  onOpenFolderFromWorkspaceMenu: () => void;
  /** Opens/adds a validated local project folder dropped onto the sidebar. */
  onOpenProjectFolderPath?: (path: string) => Promise<void> | void;
  onOpenRemoteWorkspace?: () => void;
  onCreateScratchWorkspace: (name: string) => Promise<string | null>;
  remoteConnectionInProgress?: boolean;
  onReturnToWorkspace?: () => void;
  allowOpenWorkspace?: boolean;
  allowRemoteWorkspace?: boolean;
  remoteWorkspaceSessions?: RemoteWorkspaceSessionEntry[];
  workspaceAbsPath: string;
  workspaceRemoteSessionId?: string;
  workspaceIdentity?: string;
  isWorkspaceVisible?: boolean;
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  supportsEmbeddedBrowser?: boolean;
}

export interface GitChangeSummary {
  added: number;
  removed: number;
}

export type WorkspaceMainView =
  | "chat"
  | "automations"
  | "plugin-store"
  | "agent-manager"
  | "studio"
  | "work-chat"
  | "rooms"
  | "council"
  | "parity-ledger"
  | "remote-files"
  // A project that is still being cloned (row 3037, specs/repository-clone-and-discovery.md).
  | "pending-clone";

/** Full-page views replace the conversation, its header and the terminal (specs/agent-manager.md). */
export function isFullPageWorkspaceMainView(view: WorkspaceMainView): boolean {
  return view !== "chat";
}

export interface WorkspaceShellLayoutProps extends AppProps {
  workspaceReadOnlyReason?: string;
  workspaceMainView: WorkspaceMainView;
  codePresentation: CodePresentation | null;
  onCodePresentationChange: (presentation: CodePresentation | null) => void;
  pluginStoreOpenVersion: number;
  /** Called when the sidebar is used while Settings is open, so Settings closes first. */
  onSidebarUsedFromSettings?: () => void;
  openAutomationId: string | null;
  openAutomationTab: AutomationsNavigationTab | null;
  onWorkspaceMainViewChange: (view: WorkspaceMainView) => void;
  onOpenAutomationConsumed: () => void;
  handleOpenAutomations: OpenAutomationsMain;
  handleOpenPluginStore: () => void;
  handleManageInstalledPlugins: () => void;
  workspaceShellOrvletState: WorkspaceShellOrvletState;
  theme: Theme;
  isMacFullscreen: boolean;
  desktopWindowChromeState: DesktopWindowChromeState | null;
  macWindowControlsLeftPaddingPx: number;
  sidebarContainerRef: RefObject<HTMLElement | null>;
  toggleSidebarShortcutLabel: string;
  newTaskShortcutLabel: string;
  goBackShortcutLabel: string;
  goForwardShortcutLabel: string;
  toggleSidePaneShortcutLabel: string;
  canGoBack: boolean;
  canGoForward: boolean;
  canTaskNavBack: boolean;
  canTaskNavForward: boolean;
  isTerminalOpen: boolean;
  isSidebarVisible: boolean;
  isBrowserOpen: boolean;
  supportsEmbeddedBrowser: boolean;
  isGitOpen: boolean;
  isWorkChatOpen: boolean;
  isSidePaneOpen: boolean;
  summaryPanelVariantOverride: ChatViewSummaryPanelVariant | null;
  onSummaryPanelVariantOverrideChange: (variant: ChatViewSummaryPanelVariant | null) => void;
  sidePaneState: WorkspaceSidePaneState | null;
  recentClosedSidePaneTabs: RecentClosedSidePaneTab[];
  shellPanelIds: string[];
  projectName: string;
  workspaceTabs: Array<{
    workspacePath: string;
    label: string;
    remoteSessionId?: string;
    remoteTarget?: import("@orvlet/shared").RemoteTarget;
    workspaceIdentity?: string;
    workspacePurpose?: import("@orvlet/shared").WorkspacePurpose;
    localWorkspacePath?: string;
    availability?: import("@/store/tabStore.js").WorkspaceAvailability;
  }>;
  activeTaskId: string | null;
  /** The right bar is keyed by conversation id: draft = draftSessionId, formal = activeTaskId (the two are equal). */
  sidePaneOwnerId: string | null;
  sidePaneTaskId: string | null;
  activeTraceId: string | null;
  activeSessionId: string | null;
  activeTaskProvider: OrvletProvider | null;
  resolvedActiveTaskMeta?: OrvletTaskMeta | null;
  activeTaskTitle: string;
  activeTaskChangeSummary: ReturnType<
    typeof import("@/lib/taskChangeSummary.js").getTaskChangeSummary
  >;
  gitWorktreeReviewSourceId: GitChangeSourceId | null;
  gitWorktreeChangeSummary: GitChangeSummary;
  activeGitSourceId: GitChangeSourceId;
  /** A host commit link the app resolved in this workspace; the pane owns applying it. */
  requestedReviewCommit: { workspaceKey: string; repositoryPath: string; remoteSessionId?: string; commit: string; requestId: number } | null;
  onReviewCommitConsumed: (requestId: number) => void;
  gitState: ReturnType<typeof import("@/hooks/useGitRepository.js").useGitRepository>;
  browserNavigationRequest: BrowserNavigationRequest | null;
  browserRestoreUrls: Record<string, string>;
  taskNativeSessionLogFile: ReturnType<
    typeof import("@/hooks/useTaskNativeSessionLogFile.js").useTaskNativeSessionLogFile
  >;
  taskSessionFile: ReturnType<
    typeof import("@/hooks/useTaskSessionFilePath.js").useTaskSessionFilePath
  >;
  testMessages: import("@/lib/taskChatMessageTypes.js").TaskChatMessage[] | null;
  conversationFindActiveIndex: number;
  conversationFindNavigationRequestId: number;
  conversationFindQuery: string;
  onConversationFindMatchStateChange: (state: ConversationFindMatchState) => void;
  searchResultHighlightRequest?: ChatSearchResultHighlightRequest | null;
  onSearchResultHighlightDone?: (requestId: number) => void;
  fileChangeFindActiveIndex: number;
  fileChangeFindNavigationRequestId: number;
  fileChangeFindQuery: string;
  onFileChangeFindMatchCountChange: (count: number) => void;
  reloadSessionDisabled: boolean;
  reloadSessionPending: boolean;
  handleReloadSession: (options?: {
    resumeTaskId?: string | null;
    provider?: OrvletProvider | null;
  }) => Promise<void>;
  handleSelectTask: (
    targetWorkspacePath: string,
    taskId: string,
    targetWorkspaceIdentity?: string,
    expectedUnreadAt?: number,
  ) => void;
  handleTaskNavBack: () => void;
  handleTaskNavForward: () => void;
  handleStartDraftInWorkspace: (
    targetWorkspacePath: string,
    targetWorkspaceIdentity?: string,
    targetWorkspacePurpose?: import("@orvlet/shared").WorkspacePurpose,
    createSource?: SessionCreateSource,
  ) => void;
  handleOpenCommandCenter: () => void;
  handleRefreshGit: () => void;
  handleBrowserUrlChange: (tabId: string, url: string) => void;
  handleBrowserPageMetadataChange: (tabId: string, metadata: BrowserSidePaneMetadata) => void;
  handleToggleSidebar: () => void;
  handleToggleTerminal: () => void;
  handleToggleBrowser: () => void;
  handleOpenBrowserTab: () => void;
  /** Opens an explicitly temporary signed-out browser session (specs/browser-use.md). */
  handleOpenTemporarySession: () => Promise<void> | void;
  /** Ends a temporary session this window opened; Main discards its storage. */
  handleEndTemporarySession: (partition: string) => Promise<void> | void;
  handleOpenTreemapping: (source?: TreemappingSidePaneTab["source"]) => void;
  handleOpenWhiteboard: () => void;
  handleOpenDeveloperTools: () => void;
  handleOpenRunDebug: () => void;
  handleOpenFindInFiles: () => void;
  handleOpenSpecs: () => void;
  handleOpenNotes: () => void;
  handleOpenTerminalTab: () => void;
  /** Clears a terminal tab's one-time prefill after its PTY accepted the command (row 3197). */
  handleTerminalInitialInputConsumed: (tabId: string) => void;
  handleToggleGit: () => void;
  handleToggleWorkChat: () => void;
  handleOpenWorkChatPane: () => void;
  handleOpenGitReview: (sourceId?: GitChangeSourceId) => void;
  handleToggleSidePane: () => void;
  handleOpenBrowserUrl: (url: string) => void;
  handleOpenCodeViewer: (source: CodeViewerSource, options?: { preview?: boolean }) => void;
  handleAutoOpenAssistantPptx: (request: AssistantPreviewCardsAutoOpenRequest) => void;
  handleOpenBackgroundBash: (request: OpenBackgroundBashSideTabRequest) => void;
  /** specs/background-tasks.md */
  handleOpenBackgroundTasks: (
    request: import("@/lib/workspaceSidePane.js").OpenBackgroundTasksSideTabRequest,
  ) => void;
  /** specs/agent-office.md */
  handleOpenAgentOffice: (
    request: import("@/lib/workspaceSidePane.js").OpenAgentOfficeSideTabRequest,
  ) => void;
  handleOpenTerminalAt: (
    cwd: string,
    options?: {
      handoffId?: string;
      title?: string;
      region?: "upper" | "lower";
      /** A command line typed at the new shell's prompt, never executed (row 3197). */
      initialInput?: string;
    },
  ) => void;
  /** specs/side-pane-layout.md */
  handleSplitSidePane: (
    direction: "horizontal" | "vertical",
    anchor?: import("@/lib/sidePaneRegions.js").SidePaneRegion,
  ) => void;
  handleFocusSidePaneRegion: (region: import("@/lib/sidePaneRegions.js").SidePaneRegion) => void;
  handleResizeSidePaneSplit: (splitId: string, ratio: number) => void;
  handleCloseSidePaneRegion: (region: import("@/lib/sidePaneRegions.js").SidePaneRegion) => void;
  handleMoveSidePaneTab: (
    tabId: string,
    region: import("@/lib/sidePaneRegions.js").SidePaneRegion,
    beforeTabId?: string | null,
  ) => void;
  handleCloseSidePaneLowerRegion: () => void;
  handleOpenSubagentSession: (request: OpenScopedSubagentSideTabRequest) => void;
  handleOpenSubagentDirectory: (
    request: import("@/lib/workspaceSidePane.js").OpenScopedSubagentDirectorySideTabRequest,
  ) => void;
  handleSyncSubagentSessionTabs: (
    request: import("@/lib/workspaceSidePane.js").SyncSubagentSessionTabsRequest,
  ) => void;
  handleOpenSelectionSideChat: (request: OpenSelectionSideChatRequest) => void;
  handleOpenPlanDetail: (request: OpenScopedPlanDetailSideTabRequest) => void;
  handleOpenWorkflowRun: (request: OpenScopedWorkflowRunSideTabRequest) => void;
  handleOpenWorkflowRunDirectory: (
    request: import("@/lib/workspaceSidePane.js").OpenScopedWorkflowRunDirectorySideTabRequest,
  ) => void;
  handleOpenWorkflowActorSession: (request: OpenScopedWorkflowActorSessionSideTabRequest) => void;
  handleOpenWorkflowWorkspace: (request: OpenScopedWorkflowWorkspaceSideTabRequest) => void;
  handleOpenWorkflowArtifact: (request: OpenScopedWorkflowArtifactSideTabRequest) => void;
  handleCloseCodeViewer: () => void;
  handleCloseGit: () => void;
  handleActivateSidePaneTab: (tabId: string) => void;
  handleReorderSidePaneTab: (activeTabId: string, overTabId: string) => void;
  handleCloseSidePaneTab: (tabId: string) => void;
  handleCloseOtherSidePaneTabs: (tabId: string) => void;
  /** Turns a preview tab into a normal tab (specs/side-pane-preview-tab.md). */
  handleKeepSidePaneTab?: (tabId: string) => void;
  handleCloseAllSidePaneTabs: () => void;
  handleReopenClosedSidePaneTab: (tabId: string) => void;
  handleBrowserNavigationRequestHandled: (requestId: string) => void;
  setIsTerminalOpen: (open: boolean) => void;
  setGitSelectedSourceId: (value: GitChangeSourceId) => void;
  taskFindDialogProps: TaskFindDialogProps;
}
