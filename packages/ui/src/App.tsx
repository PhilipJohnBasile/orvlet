import { useExperimentalWorkspaceTools } from "@/hooks/useSettingService.js";
import { buildTriagePlaybook } from "@orvlet/shared/triage-playbook";
import { requestOpenTriageDraft } from "@/lib/triageEvents.js";
import { RUN_IN_TERMINAL_EVENT } from "@/git-action-menu/gitAuthProblem.js";
import { runAppKeyboardCommand } from "@/hooks/useAppKeyboard.js";
import { sendTextToTerminal, terminalInstanceRegistry } from "@/terminal/terminalInstanceRegistry.js";
import { useAttentionSwitcherStore } from "@/lib/attentionSwitcherStore.js";
import { SourceFileOpenerProvider } from "@/artifacts/SourceFileOpenerContext.js";
/* eslint-disable max-lines -- App currently centralizes workspace-level navigation, Git data derivation, and shell wiring; the side pane memory bridge will be removed, and the remaining parts will be refactored separately along shell boundaries. */
import { usePendingCloneStore } from "@/store/pendingCloneStore.js";
import { useNotificationCenterStore } from "@/notification-center/notificationCenterStore.js";
import { hasTerminalSettingsRequest, observeTerminalSettingsRequest } from "@/lib/terminalSettingsRequest.js";
import { requestCycleTranscriptView } from "@/lib/transcriptViewShortcut.js";
import { onChatHighlightRequest } from "@/lib/chatHighlightBus.js";
import { useWorkspaceAppControl } from "@/app-control/useWorkspaceAppControl.js";
import { WorkspaceShellLayout } from "@/app-shell/WorkspaceShellLayout.js";
import { promoteCodePresentation, resolveCodePresentation, type CodePresentation } from "@/app-shell/workspaceMainPanelPlacement.js";
import { isLocalAuthoringTarget, requestProjectAuthoring } from "@/project-authoring/projectAuthoringRequests.js";
import { requestGitWorkbench } from "@/git-graph/gitWorkbenchRequests.js";
import { requestProjectStatePurge } from "@/settings/ProjectStatePurgeSetting.js";
import { requestLocalFileSearch } from "@/local-search/LocalFileSearchDialog.js";
import { requestQuickOpen } from "@/quick-open/quickOpenModel.js";
import type { AppProps, WorkspaceMainView } from "@/app-shell/types.js";
import { useAppChromeState } from "@/app-shell/useAppChromeState.js";
import { useTaskSidePaneMemoryBridge } from "@/app-shell/useTaskSidePaneMemoryBridge.js";
import { useWorkspaceMainViewSettingsExit } from "@/app-shell/useWorkspaceMainViewSettingsExit.js";
import { useWorkspaceSessionReload } from "@/app-shell/useWorkspaceSessionReload.js";
import { useWorkspaceShellLifecycle } from "@/app-shell/useWorkspaceShellLifecycle.js";
import { useWorkspaceShellOrvletState } from "@/app-shell/useWorkspaceShellOrvletState.js";
import {
  useWorkspaceTaskNavigation,
  type AutomationsNavigationTarget,
} from "@/app-shell/useWorkspaceTaskNavigation.js";
import { resolveAppWorkspaceRpcTarget } from "@/app-shell/workspaceRpcTarget.js";
import { documentScanAvailable } from "@/document-scan/useDocumentScan.js";

const CommandCenterDialog = lazy(() =>
  import("@/command-center/CommandCenterDialog.js").then((m) => ({ default: m.CommandCenterDialog })),
);
const DocumentComparisonDialog = lazy(() =>
  import("@/document-comparison/DocumentComparisonDialog.js").then((m) => ({
    default: m.DocumentComparisonDialog,
  })),
);
const DocumentScanDialog = lazy(() =>
  import("@/document-scan/DocumentScanDialog.js").then((m) => ({ default: m.DocumentScanDialog })),
);
import { useAppKeyboard } from "@/hooks/useAppKeyboard.js";
import { useNumberedMenuSelection } from "@/lib/numberedMenuSelection.js";
import { requestRestoreClearedDraft, watchTaskCloseForClearedDrafts } from "@/v4/composer/clearedDraftSlot.js";
import { ResumeAtResetClock } from "@/v4/ResumeAtReset.js";
import { useOpenTaskTabsStore } from "@/lib/openTaskTabs.js";
import { LeaderKeyOverlay } from "@/shortcuts/LeaderKeyOverlay.js";
import { TaskQuickCommands } from "@/app-shell/TaskQuickCommands.js";
import { useThemePreferenceSettingsSync } from "@/hooks/useThemePreferenceSettingsSync.js";
import { usePersonalPreferencesSync } from "@/hooks/usePersonalPreferencesSync.js";
import { useAppBackgroundSync } from "@/hooks/useAppBackgroundSync.js";
import { FolderTrustPrompt } from "@/FolderTrustPrompt.js";
import { SafeModeBanner } from "@/SafeModeBanner.js";
import { GitRepositoryTrustPrompt } from "@/GitRepositoryTrustPrompt.js";
import { McpBundleOpenFileHost } from "@/settings/McpBundleOpenFileHost.js";
import { OrvletLinkHost } from "@/sharing/OrvletLinkHost.js";
import { useAppPanels } from "@/hooks/useAppPanels.js";
import { useEnsureWorkspaceMcpLoaded } from "@/hooks/useEnsureWorkspaceMcpLoaded.js";
import { useGitAutoRefresh } from "@/hooks/useGitAutoRefresh.js";
import { useGitAutoFetch } from "@/hooks/useGitAutoFetch.js";
import { useGitRepository } from "@/hooks/useGitRepository.js";
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { ArtifactOpenerProvider } from "@/artifacts/ArtifactOpenerContext.js";
import { ArtifactViewRequestHost } from "@/artifacts/ArtifactViewRequestHost.js";
import { requestOpenArtifactView } from "@/artifacts/artifactViewRequests.js";
import { docArtifactTargetForSource } from "@/doc-artifact/docArtifactEntry.js";
import { InitialDesignCanvasOpener } from "@/design-canvas/InitialDesignCanvasOpener.js";
import { DESIGN_CANVAS_TAB_TITLE } from "@/review/useReviewSlashCommands.js";
import { useWorkspaceTerminalTaskNotifications } from "@/hooks/useTaskNotifications.js";
import { useWorkspaceActiveTaskState } from "@/hooks/useWorkspaceActiveTaskState.js";
import {
  applyTranscriptMotion,
  isEditableFocus,
  isTranscriptSelectionActive,
  setTranscriptSelectionActive,
  toggleTranscriptSelectionExtending,
  type TranscriptMotion,
} from "@/lib/transcriptKeyboardSelection.js";
import { useAutoModeSetupStore } from "@/lib/autoModeSetupStore.js";
import { setPendingMcpPreset } from "@/lib/pendingMcpPreset.js";
import { useBaseWorkspaceServices, useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useReviewCommitLinks } from "@/GitPane/useReviewCommitLinks.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { AssistantPreviewCardsAutoOpenRequest } from "@/lib/assistantPreviewCards.js";
import {
  CLOSE_ACTIVE_CONTEXT_REQUEST_EVENT,
  getCloseActiveContextSidePaneTab,
} from "@/lib/closeActiveContext.js";
import { startMemoryDiagnosticsLogger } from "@/lib/memoryDiagnostics.js";
import { useTaskStatusAnnouncements } from "@/useTaskStatusAnnouncements.js";
import { useEditorWorkspaceCleanup } from "@/file-editor/useEditorWorkspaceCleanup.js";
import { getPathLeaf } from "@/lib/path.js";
import {
  addPluginStoreOpenListener,
  type PluginStoreOpenTarget,
} from "@/lib/pluginStoreNavigation.js";
import { runExportLogsAction } from "@/lib/exportLogsAction.js";
import { ORVLET_ISSUES_URL, ORVLET_PRODUCT_DOCS_URL } from "@/lib/productDocs.js";
import {
  resolveQuickPickConversationNavigation,
  selectQuickPickConversationTaskIds,
} from "@/lib/quickPickConversationNavigation.js";
import {
  setPendingSettingsPluginIntent,
  setPendingSettingsSection,
  type SettingsSectionId,
} from "@/lib/settingsNavigation.js";
import type { TaskChatMessage as TestChatMessage } from "@/lib/taskChatMessageTypes.js";
import { taskListE2EActions } from "@/lib/taskListE2EActions.js";
import { resolveWorkspaceSwitchDraftProvider } from "@/lib/workspaceDraftProvider.js";
import { getActiveSidePaneTab, isExperimentalWorkspaceTab } from "@/lib/workspaceSidePane.js";
import { findAgentComputerBrowserTab } from "@/computer-use/agentComputerScope.row1371.js";
import { runWorkspaceVisibleCommand } from "@/lib/workspaceVisibleCommand.js";
import { logger } from "@/logger.js";
import type { TaskFindDialogProps } from "@/quickpick/TaskFindDialog.js";
import { ColorThemeSwitcher } from "@/quickpick/ColorThemeSwitcher.js";
import { createQuickPickCommands } from "@/quickpick/quickPickCommands.js";
import { runSimulatorCommand, useSimulatorCommandAvailable } from "@/lib/simulatorCommandBridge.js";
import { runSidePaneCommand, useSidePaneCommandAvailable } from "@/lib/sidePaneCommandBridge.js";
import {
  changeTaskFindSelection,
  createTaskFindNavigationState,
  navigateTaskFindSelection,
} from "@/quickpick/taskFindNavigationState.js";
import { useShortcutCommandLabel } from "@/shortcuts/useShortcutBindings.js";
import { useProjectDisplayNames } from "@/hooks/useProjectDisplayNames.js";
import {
  addAutomationsOpenListener,
  consumePendingAutomationsOpen,
} from "@/lib/automationsNavigation.js";
import { useOrvletStore } from "@/store/StoreProvider.js";
import { useTabStore, useTabStoreApi } from "@/store/TabStoreProvider.js";
import { buildOrvletNewLink } from "@orvlet/shared";
import { findWorkspaceTabForOpenRequest, isWorkspaceReadOnly, isWorkspaceTab } from "@/store/tabStore.js";
import { findWorkspaceTabForPath } from "@/store/tabWorkspaceIdentity.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";
import { toast } from "@/components/ui/toast.js";
import { toggleVoiceModeFromShortcut } from "@/lib/voiceModeRegistry.js";
import { getVisibleTaskMetas, useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import type { TestActions } from "@/test-actions.js";
import { useTestActions } from "@/test-actions.js";
import { resolveTheme } from "@/useTheme.js";
import type {
  ChatSearchResultHighlightRequest,
  ChatViewSummaryPanelVariant,
  ConversationFindMatchState,
} from "@/v4/legacyChatViewTypes.js";
import { usePaneLayoutStore } from "@/v4/paneLayoutStore.js";
import { useWorkbenchGroupStore } from "@/v4/workbenchGroupStore.js";
import type { GitChangeSourceId, WorkspacePurpose } from "@orvlet/shared";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { installGlobalQuietScroll } from "@/lib/globalQuietScroll.js";
import { subscribeBackgroundActivityRequests } from "@/store/backgroundActivityRequests.js";
import { useShallow } from "zustand/react/shallow";
import { addOpenTaskForApprovalListener } from "@/lib/waitingApprovals.js";
import { activateSidebarTaskRow, collectAttentionTasks, pickNextAttentionTask } from "@/lib/taskAttentionNavigation.js";
import { tasksFromSessionsIndexes } from "@/lib/waitingApprovals.js";
import { listLiveSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";
import { listWindowControllerTaskListRegistries } from "@/v4/windowControllerTaskListRegistry.js";
import { resolveTaskNotificationTarget } from "@/root/taskNotificationTarget.js";
import { FeatureLessonsDialog } from "@/FeatureLessonsDialog.js";
import { CloneRepositoryDialog } from "@/repositories/CloneRepositoryDialog.js";
import { TerminalSettingsImportDialog } from "@/settings/TerminalSettingsImportDialog.js";
import { PresentationRedactionLayer } from "@/PresentationRedactionLayer.js";
import { KeyboardShortcutsDialog } from "@/KeyboardShortcutsDialog.js";
import { usePresentationModeSetting } from "@/hooks/usePresentationModeSetting.js";
import {
  NotificationActionHost,
  shouldMountNotificationActionHost,
} from "@/NotificationActionHost.js";
import { RemoteControlHost } from "@/remote-control/RemoteControlHost.js";
import { TaskShareHost } from "@/task-share/TaskShareHost.js";
import { McpBridgeHost } from "@/mcp-bridge/McpBridgeHost.js";
import { ApiToolHost } from "@/api-tools/ApiToolHost.js";
import { ApiVideoHost } from "@/api-tools/ApiVideoHost.js";
import { CollabHost } from "@/collab/CollabHost.js";
import { CollabPeerHost, useCollabPeerStore } from "@/collab/CollabPeerDialog.js";
import { ProjectShareHost } from "@/project-share/ProjectShareHost.js";
import { LanRelayHost } from "@/lan-relay/LanRelayHost.js";
import { useProjectShareStore } from "@/project-share/projectShareStore.js";
import { ComputerUsePreviewPanel } from "@/computer-use/ComputerUsePreviewPanel.js";
import { MessagingChannelsHost } from "@/messaging-channels/MessagingChannelsHost.js";
import { SpotlightTaskReporter } from "@/spotlight/SpotlightTaskReporter.js";
import {
  SPOTLIGHT_ITEM_UNAVAILABLE_MESSAGE,
  collectSpotlightTaskCandidates,
  resolveSpotlightContentTarget,
  type ResolvedSpotlightContentTarget,
} from "@/spotlight/spotlightContinuationResolver.js";
import { setPendingSpotlightKnowledgeCollection } from "@/spotlight/spotlightKnowledgeFocus.js";
import type { SpotlightContinuationTarget } from "@orvlet/shared/shortcuts-spotlight";
import { CompanionPetReporter } from "@/companion/CompanionPetReporter.js";
import { QuickQuoteToolbar } from "@/quick-quote/QuickQuoteToolbar.js";
import { EngineResourceHudHost } from "@/settings/model-library/EngineResourceHud.js";
import { useGitRepositoryFolder } from "@/hooks/useGitRepositoryFolder.js";
import { useDesktopTaskMenuSummarySync } from "@/hooks/useDesktopTaskMenuSummarySync.js";
import { dispatchTaskFindNavigate } from "@/lib/taskFindEvents.js";
import { requestPermissionShortcut } from "@/lib/permissionShortcuts.js";
import {
  requestAgentManagerApprovalShortcut,
  requestAgentManagerFocus,
} from "@/agent-manager/agentManagerEvents.js";
import { requestNewCouncil } from "@/council/councilNavigation.js";
import { requestNewRoom } from "@/rooms/roomsEvents.js";
import { requestConversationExportOrExplain } from "@/v4/ConversationExportDialog.js";
import { requestTaskOutputsOrExplain } from "@/deliverables/taskOutputsExplain.js";
import { FeedbackDialog } from "@/feedback/FeedbackDialog.js";
import { useSidePaneRegionLayoutStore } from "@/lib/sidePaneRegionLayoutStore.js";
import { requestOpenInEditor } from "@/lib/openInEditorRequest.js";
import { useWorkspaceSidePaneDock } from "@/hooks/useWorkspaceSidePaneDock.js";
import { requestPublishConversationOrExplain } from "@/publishing/publishRequests.js";
import { pickAndOpenReplayFile, requestTaskReplay } from "@/replay/replayRequests.js";
import { LastModelRequestDialogHost } from "@/session-diagnostics/LastModelRequestDialog.js";
import { ProviderRateLimitsDialogHost } from "@/session-diagnostics/ProviderRateLimitsDialog.js";
import { requestCheckpointTree } from "@/v4/checkpointTreeRequests.js";
import { addCodeReviewCommandListener, requestChangeReview } from "@/lib/changeReviewCommand.js";
import { isFocusInFileEditor } from "@/lib/fileEditor.js";
import { isFocusInTerminal, runFocusedTerminalSearch } from "@/terminal/terminalSearch.js";
import {
  requestFocusedAuxThreadFind,
  requestFocusedAuxThreadFindStep,
} from "@/app-shell/auxThreadFind.js";
import { useTemporaryChatLifecycle } from "@/app-shell/temporaryChatLifecycle.js";
import { QuickEntryConversationHost } from "@/quick-entry/QuickEntryConversationHost.js";
import { requestModelLibraryTab } from "@/settings/model-library/modelLibraryTabRequest.js";
import { requestMarkdownViewToggle } from "@/markdownViewPrefs.js";
import {
  WorkspaceCouncilHeaderSlot,
  resolveCouncilWorkspaceScope,
  useLiveWorkbenchCouncilClient,
  useCouncilEgressFeed,
  useCouncilCloudSavingsFeed,
} from "@/workbench-council/index.js";

const EMPTY_RECONNECTING_REMOTE_WORKSPACE_LOGS_BY_WORKSPACE_KEY: NonNullable<
  AppProps["reconnectingRemoteWorkspaceLogsByWorkspaceKey"]
> = {};
const EMPTY_REMOTE_CONNECTION_LOGS: NonNullable<AppProps["remoteConnectionLogs"]> = [];
const EMPTY_REMOTE_WORKSPACE_SESSIONS: NonNullable<AppProps["remoteWorkspaceSessions"]> = [];

export function App({
  services,
  onConnectRemote,
  onSelectRemoteProject,
  onCancelRemoteProject,
  onReconnectRemoteWorkspace,
  reconnectingRemoteWorkspaceKeys,
  remoteWorkspaceErrorByWorkspaceKey,
  reconnectingRemoteWorkspaceLogsByWorkspaceKey = EMPTY_RECONNECTING_REMOTE_WORKSPACE_LOGS_BY_WORKSPACE_KEY,
  remoteConnectionLogs = EMPTY_REMOTE_CONNECTION_LOGS,
  onCreateTask,
  onCreateConversationTask,
  onResolveConversationWorkspace,
  onOpenWorkspace,
  onOpenFolderFromWorkspaceMenu,
  onOpenProjectFolderPath,
  onOpenRemoteWorkspace,
  onCreateScratchWorkspace,
  remoteConnectionInProgress = false,
  onReturnToWorkspace,
  allowOpenWorkspace = true,
  allowRemoteWorkspace = true,
  remoteWorkspaceSessions = EMPTY_REMOTE_WORKSPACE_SESSIONS,
  workspaceAbsPath,
  workspaceRemoteSessionId,
  workspaceIdentity: explicitWorkspaceIdentity,
  isWorkspaceVisible = true,
  isDesktop,
  isMacDesktop,
  supportsEmbeddedBrowser: explicitSupportsEmbeddedBrowser,
}: AppProps) {
  // The displayed label comes from the shortcut's active tab (the tooltip updates synchronously after the user switches keys), without hard-coded key bindings.
  const toggleSidebarShortcutLabel = useShortcutCommandLabel("toggleSidebar");
  const newTaskShortcutLabel = useShortcutCommandLabel("newTask");
  const newTemporaryTaskShortcutLabel = useShortcutCommandLabel("newTemporaryTask");
  const openAgentManagerShortcutLabel = useShortcutCommandLabel("openAgentManager");
  const openStudioShortcutLabel = useShortcutCommandLabel("openStudio");
  const openNotificationCenterShortcutLabel = useShortcutCommandLabel("openNotificationCenter");
  const goBackShortcutLabel = useShortcutCommandLabel("navigateBack");
  const goForwardShortcutLabel = useShortcutCommandLabel("navigateForward");
  const toggleTerminalShortcutLabel = useShortcutCommandLabel("toggleTerminal");
  const toggleSidePaneShortcutLabel = useShortcutCommandLabel("toggleSidePane");
  const openWorkspaceShortcutLabel = useShortcutCommandLabel("openWorkspace");
  const openSettingsShortcutLabel = useShortcutCommandLabel("openSettings");
  const switchThemeShortcutLabel = useShortcutCommandLabel("switchTheme");
  const supportsEmbeddedBrowser = explicitSupportsEmbeddedBrowser ?? Boolean(isDesktop);
  const { intl, locale, setLocale } = useOrvletIntl();
  const isOfficeMode = useIsOfficeMode();
  const platform = usePlatform();
  // specs/support-bundle-row-1022.md: aggregate local usage for the optional bundle section.
  const loadSupportBundleUsage = useCallback(
    () =>
      services.usageStatsService.getAppUsageSnapshot({
        range: "30d",
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
    [services],
  );
  // Local-only renderer memory diagnostics: one gated sample every 60s per window, written to the
  // desktop log; on the web the log bridge is a no-op.
  // Screen-reader announcements of approvals and finished runs (specs/keyboard-navigation.md).
  useTaskStatusAnnouncements();
  // Closing a project drops the file editor's edit tracking and next-edit locations for it.
  useEditorWorkspaceCleanup();
  // Native scrollbars are transparent at rest and revealed by intent (specs/quiet-scrollbars.md).
  useEffect(() => installGlobalQuietScroll(document), []);
  useEffect(() => subscribeBackgroundActivityRequests(platform), [platform]);
  useEffect(() => {
    const memoryDiagnosticsLogger = startMemoryDiagnosticsLogger();
    return () => memoryDiagnosticsLogger.stop();
  }, []);
  const activeWorkspaceRpcTarget = useTabStore(
    useShallow((state) => {
      if (!state.activeTabId) {
        return {
          workspaceIdentity: undefined,
          remoteSessionId: undefined,
          remoteTarget: undefined,
        };
      }

      const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId);
      if (
        !activeTab ||
        !isWorkspaceTab(activeTab) ||
        activeTab.workspacePath !== workspaceAbsPath
      ) {
        return {
          workspaceIdentity: undefined,
          remoteSessionId: undefined,
          remoteTarget: undefined,
        };
      }

      return {
        workspaceIdentity: activeTab.workspaceIdentity,
        remoteSessionId: activeTab.remoteSessionId,
        remoteTarget: activeTab.remoteTarget,
      };
    }),
  );
  const workspaceRpcTarget = resolveAppWorkspaceRpcTarget({
    activeTarget: activeWorkspaceRpcTarget,
    explicitWorkspaceIdentity,
    explicitRemoteSessionId: workspaceRemoteSessionId,
  });
  // The Settings tab covered the workspace when the active tab was not the workspace tab.
  // Root must be used here to enter workspaceIdentity; otherwise the /home/... path will be interrupted when the cost-based workspace is preheating.
  const workspaceIdentity = workspaceRpcTarget.workspaceIdentity;
  const { resolve: resolveProjectName } = useProjectDisplayNames();
  const { rpcReady: workspaceRpcReady, services: workspaceServices, remoteSessionId: resolvedWorkspaceRemoteSessionId } = useWorkspaceServicesResolution(
    workspaceAbsPath,
    workspaceRpcTarget.remoteSessionId,
    workspaceIdentity,
    workspaceRpcTarget.remoteTarget,
  );
  const workspaceReadOnly = useTabStore((state) =>
    isWorkspaceReadOnly(state, workspaceAbsPath, workspaceIdentity),
  );
  // Recipes and project knowledge are local-project features (specs/recipes.md).
  const projectAuthoringTarget = useMemo(
    () =>
      workspaceAbsPath &&
      !workspaceRpcTarget.remoteTarget &&
      isLocalAuthoringTarget({ workspaceIdentity, remoteSessionId: workspaceRpcTarget.remoteSessionId ?? null })
        ? { workspacePath: workspaceAbsPath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }
        : null,
    [workspaceAbsPath, workspaceIdentity, workspaceRpcTarget.remoteSessionId, workspaceRpcTarget.remoteTarget],
  );
  const workspaceReadOnlyReason = workspaceReadOnly
    ? intl.formatMessage({ id: "workspaceSidebar.unavailableLocalDirectory" })
    : undefined;
  const { workspaceShellOrvletState, reloadSessionDisabled } = useWorkspaceShellOrvletState(
    workspaceAbsPath,
    workspaceIdentity,
  );
  const activeTaskId = workspaceShellOrvletState.activeTaskId;
  // The right bar is keyed by dialogue id: when the draft activeTaskId is null, use draftSessionId at the bottom.
  // (draftSessionId is stable; every new dialogue is unique; the first message becomes activeTaskId),
  // A new dialogue does not return to the previous dialogue; the draft remains a tab. After the draft is reverted, the tab is disconnected.
  const draftSessionId = useOrvletSessionStore(
    (state) => state.getWorkspaceState(workspaceAbsPath, workspaceIdentity).draftSessionId,
  );
  const workspaceKey = workspaceIdentity?.trim() || workspaceAbsPath;
  useWorkspaceSidePaneDock(workspaceKey);
  const isRemoteCouncilTarget = Boolean(
    workspaceIdentity?.trim() || resolvedWorkspaceRemoteSessionId || workspaceRpcTarget.remoteTarget,
  );
  const liveCouncilClient = useLiveWorkbenchCouncilClient({
    services: workspaceServices,
    fallbackServices: isRemoteCouncilTarget ? undefined : services,
    enabled: Boolean(workspaceAbsPath?.trim()) && workspaceRpcReady,
  });
  const councilWorkspaceScope = useMemo(
    () => resolveCouncilWorkspaceScope(workspaceAbsPath, workspaceIdentity),
    [workspaceAbsPath, workspaceIdentity],
  );
  const councilEgressInput = useCouncilEgressFeed(activeTaskId ?? undefined);
  const councilTokenSamples = useCouncilCloudSavingsFeed({
    workspacePath: workspaceAbsPath,
    workspaceIdentity,
    activeSessionId: activeTaskId,
  });
  const councilSlot = useMemo(
    () =>
      liveCouncilClient && councilWorkspaceScope ? (
        <WorkspaceCouncilHeaderSlot
          workspace={councilWorkspaceScope}
          runtimeClient={liveCouncilClient}
          {...(councilEgressInput ? { egressInput: councilEgressInput } : {})}
          {...(councilTokenSamples ? { tokenSamples: councilTokenSamples } : {})}
          {...(activeTaskId ? { activeSessionId: activeTaskId } : {})}
        />
      ) : undefined,
    [liveCouncilClient, councilWorkspaceScope, councilEgressInput, councilTokenSamples, activeTaskId],
  );
  const experimentalTools = useExperimentalWorkspaceTools();
  const [requestedMainView, setWorkspaceMainView] = useState<WorkspaceMainView>("chat");
  const workspaceMainView = !experimentalTools && (requestedMainView === "rooms" || requestedMainView === "work-chat") ? "chat" : requestedMainView;
  // A background clone's page opens when one starts or its sidebar row is chosen, and gives way to the chat once the
  // clone finished and its project is open (row 3037).
  const pendingCloneFocus = usePendingCloneStore((state) => state.focusVersion);
  const activePendingCloneState = usePendingCloneStore((state) => state.entries.find((entry) => entry.entryId === state.activeEntryId)?.state);
  useEffect(() => {
    if (pendingCloneFocus > 0) setWorkspaceMainView("pending-clone");
  }, [pendingCloneFocus]);
  useEffect(() => {
    if (activePendingCloneState === "succeeded") setWorkspaceMainView((view) => (view === "pending-clone" ? "chat" : view));
  }, [activePendingCloneState]);
  const [codePresentation, setCodePresentation] = useState<CodePresentation | null>(null);
  const effectiveCodePresentation = resolveCodePresentation(codePresentation, {
    workspaceKey,
    workspaceMainView,
  });
  const currentSidePaneOwnerId = activeTaskId ?? draftSessionId ?? null;
  const sidePaneOwnerId = effectiveCodePresentation
    ? effectiveCodePresentation.ownerTaskId
    : currentSidePaneOwnerId;
  const sidePaneTaskId = effectiveCodePresentation
    ? effectiveCodePresentation.activeTaskId
    : activeTaskId;
  useEffect(() => {
    setCodePresentation((current) => current?.workspaceKey === workspaceKey
      ? promoteCodePresentation(current, workspaceKey, activeTaskId)
      : null);
  }, [workspaceKey, activeTaskId]);
  const [summaryPanelVariantOverride, setSummaryPanelVariantOverride] =
    useState<ChatViewSummaryPanelVariant | null>(null);
  const draftFocusVersion = workspaceShellOrvletState.draftFocusVersion;
  const {
    isTerminalOpen,
    setIsTerminalOpen,
    sidePaneState,
    recentClosedSidePaneTabs: savedClosedTabs,
    isSidePaneCollapsed,
    setIsSidePaneCollapsed,
    isSidebarVisible,
    browserNavigationRequest,
    setBrowserNavigationRequest,
    handleOpenCodeViewer,
    handleOpenCodeViewers,
    handleOpenBrowserUrl,
    handleToggleBrowser,
    handleOpenBrowserTab,
    handleOpenTemporarySession,
    handleEndTemporarySession,
    handleToggleGit,
    handleOpenGit,
    handleToggleWorkChat,
    handleOpenWorkChatPane,
    handleOpenTreemapping,
    handleOpenWhiteboard,
    handleOpenDeveloperTools,
    handleOpenRunDebug,
    handleOpenFindInFiles,
    handleOpenSpecs,
    handleOpenNotes,
    handleOpenTerminalTab,
    handleTerminalInitialInputConsumed,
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
    handleOpenArtifact,
    handleToggleTerminal,
    handleToggleSidebar,
    handleToggleSidePaneCollapse,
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
    handleBrowserPageMetadataChange,
  } = useAppPanels({
    workspaceAbsPath,
    workspaceIdentity,
    workspaceRemoteSessionId,
    activeTaskId: sidePaneTaskId,
    sidePaneOwnerId,
    isDesktop,
    isWorkspaceVisible,
    supportsEmbeddedBrowser,
    platform,
    defaultWhiteboardNamePrefix: intl.formatMessage({
      id: "whiteboard.defaultName",
    }),
  });
  const recentClosedSidePaneTabs = useMemo(() => experimentalTools ? savedClosedTabs :
    savedClosedTabs.filter(({ tab }) => !isExperimentalWorkspaceTab(tab.type)), [experimentalTools, savedClosedTabs]);
  const notificationEnabled = useOrvletStore((s) => s.notificationEnabled);
  useWorkspaceTerminalTaskNotifications({
    workspacePath: workspaceAbsPath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(workspaceRemoteSessionId ? { endpointKey: workspaceRemoteSessionId } : {}),
    enabled: notificationEnabled,
    rpcReady: workspaceRpcReady,
    platform,
    formatMessage: intl.formatMessage,
  });
  const lastHandledDraftSidePaneCloseRef = useRef({
    workspaceKey,
    draftFocusVersion,
  });

  useEffect(() => {
    const previous = lastHandledDraftSidePaneCloseRef.current;
    if (previous.workspaceKey !== workspaceKey) {
      lastHandledDraftSidePaneCloseRef.current = {
        workspaceKey,
        draftFocusVersion,
      };
      return;
    }

    if (previous.draftFocusVersion === draftFocusVersion) {
      return;
    }

    lastHandledDraftSidePaneCloseRef.current = {
      workspaceKey,
      draftFocusVersion,
    };
    if (draftFocusVersion === 0) {
      return;
    }

    setCodePresentation(null);
    // A new task will only switch activeTaskId to draft; it will not trigger a workspace-level memory change in the side pane.
    // So use startDraft to add a version number unified across the right side panel, covering the buttons, menu, shortcuts, and remote control entries.
    const sidePaneTabCount = sidePaneState?.tabs.length ?? 0;
    if (!isSidePaneCollapsed) {
      logger.info(
        `[App] Remove the right-side panel when the new task is built workspace=${workspaceAbsPath} tabs=${sidePaneTabCount}`,
      );
      setIsSidePaneCollapsed(true);
    }
  }, [
    draftFocusVersion,
    isSidePaneCollapsed,
    setIsSidePaneCollapsed,
    sidePaneState,
    workspaceAbsPath,
    workspaceKey,
  ]);
  const [testMessages, setTestMessages] = useState<TestChatMessage[] | null>(null);
  const [isQuickPickOpen, setIsQuickPickOpen] = useState(false);
  const [isDocumentComparisonOpen, setIsDocumentComparisonOpen] = useState(false);
  const [isDocumentScanOpen, setIsDocumentScanOpen] = useState(false);
  const [isTaskFindOpen, setIsTaskFindOpen] = useState(false);
  const [isKeyboardShortcutsOpen, setIsKeyboardShortcutsOpen] = useState(false);
  const [isFeatureLessonsOpen, setIsFeatureLessonsOpen] = useState(false);
  const [isTerminalImportOpen, setIsTerminalImportOpen] = useState(false);
  const presentationModeSetting = usePresentationModeSetting();
  const [taskFindFocusRequestId, setTaskFindFocusRequestId] = useState(0);
  const [conversationFindState, setConversationFindState] = useState(createTaskFindNavigationState);
  const [conversationFindSearching, setConversationFindSearching] = useState(false);
  const [conversationFindMatchCount, setConversationFindMatchCount] = useState(0);
  const searchResultHighlightRequestIdRef = useRef(0);
  const meetingTranscriptRequestIdRef = useRef(0);
  const [searchResultHighlightRequest, setSearchResultHighlightRequest] =
    useState<ChatSearchResultHighlightRequest | null>(null);
  const [fileChangeFindState, setFileChangeFindState] = useState(createTaskFindNavigationState);
  const [fileChangeFindMatchCount, setFileChangeFindMatchCount] = useState(0);
  const [gitSelectedSourceId, setGitSelectedSourceId] = useState<GitChangeSourceId>("unstaged");

  const [gitRefreshVersion, setGitRefreshVersion] = useState(0);
  const { browserRestoreUrls, handleBrowserUrlChange } = useTaskSidePaneMemoryBridge({
    activeTaskId: sidePaneTaskId,
    gitSelectedSourceId,
    setGitSelectedSourceId,
    workspaceAbsPath,
    workspaceIdentity,
  });
  const theme = useOrvletStore((s) => s.theme);
  const setTheme = useOrvletStore((s) => s.setTheme);
  const {
    isMacFullscreen,
    desktopWindowChromeState,
    macWindowControlsLeftPaddingPx,
    sidebarContainerRef,
  } = useAppChromeState({
    isDesktop,
    isMacDesktop,
    platform,
  });
  const tabStoreApi = useTabStoreApi();
  const tabs = useTabStore((s) => s.tabs);
  const addTab = useTabStore((s) => s.addTab);
  const activateTabByPath = useTabStore((s) => s.activateTabByPath);

  const {
    resolvedActiveTaskMeta,
    activeTraceId,
    activeSessionId,
    activeTaskProvider,
    activeTaskChangeSummary,
    activeTaskTitle,
    taskNativeSessionLogFile,
    taskSessionFile,
  } = useWorkspaceActiveTaskState({
    workspaceAbsPath,
    activeTaskId,
    workspaceRemoteSessionId,
    workspaceIdentity,
    selectedProvider: workspaceShellOrvletState.selectedProvider,
    intl,
  });
  const workspaceTabs = useMemo(
    () =>
      tabs.filter(isWorkspaceTab).map((tab) => ({
        workspacePath: tab.workspacePath,
        label: tab.label,
        remoteSessionId: tab.remoteSessionId,
        remoteTarget: tab.remoteTarget,
        workspaceIdentity: tab.workspaceIdentity,
        workspacePurpose: tab.workspacePurpose,
        localWorkspacePath: tab.localWorkspacePath,
        availability: tab.availability,
      })),
    [tabs],
  );
  const commandCenterWorkspaceTabs = useMemo(() => tabs.filter(isWorkspaceTab), [tabs]);
  const activeSidePaneTab = useMemo(() => getActiveSidePaneTab(sidePaneState), [sidePaneState]);
  const computerPreviewScope = {
    sessionId: sidePaneOwnerId,
    workspaceKey,
    remoteSessionId: workspaceRemoteSessionId ?? null,
  };
  const computerBrowserTab = findAgentComputerBrowserTab(sidePaneState?.tabs ?? [], computerPreviewScope);
  const isBrowserOpen = activeSidePaneTab?.type === "browser";
  const isGitOpen = activeSidePaneTab?.type === "git";
  const isWorkChatOpen = activeSidePaneTab?.type === "work-chat";
  const hasGitTab = sidePaneState?.tabs.some((tab) => tab.type === "git") ?? false;
  const handleRefreshGit = useCallback(() => {
    setGitRefreshVersion((value) => value + 1);
  }, []);
  const openSettingsTab = useTabStore((state) => state.openSettingsTab);
  // Multi-folder projects (specs/multi-folder-projects.md): the Git panel shows one of the
  // project's folders at a time; the main folder unless the user picked another in the panel.
  const gitRepositoryFolder = useGitRepositoryFolder({ workspacePath: workspaceAbsPath, workspaceIdentity });
  const gitState = useGitRepository({
    workspacePath: gitRepositoryFolder.folder,
    activeTaskId,
    includeExtendedData: hasGitTab,
    // Key Logic: Real Git only when workspace of change, Git pane Open, or reboot when the user’s display point is updated.
    // task Change / last-turn Summary changes only update local derived data, no longer follow back Git the order.
    refreshToken: gitRefreshVersion,
    remoteSessionId: workspaceRpcTarget.remoteSessionId ?? null,
    remoteTarget: workspaceRpcTarget.remoteTarget,
    workspaceIdentity,
  });
  useGitAutoRefresh({
    workspacePath: gitRepositoryFolder.folder,
    workspaceIdentity,
    remoteSessionId: workspaceRpcTarget.remoteSessionId ?? null,
    gitSummary: gitState.summary,
    gitSummaryWorkspaceKey: gitState.workspaceKey,
    enabled: isWorkspaceVisible,
    onRefreshGit: handleRefreshGit,
  });
  useGitAutoFetch({
    workspacePath: gitRepositoryFolder.folder,
    workspaceIdentity,
    remoteSessionId: workspaceRpcTarget.remoteSessionId ?? null,
    enabled: isWorkspaceVisible,
    onFetched: handleRefreshGit,
  });
  const activeGitSourceId =
    gitState.sourceOptions.find((option) => option.id === gitSelectedSourceId)?.id ??
    gitState.sourceOptions[0]?.id ??
    "unstaged";
  const gitChangeSummaryBySourceId = useMemo(() => {
    // Key business logic: workspace header and Git pane It is based on the same source statistics
    // First, we have all the sources +/- Summary to stable display, avoiding disconnected display after different locations repeated calculations.
    return Object.fromEntries(
      gitState.sourceOptions.map((option) => {
        const dataset = gitState.datasets[option.id] ?? gitState.datasets.unstaged;
        const summary = dataset.sections
          .flatMap((section) => section.changes)
          .reduce(
            (result, change) => {
              result.added += change.added;
              result.removed += change.removed;
              return result;
            },
            { added: 0, removed: 0 },
          );
        return [option.id, summary];
      }),
    ) as Record<GitChangeSourceId, { added: number; removed: number }>;
  }, [gitState.datasets, gitState.sourceOptions]);
  const gitWorktreeChangeSummary = useMemo(() => {
    const unstaged = gitChangeSummaryBySourceId.unstaged ?? {
      added: 0,
      removed: 0,
    };
    const staged = gitChangeSummaryBySourceId.staged ?? {
      added: 0,
      removed: 0,
    };
    return {
      added: unstaged.added + staged.added,
      removed: unstaged.removed + staged.removed,
    };
  }, [gitChangeSummaryBySourceId]);
  const gitWorktreeReviewSourceId = useMemo<GitChangeSourceId | null>(() => {
    const unstaged = gitChangeSummaryBySourceId.unstaged ?? {
      added: 0,
      removed: 0,
    };
    const staged = gitChangeSummaryBySourceId.staged ?? {
      added: 0,
      removed: 0,
    };
    if (unstaged.added + unstaged.removed > 0) {
      return "unstaged";
    }
    if (staged.added + staged.removed > 0) {
      return "staged";
    }
    return null;
  }, [gitChangeSummaryBySourceId]);
  const handleOpenGitReview = useCallback(
    (sourceId?: GitChangeSourceId) => {
      if (workspaceReadOnlyReason) {
        return;
      }
      if (sourceId) {
        setGitSelectedSourceId(sourceId);
      }
      handleOpenGit();
    },
    [handleOpenGit, workspaceReadOnlyReason],
  );
  const openLinkedCommit = useCallback(() => handleOpenGitReview("commit"), [handleOpenGitReview]);
  const { command: reviewCommitRequest, consume: consumeReviewCommitRequest } = useReviewCommitLinks({
    workspacePath: workspaceAbsPath,
    repositoryPath: gitRepositoryFolder.folder,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(resolvedWorkspaceRemoteSessionId ? { remoteSessionId: resolvedWorkspaceRemoteSessionId } : {}),
    rpcReady: workspaceRpcReady,
    gitService: workspaceServices.gitService,
    openCommit: openLinkedCommit,
  });
  const isSidePaneOpen = !isSidePaneCollapsed;
  useEffect(() => {
    const handleCloseActiveContextRequest = (event: Event) => {
      const activeTab = getCloseActiveContextSidePaneTab({
        isWorkspaceVisible,
        isSidePaneCollapsed,
        sidePaneState,
      });
      if (!activeTab) {
        return;
      }

      // The table menu Cmd/Ctrl+W will come first main The process.
      // Here is visible workspace Layer stops the request, make sure the right side side pane when opened is closed active tab,
      // Not to give Root fallback Continue to close the entire window.
      event.preventDefault();
      handleCloseSidePaneTab(activeTab.id);
    };

    window.addEventListener(CLOSE_ACTIVE_CONTEXT_REQUEST_EVENT, handleCloseActiveContextRequest);
    return () => {
      window.removeEventListener(
        CLOSE_ACTIVE_CONTEXT_REQUEST_EVENT,
        handleCloseActiveContextRequest,
      );
    };
  }, [handleCloseSidePaneTab, isSidePaneCollapsed, isWorkspaceVisible, sidePaneState]);
  const handleToggleSidePane = useCallback(() => {
    // Interaction is explained: toggle panel Only right container visible, no hidden creation or toggle any tab.
    // No before tab The time will be diff/browser It is automatically opened, making the user just want to open side pane
    // But I got a new Browser or Review. The empty content is unified Open tab The empty hold.
    handleToggleSidePaneCollapse();
  }, [handleToggleSidePaneCollapse]);
  const runVisibleWorkspaceCommand = useCallback(
    (run: () => void) => {
      runWorkspaceVisibleCommand({
        isWorkspaceVisible,
        onReturnToWorkspace,
        run,
      });
    },
    [isWorkspaceVisible, onReturnToWorkspace],
  );
  const handleCreateTaskIfWritable = useCallback(
    (request?: Parameters<typeof onCreateTask>[0]) => {
      if (!workspaceReadOnlyReason) {
        onCreateTask(request);
      }
    },
    [onCreateTask, workspaceReadOnlyReason],
  );
  const handleToggleTerminalIfWritable = useCallback(() => {
    if (!workspaceReadOnlyReason) {
      handleToggleTerminal();
    }
  }, [handleToggleTerminal, workspaceReadOnlyReason]);
  // Row 2942: Settings > Terminal asks for the terminal panel (then its header menu opens itself); open it only if it is closed.
  const terminalOpenRef = useRef(isTerminalOpen);
  terminalOpenRef.current = isTerminalOpen;
  const toggleTerminalRef = useRef(handleToggleTerminalIfWritable);
  toggleTerminalRef.current = handleToggleTerminalIfWritable;
  useEffect(
    () =>
      observeTerminalSettingsRequest(() => {
        if (hasTerminalSettingsRequest() && !terminalOpenRef.current) toggleTerminalRef.current();
      }),
    [],
  );
  const handleOpenTerminalTabIfWritable = useCallback(() => {
    if (!workspaceReadOnlyReason) {
      handleOpenTerminalTab();
    }
  }, [handleOpenTerminalTab, workspaceReadOnlyReason]);
  // "Run in terminal" from the GitHub / push authentication dialog (specs/git-auth-problem-dialog.md): type the command into the
  // newest terminal, opening one first when none is open.
  useEffect(() => {
    const onRun = (event: Event) => {
      const command = (event as CustomEvent<string>).detail;
      if (typeof command !== "string" || !command || workspaceReadOnlyReason) return;
      const send = () => {
        const target = terminalInstanceRegistry.list().at(-1);
        if (!target) return false;
        sendTextToTerminal(target, command, { run: true });
        return true;
      };
      if (send()) return;
      handleOpenTerminalTab();
      // A new terminal registers before its shell is ready for input: give it a moment, then type.
      const unsubscribe = terminalInstanceRegistry.subscribe(() => {
        if (terminalInstanceRegistry.list().length === 0) return;
        unsubscribe();
        window.setTimeout(send, 1_500);
      });
      window.setTimeout(unsubscribe, 15_000);
    };
    window.addEventListener(RUN_IN_TERMINAL_EVENT, onRun);
    return () => window.removeEventListener(RUN_IN_TERMINAL_EVENT, onRun);
  }, [handleOpenTerminalTab, workspaceReadOnlyReason]);
  const handleOpenGitIfWritable = useCallback(() => {
    if (!workspaceReadOnlyReason) {
      handleOpenGit();
    }
  }, [handleOpenGit, workspaceReadOnlyReason]);
  // `/code-review` from a task of the shown workspace (specs/change-review.md, "Findings card").
  useEffect(
    () =>
      addCodeReviewCommandListener((workspaceKey) => {
        const shownKey = workspaceIdentity?.trim() || workspaceAbsPath;
        if (!shownKey || workspaceKey !== shownKey || workspaceReadOnlyReason) return false;
        runVisibleWorkspaceCommand(() => {
          handleOpenGitIfWritable();
          requestChangeReview(shownKey);
        });
        return true;
      }),
    [handleOpenGitIfWritable, runVisibleWorkspaceCommand, workspaceAbsPath, workspaceIdentity, workspaceReadOnlyReason],
  );
  const handleToggleGitIfWritable = useCallback(() => {
    if (!workspaceReadOnlyReason) {
      handleToggleGit();
    }
  }, [handleToggleGit, workspaceReadOnlyReason]);
  const handleOpenCodeViewerIfWritable = useCallback(
    (...args: Parameters<typeof handleOpenCodeViewer>) => {
      if (workspaceReadOnlyReason) return;
      const [source, options] = args;
      const doc = docArtifactTargetForSource(source);
      if (doc && activeTaskId && workspaceAbsPath) {
        handleOpenArtifact({
          taskId: activeTaskId,
          workspacePath: workspaceAbsPath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
          target: doc,
        });
        return;
      }
      handleOpenCodeViewer(source, options);
    },
    [activeTaskId, handleOpenArtifact, handleOpenCodeViewer, workspaceAbsPath, workspaceIdentity, workspaceReadOnlyReason, workspaceRemoteSessionId],
  );
  const handleAutoOpenAssistantPptx = useCallback(
    (request: AssistantPreviewCardsAutoOpenRequest) => {
      if (!isDesktop || workspaceReadOnlyReason) {
        return;
      }
      handleOpenCodeViewers(request.sources);
    },
    [handleOpenCodeViewers, isDesktop, workspaceReadOnlyReason],
  );
  const handleOpenTreemappingIfWritable = useCallback(
    (...args: Parameters<typeof handleOpenTreemapping>) => {
      if (!workspaceReadOnlyReason) {
        handleOpenTreemapping(...args);
      }
    },
    [handleOpenTreemapping, workspaceReadOnlyReason],
  );
  const projectName = resolveProjectName(
    { workspaceIdentity, workspacePath: workspaceAbsPath },
    getPathLeaf(workspaceAbsPath),
  );
  const transcriptSelectionHandlers = useMemo(() => {
    const motion = (name: TranscriptMotion) => () => {
      if (isEditableFocus()) return;
      if (!isTranscriptSelectionActive()) {
        toast(intl.formatMessage({ id: "transcriptSelection.needsOn" }, { shortcut: "Ctrl+Alt+T" }));
        return;
      }
      if (!applyTranscriptMotion(name)) toast(intl.formatMessage({ id: "transcriptSelection.noTranscript" }));
    };
    return {
      transcriptSelectionToggle: () => {
        if (isEditableFocus()) (document.activeElement as HTMLElement | null)?.blur();
        const next = !isTranscriptSelectionActive();
        setTranscriptSelectionActive(next);
        toast(intl.formatMessage({ id: next ? "transcriptSelection.on" : "transcriptSelection.off" }));
      },
      transcriptSelectionExtend: () => {
        if (!isTranscriptSelectionActive()) return;
        toast(intl.formatMessage({ id: toggleTranscriptSelectionExtending() ? "transcriptSelection.extending" : "transcriptSelection.moving" }));
      },
      transcriptWordBack: motion("wordBack"),
      transcriptWordForward: motion("wordForward"),
      transcriptLineUp: motion("lineUp"),
      transcriptLineDown: motion("lineDown"),
      transcriptLineStart: motion("lineStart"),
      transcriptLineEnd: motion("lineEnd"),
      transcriptPageUp: motion("pageUp"),
      transcriptPageDown: motion("pageDown"),
    };
  }, [intl]);
  const handleOpenTaskFind = useCallback(() => {
    // Inside the file editor ⌘F / ⌘G belong to its own find bar (specs/file-editor.md), and inside
    // an integrated terminal to the terminal's find bar (specs/terminal-search.md).
    if (isFocusInFileEditor()) return;
    // Edit ▸ Find with the focus in a terminal opens that terminal's find bar.
    if (isFocusInTerminal()) {
      runFocusedTerminalSearch("open");
      return;
    }
    if (requestFocusedAuxThreadFind()) return;
    // Cmd/Ctrl+F The word is “seek dialogue” and has been misused before Cmd/Ctrl+P The file search entrance,
    // This causes users to quick pick The Point Find Or when pressing the shortcuts will jump to open the file. here it is divided into an independent state to avoid affecting the file search link.
    runVisibleWorkspaceCommand(() => {
      setTaskFindFocusRequestId((requestId) => requestId + 1);
      setIsTaskFindOpen(true);
    });
  }, [runVisibleWorkspaceCommand]);
  const handleTaskFindOpenChange = useCallback((open: boolean) => {
    setIsTaskFindOpen(open);
    if (!open) {
      setConversationFindState((state) => changeTaskFindSelection(state, "", -1));
      setConversationFindSearching(false);
      setConversationFindMatchCount(0);
      setFileChangeFindState((state) => changeTaskFindSelection(state, "", -1));
      setFileChangeFindMatchCount(0);
    }
  }, []);
  const handleConversationFindChange = useCallback((query: string, activeIndex: number) => {
    setConversationFindState((state) => changeTaskFindSelection(state, query, activeIndex));
  }, []);
  const handleConversationFindNavigate = useCallback((query: string, activeIndex: number) => {
    // At the time of single life/down/Enter They will return to the same index; The independent version ensures that repeated navigation continues to trigger rolling.
    setConversationFindState((state) => navigateTaskFindSelection(state, query, activeIndex));
  }, []);
  const handleConversationFindMatchStateChange = useCallback(
    (state: ConversationFindMatchState) => {
      setConversationFindSearching(state.searching === true);
      setConversationFindMatchCount(state.matchCount);
      if (state.activeIndex !== undefined) {
        setConversationFindState((current) =>
          changeTaskFindSelection(current, current.query, state.activeIndex ?? -1),
        );
      }
    },
    [],
  );
  const handleSearchResultHighlightRequest = useCallback(
    (request: Omit<ChatSearchResultHighlightRequest, "requestId">) => {
      searchResultHighlightRequestIdRef.current += 1;
      setSearchResultHighlightRequest({
        ...request,
        requestId: searchResultHighlightRequestIdRef.current,
      });
    },
    [],
  );
  useEffect(() => onChatHighlightRequest(handleSearchResultHighlightRequest), [handleSearchResultHighlightRequest]);
  const handleSearchResultHighlightDone = useCallback((requestId: number) => {
    setSearchResultHighlightRequest((current) =>
      current?.requestId === requestId ? null : current,
    );
  }, []);
  const handleFileChangeFindChange = useCallback((query: string, activeIndex: number) => {
    setFileChangeFindState((state) => changeTaskFindSelection(state, query, activeIndex));
  }, []);
  const handleFileChangeFindNavigate = useCallback((query: string, activeIndex: number) => {
    // The file change range may also be only one; repeated navigation must be re-started and focused on the same place.
    setFileChangeFindState((state) => navigateTaskFindSelection(state, query, activeIndex));
  }, []);
  // The command-center key pressed again while it is open switches to the attention-only task switcher
  // (specs/attention-switcher.md; coordinator default: Mod+K itself stays the command center).
  const isQuickPickOpenRef = useRef(false);
  isQuickPickOpenRef.current = isQuickPickOpen;
  const handleOpenQuickPick = useCallback(() => {
    if (isQuickPickOpenRef.current) {
      setIsQuickPickOpen(false);
      useAttentionSwitcherStore.getState().toggle();
      return;
    }
    setIsQuickPickOpen(true);
  }, []);
  // Feedback… opens the prefilled-issue dialog (specs/issue-feedback.md); nothing is uploaded.
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackDraft, setFeedbackDraft] = useState<{ title: string; body: string } | null>(null);
  const handleOpenFeedback = useCallback(() => {
    setFeedbackDraft(null);
    setFeedbackOpen(true);
  }, []);
  const handleInstallMcpPreset = useCallback(
    async (name: string): Promise<{ ok: boolean; message: string }> => {
      if (workspaceRemoteSessionId) return { ok: false, message: "Saved MCP presets belong to this Mac; this is a remote workspace." };
      const list = services.mcpSyncService.listMcpPresets;
      if (!list) return { ok: false, message: "This build cannot list saved MCP presets." };
      const wanted = name.trim().toLowerCase();
      const { presets } = await list.call(services.mcpSyncService);
      const preset = presets.find((candidate) => candidate.name.toLowerCase() === wanted || candidate.title?.toLowerCase() === wanted);
      if (!preset) {
        const known = presets.map((candidate) => candidate.name).join(", ");
        return { ok: false, message: `No saved MCP preset is named "${name}".${known ? ` Saved presets: ${known}.` : " No presets are saved."}` };
      }
      setPendingMcpPreset(preset.id);
      setPendingSettingsSection("mcp");
      openSettingsTab();
      return {
        ok: true,
        message: `Opened Settings → MCP with the new-server form for preset "${preset.name}". Nothing is installed until the user confirms there; any secret is entered by the user in that form.`,
      };
    },
    [openSettingsTab, services, workspaceRemoteSessionId],
  );
  const handleOpenFeedbackDraft = useCallback((draft: { title: string; body: string }) => {
    setFeedbackDraft({ title: draft.title, body: draft.body });
    setFeedbackOpen(true);
  }, []);

  useEffect(() => {
    const openIssues = () => {
      void platform.openExternal(ORVLET_ISSUES_URL);
    };
    const disposeFeedback = platform.onOpenFeedbackDialog?.(handleOpenFeedback);
    const disposeTickets = platform.onOpenTicketsPanel?.(openIssues);
    return () => {
      disposeFeedback?.();
      disposeTickets?.();
    };
  }, [handleOpenFeedback, platform]);
  const handleExportLogs = useCallback(() => {
    void runExportLogsAction(platform, intl);
  }, [intl, platform]);
  const handleOpenProductDocs = useCallback(() => {
    platform.openExternal(ORVLET_PRODUCT_DOCS_URL);
  }, [platform]);
  // Palette: register the default plugin marketplaces that are missing. Makes no request (specs/plugin-sources.md).
  const handleRestoreDefaultMarketplaces = useCallback(() => {
    if (!workspaceAbsPath) return;
    void services.orvletAgentService
      .restoreDefaultPluginMarketplaces({
        workspacePath: workspaceAbsPath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      })
      .then((result) => {
        const count = result.restored?.length ?? 0;
        toast(
          count === 0
            ? intl.formatMessage({ id: "settings.plugins.defaultMarketplaces.restoredNone" })
            : intl.formatMessage(
                {
                  id:
                    count === 1
                      ? "settings.plugins.defaultMarketplaces.restoredOne"
                      : "settings.plugins.defaultMarketplaces.restoredCount",
                },
                { count },
              ),
        );
      })
      .catch((error: unknown) => {
        toast(error instanceof Error ? error.message : String(error), { variant: "warning" });
      });
  }, [intl, services.orvletAgentService, workspaceAbsPath, workspaceIdentity]);
  const currentResolvedTheme = resolveTheme(theme);
  const themeTarget: "light" | "dim" | "dark" =
    currentResolvedTheme === "light" ? "dim" : currentResolvedTheme === "dim" ? "dark" : "light";
  // Row 3148: System, Light, Dim, Dark in turn.
  // Row 3170: export a fresh redacted bundle and name it, the data root and the app version in the playbook.
  const handleTriageProblem = useCallback(() => {
    void (async () => {
      const facts: Parameters<typeof buildTriagePlaybook>[0] = {
        dataRoot: "the Orvlet data folder (its path is shown in Settings > Data storage)",
        platform: navigator.platform,
      };
      try {
        const exported = await platform.exportTriageSupportBundle?.();
        if (exported?.status === "saved") {
          facts.dataRoot = exported.dataRoot;
          facts.appVersion = exported.appVersion;
          facts.supportBundlePath = exported.directory;
        }
      } catch {
        // The playbook still names the logs and app version; the agent can ask for a bundle.
      }
      requestOpenTriageDraft({ playbook: buildTriagePlaybook(facts) });
    })();
  }, [platform]);
  const handleCycleAppearanceMode = useCallback(() => {
    const resolved = resolveTheme(theme);
    const next =
      theme === "system"
        ? "light"
        : resolved === "light"
          ? "dim"
          : resolved === "dim"
            ? "dark"
            : "system";
    setTheme(next);
    toast(
      next === "system"
        ? "Appearance: System"
        : next === "light"
          ? "Appearance: Light"
          : next === "dim"
            ? "Appearance: Dim"
            : "Appearance: Dark",
    );
  }, [setTheme, theme]);
  const handleSwitchTheme = useCallback(() => {
    setTheme(themeTarget);
  }, [setTheme, themeTarget]);
  const handleOpenSettingsSection = useCallback(
    (section: SettingsSectionId) => {
      setPendingSettingsSection(section);
      openSettingsTab();
    },
    [openSettingsTab],
  );
  const [colorThemeSwitcherOpen, setColorThemeSwitcherOpen] = useState(false);
  // Help → What's New (specs/whats-new.md) and the Search tasks shortcut
  // (specs/shortcuts-and-spotlight.md): Main asks this window to open a page.
  const [isCloneRepositoryOpen, setIsCloneRepositoryOpen] = useState(false);
  const [commandCenterPresetQuery, setCommandCenterPresetQuery] = useState<{ text: string; id: number } | null>(null);
  const baseServices = useBaseWorkspaceServices();
  const spotlightContinuationRequestIdRef = useRef(0);
  const handleSpotlightOpenContentRef = useRef<(target: SpotlightContinuationTarget) => void>(() => undefined);
  const [pendingSpotlightMeetingNote, setPendingSpotlightMeetingNote] = useState<
    (Extract<ResolvedSpotlightContentTarget, { kind: "meetingNote" }> & { expiresAt: number }) | null
  >(null);
  useEffect(() => {
    const disposeSection = platform.onOpenSettingsSection?.((section) => {
      // The menu bar extra's Engine Monitor… opens Models → Engine.
      if (section === "modelLibraryEngine") {
        requestModelLibraryTab("engine");
        handleOpenSettingsSection("modelEngine");
      } else handleOpenSettingsSection(section);
    });
    const disposeSearch = platform.onShortcutOpenSearch?.((request) => {
      setCommandCenterPresetQuery((current) => ({ text: request.query, id: (current?.id ?? 0) + 1 }));
      setIsQuickPickOpen(true);
    });
    const disposeSpotlightContent = platform.onSpotlightOpenContent?.((target) => {
      handleSpotlightOpenContentRef.current(target);
    });
    return () => {
      spotlightContinuationRequestIdRef.current += 1;
      disposeSection?.();
      disposeSearch?.();
      disposeSpotlightContent?.();
    };
  }, [handleOpenSettingsSection, platform]);
  // Row 2524: the menu bar's meeting transcript switch asks this window to start or stop capture.
  useEffect(() => {
    const dispose = platform.onMeetingTranscriptCommand?.((command) => {
      if (!projectAuthoringTarget) {
        toast("Open a project to record a meeting transcript.");
        return;
      }
      meetingTranscriptRequestIdRef.current += 1;
      requestProjectAuthoring({
        kind: "meetings",
        target: projectAuthoringTarget,
        menu: { ...command, requestId: meetingTranscriptRequestIdRef.current },
      });
    });
    return () => dispose?.();
  }, [platform, projectAuthoringTarget]);
  const { reloadSessionPending, handleReloadSession } = useWorkspaceSessionReload({
    intl,
    services,
    workspaceAbsPath,
    reloadSessionDisabled,
  });
  const handleStartDraftInWorkspace = useCallback(
    (
      targetWorkspacePath: string,
      targetWorkspaceIdentity?: string,
      targetWorkspacePurpose?: WorkspacePurpose,
      createSource?: import("@orvlet/shared").SessionCreateSource,
    ) => {
      const store = useOrvletSessionStore.getState();
      const resolvedTargetWorkspaceIdentity =
        targetWorkspaceIdentity ??
        // A local project at a remote workspace's path stays local (a path is not an identity).
        findWorkspaceTabForPath(tabs.filter(isWorkspaceTab), targetWorkspacePath)?.workspaceIdentity;
      if (isWorkspaceReadOnly({ tabs }, targetWorkspacePath, resolvedTargetWorkspaceIdentity)) {
        return;
      }
      const targetSelectedProvider = resolveWorkspaceSwitchDraftProvider({
        currentSelectedProvider: workspaceShellOrvletState.selectedProvider,
        targetWorkspacePath,
        targetWorkspaceIdentity: resolvedTargetWorkspaceIdentity,
        workspaces: store.workspaces,
      });
      const currentWorkspaceState = store.getWorkspaceState(workspaceAbsPath, workspaceIdentity);
      const groupedDraftPlacement =
        currentWorkspaceState.activeTaskId === null
          ? currentWorkspaceState.groupedDraftTask?.placement
          : undefined;

      // in the empty workspace Selector to express"Starting work on this project",
      // The goal workspace If you remember your own Agent, After the cutting must continue to follow that choice;
      // Only first entered, not yet established workspace UI It is in the state that we are seeing in the current emptiness Agent.
      // Otherwise, the target project will be used Agent Cover it out, it looks like “always re-set to default value.”
      // Other Home This kind of fixed entrance does not guarantee that there is already tab In the list, directly activateTabByPath The silence will fail
      // It looks like"No reaction". Ensure the goal first workspace Opened, and the current empty provider Together to the startDraft,
      // Ensure the first entry workspace You can also continue to use the current text.
      const targetTabOptions =
        resolvedTargetWorkspaceIdentity || targetWorkspacePurpose
          ? {
              ...(resolvedTargetWorkspaceIdentity
                ? { workspaceIdentity: resolvedTargetWorkspaceIdentity }
                : {}),
              ...(targetWorkspacePurpose ? { workspacePurpose: targetWorkspacePurpose } : {}),
            }
          : undefined;
      if (targetWorkspacePurpose) {
        // purpose It is the classification of metadata; even if tab It is also necessary to combine, to avoid being defaulted for the first time from the project disconnection project.
        addTab(targetWorkspacePath, targetTabOptions);
      } else if (
        !activateTabByPath(
          targetWorkspacePath,
          resolvedTargetWorkspaceIdentity
            ? { workspaceIdentity: resolvedTargetWorkspaceIdentity }
            : undefined,
        )
      ) {
        addTab(targetWorkspacePath, targetTabOptions);
      }
      // Starting a new conversation from the workspace sidebar previously called activateTab + startDraft
      // directly from the sheet component without resetting the workbench group or pane layout.
      // Now all new conversation entry points first reset to the single primary pane.
      useWorkbenchGroupStore.getState().deactivateActiveGroup();
      usePaneLayoutStore.getState().resetToPrimaryPane();
      store.startDraft(
        targetWorkspacePath,
        targetSelectedProvider,
        resolvedTargetWorkspaceIdentity,
        {
          groupedDraftPlacement,
          createSource: createSource ?? (groupedDraftPlacement ? "group" : "project"),
        },
      );
      if (
        groupedDraftPlacement &&
        (workspaceIdentity?.trim() || workspaceAbsPath) !==
          (resolvedTargetWorkspaceIdentity?.trim() || targetWorkspacePath)
      ) {
        // grouped The left side New task The line indicates the user’s choice of creation location workspace Only amend the draft objectives.
        // Migration to the target workspace After cleaning the source bar, avoid cutting back to the old workspace There are two temporary events New task and yeah.
        store.clearGroupedDraftTask(workspaceAbsPath, workspaceIdentity);
      }
    },
    [
      activateTabByPath,
      addTab,
      tabs,
      workspaceAbsPath,
      workspaceIdentity,
      workspaceShellOrvletState.selectedProvider,
    ],
  );

  useWorkspaceShellLifecycle({
    workspaceAbsPath,
    workspaceIdentity,
    services,
    setBrowserNavigationRequest,
    setTestMessages,
  });

  useEnsureWorkspaceMcpLoaded(workspaceAbsPath, workspaceIdentity, workspaceRpcReady);

  const testActions = useMemo<TestActions>(
    () => ({
      ...taskListE2EActions,
      getTheme: () => theme,
      setTheme,
      getLocale: () => locale,
      setLocale,
      setChatMessages: (messages) => {
        setTestMessages([...messages]);
      },
      getChatMessageCount: () => testMessages?.length ?? 0,
      getPluginsOverview: (params) => services.orvletAgentService.getPluginsOverview(params),
      addPluginMarketplace: (params) => services.orvletAgentService.addPluginMarketplace(params),
      updatePluginMarketplace: (params) =>
        services.orvletAgentService.updatePluginMarketplace(params),
      installPlugin: (params) => services.orvletAgentService.installPlugin(params),
      listPlugins: (params) => services.orvletAgentService.listPlugins(params),
      getPluginReferenceCatalog: (params) =>
        services.orvletAgentService.getPluginReferenceCatalog(params),
    }),
    [locale, services.orvletAgentService, setLocale, theme, setTheme, testMessages],
  );
  useTestActions(testActions);
  const [openAutomationId, setOpenAutomationId] = useState<string | null>(null);
  const [openAutomationTab, setOpenAutomationTab] = useState<NonNullable<
    AutomationsNavigationTarget["automationTab"]
  > | null>(null);
  const [pluginStoreReturnScopeKey, setPluginStoreReturnScopeKey] = useState("user");
  const [pluginStoreOpenVersion, setPluginStoreOpenVersion] = useState(0);
  const handleNavigateToTaskMain = useCallback(() => {
    setWorkspaceMainView("chat");
  }, []);
  const { preserveNextSettingsExit } = useWorkspaceMainViewSettingsExit({
    isWorkspaceVisible,
    workspaceMainView,
    onExitSettings: handleNavigateToTaskMain,
  });
  const handleNavigateToAutomationsMain = useCallback((target: AutomationsNavigationTarget) => {
    setOpenAutomationId(target.automationId ?? null);
    setOpenAutomationTab(target.automationTab ?? null);
    setWorkspaceMainView("automations");
  }, []);
  const handleNavigateToPluginStoreMain = useCallback(() => {
    // No general entrance scope Upward, supposedly back User; Settings The clear belt scope The entrance will be
    // After navigation is completed, cover this default value, and avoid following the last time Workspace scope.
    setPluginStoreReturnScopeKey("user");
    setPluginStoreOpenVersion((version) => version + 1);
    preserveNextSettingsExit();
    setWorkspaceMainView("plugin-store");
  }, [preserveNextSettingsExit]);
  // Settings and Models render beside the app sidebar; using the sidebar leaves Settings first, keeping the
  // destination the user chose (DESIGN.md "Shell and pages").
  const handleSidebarUsedFromSettings = useCallback(() => {
    if (isWorkspaceVisible) return;
    preserveNextSettingsExit();
    onReturnToWorkspace?.();
  }, [isWorkspaceVisible, onReturnToWorkspace, preserveNextSettingsExit]);
  const handleOpenAutomationConsumed = useCallback(() => {
    setOpenAutomationId(null);
    setOpenAutomationTab(null);
  }, []);
  const {
    handleSelectTask,
    handleOpenAutomations,
    handleOpenPluginStore,
    handleTaskNavBack,
    handleTaskNavForward,
    canGoBack,
    canGoForward,
    canTaskNavBack,
    canTaskNavForward,
  } = useWorkspaceTaskNavigation({
    intl,
    workspaceAbsPath,
    workspaceIdentity,
    activateTabByPath,
    onNavigateToTask: handleNavigateToTaskMain,
    onNavigateToAutomations: handleNavigateToAutomationsMain,
    onNavigateToPluginStore: handleNavigateToPluginStoreMain,
  });
  const isWorkspaceVisibleRef = useRef(isWorkspaceVisible);
  isWorkspaceVisibleRef.current = isWorkspaceVisible;
  useEffect(
    () =>
      addOpenTaskForApprovalListener((request) => {
        // A notification click, the waiting-approvals indicator or Settings > Bot > Activity Open
        // opens the task through the normal selection path. This renderer has one workspace shell,
        // which also handles a request for another project. It used to ignore requests while the
        // Settings layer covered it, so Open from Settings did nothing (specs/dots.md, Activity);
        // the root now closes Settings for the same request (useCloseSettingsOnOpenTask).
        // A remote task opens in the tab of its own connection (specs/native-desktop-edges.md).
        if (request.remoteSessionId) {
          activateTabByPath(request.workspacePath, {
            ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
            remoteSessionId: request.remoteSessionId,
          });
        }
        handleSelectTask(request.workspacePath, request.taskId, request.workspaceIdentity);
      }),
    [activateTabByPath, handleSelectTask],
  );
  // Core Spotlight continuation for collections, meeting notes, and artifacts (MAC-07).
  const handleSpotlightOpenContent = useCallback(
    (target: SpotlightContinuationTarget) => {
      const requestId = ++spotlightContinuationRequestIdRef.current;
      if (target.kind === "task") {
        const resolved = resolveTaskNotificationTarget(target.id, {
          indexes: listLiveSessionsIndexes(),
          cachedTasks: Object.values(useTaskQueryCacheStore.getState().taskMetaByEntityKey),
          controllerTask: (taskId) => {
            for (const registry of listWindowControllerTaskListRegistries()) {
              const address = registry.findTaskAddress(taskId);
              if (address) return address;
            }
            return undefined;
          },
        });
        if (!resolved) {
          toast(SPOTLIGHT_ITEM_UNAVAILABLE_MESSAGE, { variant: "warning" });
          return;
        }
        if (resolved.remoteSessionId) {
          activateTabByPath(resolved.workspacePath, {
            ...(resolved.workspaceIdentity ? { workspaceIdentity: resolved.workspaceIdentity } : {}),
            remoteSessionId: resolved.remoteSessionId,
          });
        }
        handleSelectTask(resolved.workspacePath, resolved.taskId, resolved.workspaceIdentity);
        return;
      }

      const workspaces = tabStoreApi.getState().tabs.filter(isWorkspaceTab);
      const tasks = collectSpotlightTaskCandidates({
        indexes: listLiveSessionsIndexes(),
        cachedTasks: Object.values(useTaskQueryCacheStore.getState().taskMetaByEntityKey),
        sessionWorkspaces: useOrvletSessionStore.getState().workspaces,
      });
      const registries = listWindowControllerTaskListRegistries();
      void resolveSpotlightContentTarget(target, {
        workspaces,
        tasks,
        findControllerTask: (scope) => {
          for (const registry of registries) {
            const row = registry.findTask(scope);
            if (row) return row;
          }
          return undefined;
        },
        knowledgeService: baseServices.knowledgeService,
        fileService: baseServices.fileService,
        artifactService: baseServices.artifactService,
        taskService: baseServices.orvletTaskService,
        artifactsAvailable: Boolean(platform.artifacts),
      }).then((result) => {
        if (spotlightContinuationRequestIdRef.current !== requestId) return;
        if (result.status !== "resolved") {
          logger.warn("[spotlight] continuation item unavailable", {
            kind: target.kind,
            reason: result.reason,
          });
          toast(result.message, { variant: "warning" });
          return;
        }
        if (result.target.kind === "knowledgeCollection") {
          setPendingSpotlightKnowledgeCollection(result.target.collectionId);
          handleOpenSettingsSection("knowledge");
          return;
        }
        if (result.target.kind === "meetingNote") {
          const note = result.target;
          const activated = activateTabByPath(
            note.workspacePath,
            note.workspaceIdentity ? { workspaceIdentity: note.workspaceIdentity } : undefined,
          );
          if (!activated) {
            toast(SPOTLIGHT_ITEM_UNAVAILABLE_MESSAGE, { variant: "warning" });
            return;
          }
          setWorkspaceMainView("chat");
          setPendingSpotlightMeetingNote({ ...note, expiresAt: Date.now() + 20_000 });
          return;
        }
        const artifact = result.target;
        const targetTab = findWorkspaceTabForOpenRequest(tabStoreApi.getState(), {
          workspacePath: artifact.workspacePath,
          ...(artifact.workspaceIdentity ? { workspaceIdentity: artifact.workspaceIdentity } : {}),
        });
        if (!targetTab) {
          toast(SPOTLIGHT_ITEM_UNAVAILABLE_MESSAGE, { variant: "warning" });
          return;
        }
        requestOpenArtifactView({
          taskId: artifact.taskId,
          workspace: artifact.workspaceKey,
          artifactId: artifact.artifactId,
        });
        handleSelectTask(artifact.workspacePath, artifact.taskId, artifact.workspaceIdentity);
      });
    },
    [
      activateTabByPath,
      baseServices,
      handleOpenSettingsSection,
      handleSelectTask,
      platform.artifacts,
      tabStoreApi,
    ],
  );
  handleSpotlightOpenContentRef.current = handleSpotlightOpenContent;
  useEffect(() => {
    if (!pendingSpotlightMeetingNote) return undefined;
    const remaining = pendingSpotlightMeetingNote.expiresAt - Date.now();
    if (remaining <= 0) {
      setPendingSpotlightMeetingNote(null);
      return undefined;
    }
    const timer = setTimeout(() => setPendingSpotlightMeetingNote(null), remaining);
    if (
      workspaceKey !== pendingSpotlightMeetingNote.workspaceKey ||
      !isWorkspaceVisible ||
      workspaceMainView !== "chat"
    ) {
      return () => clearTimeout(timer);
    }
    const note = pendingSpotlightMeetingNote;
    setPendingSpotlightMeetingNote(null);
    clearTimeout(timer);
    if (workspaceReadOnlyReason) {
      toast(SPOTLIGHT_ITEM_UNAVAILABLE_MESSAGE, { variant: "warning" });
      return undefined;
    }
    handleOpenCodeViewerIfWritable({
      type: "file",
      title: note.fileName,
      path: note.filePath,
      workspacePath: note.workspacePath,
      ...(note.workspaceIdentity ? { workspaceIdentity: note.workspaceIdentity } : {}),
    });
    return undefined;
  }, [
    handleOpenCodeViewerIfWritable,
    isWorkspaceVisible,
    pendingSpotlightMeetingNote,
    workspaceKey,
    workspaceMainView,
    workspaceReadOnlyReason,
  ]);
  const handleOpenPluginStoreForScope = useCallback(
    (_target: PluginStoreOpenTarget = {}) => {
      // Workspace Marketplace It has been shrinked to the entrance of the general situation. compatible with the old events Workspace key, But back
      // The goal is unified User, Avoid the old sessionStorage/With the window event, the setup page is returned to failure scope.
      const returnScopeKey = "user";
      if (workspaceMainView === "plugin-store") {
        setPluginStoreReturnScopeKey(returnScopeKey);
        setPluginStoreOpenVersion((version) => version + 1);
        return;
      }
      handleOpenPluginStore();
      setPluginStoreReturnScopeKey(returnScopeKey);
    },
    [handleOpenPluginStore, workspaceMainView],
  );
  useEffect(
    () => addPluginStoreOpenListener(handleOpenPluginStoreForScope),
    [handleOpenPluginStoreForScope],
  );
  // Settings → Automations "Open Automations": only the visible workspace shell opens the view.
  useEffect(
    () =>
      addAutomationsOpenListener(() => {
        if (isWorkspaceVisibleRef.current && consumePendingAutomationsOpen()) handleOpenAutomations();
      }),
    [handleOpenAutomations],
  );
  useEffect(() => {
    // Settings covers the shell when "Open Automations" is pressed; open once the shell is visible.
    if (isWorkspaceVisible && consumePendingAutomationsOpen()) handleOpenAutomations();
  }, [handleOpenAutomations, isWorkspaceVisible]);
  const handleSelectAdjacentConversation = useCallback(
    (direction: "previous" | "next") => {
      runVisibleWorkspaceCommand(() => {
        const sessionState = useOrvletSessionStore.getState();
        const workspaceState = sessionState.getWorkspaceState(workspaceAbsPath, workspaceIdentity);
        const fallbackTaskIds = getVisibleTaskMetas(workspaceState).map((task) => task.taskId);
        const taskQueryCacheState = useTaskQueryCacheStore.getState();
        // The performance repair: task meta High frequency writing during recovery and flowing events query cache.
        // on/The next session requires the latest instant photo only when the shortcuts start, not to App subscribe to the entire cache After driving shell The rendering.
        const quickPickConversationNavigation = resolveQuickPickConversationNavigation({
          taskIds: selectQuickPickConversationTaskIds({
            workspacePath: workspaceAbsPath,
            workspaceIdentity,
            resultsByQueryKey: taskQueryCacheState.resultsByQueryKey,
            taskMetaByEntityKey: taskQueryCacheState.taskMetaByEntityKey,
            fallbackTaskIds,
          }),
          activeTaskId,
        });
        const targetTaskId =
          direction === "previous"
            ? quickPickConversationNavigation.previousTaskId
            : quickPickConversationNavigation.nextTaskId;
        if (!targetTaskId) {
          return;
        }

        handleSelectTask(workspaceAbsPath, targetTaskId, workspaceIdentity);
      });
    },
    [
      activeTaskId,
      handleSelectTask,
      runVisibleWorkspaceCommand,
      workspaceAbsPath,
      workspaceIdentity,
    ],
  );
  // specs/keyboard-navigation.md: ⌘1–⌘9 open the Nth task visible in the sidebar.
  const handleGoToTask = useCallback(
    (position: number) => {
      runVisibleWorkspaceCommand(() => {
        if (typeof document !== "undefined") activateSidebarTaskRow(document, position);
      });
    },
    [runVisibleWorkspaceCommand],
  );
  // Waiting approvals and questions in every open project, then unread tasks: this project's
  // first, then every other open project's (the task list cache holds every loaded project).
  const handleNextAttentionTask = useCallback(() => {
    const taskQueryCacheState = useTaskQueryCacheStore.getState();
    const unreadTasks = Object.values(taskQueryCacheState.taskMetaByEntityKey).filter(
      (task) => typeof task.unreadAt === "number",
    );
    const target = pickNextAttentionTask(
      collectAttentionTasks(
        [...tasksFromSessionsIndexes(listLiveSessionsIndexes()), ...unreadTasks],
        {
          workspacePath: workspaceAbsPath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
        },
      ),
      activeTaskId,
    );
    if (!target) {
      toast(intl.formatMessage({ id: "keyboardNavigation.nothingNeedsAttention" }));
      return;
    }
    handleSelectTask(target.workspacePath, target.taskId, target.workspaceIdentity);
  }, [activeTaskId, handleSelectTask, intl, workspaceAbsPath, workspaceIdentity]);
  // Approve once / Deny for the open task's permission panel; never Full access.
  const handlePermissionShortcut = useCallback(
    (action: "approve" | "deny") => {
      // specs/agent-manager.md: while the Agent Manager is shown, answer its selected entry.
      if (workspaceMainView === "agent-manager") {
        if (!requestAgentManagerApprovalShortcut(action)) {
          toast(intl.formatMessage({ id: "agentManager.noPendingRequest" }));
        }
        return;
      }
      if (!activeTaskId || !requestPermissionShortcut({ taskId: activeTaskId, action })) {
        toast(intl.formatMessage({ id: "keyboardNavigation.noPendingRequest" }));
      }
    },
    [activeTaskId, intl, workspaceMainView],
  );
  // specs/agent-manager.md: open the Agent Manager, or focus its list when it is already shown.
  const handleOpenAgentManager = useCallback(() => {
    if (workspaceMainView === "agent-manager") requestAgentManagerFocus();
    else setWorkspaceMainView("agent-manager");
  }, [workspaceMainView]);
  const handleNewTemporaryTask = useCallback(() => {
    runVisibleWorkspaceCommand(() => handleCreateTaskIfWritable({ temporary: true }));
  }, [handleCreateTaskIfWritable, runVisibleWorkspaceCommand]);
  const handleConversationExport = useCallback(
    (action: "copyMarkdown" | "export") => {
      if (!activeTaskId) {
        toast(intl.formatMessage({ id: "conversationExport.openTaskFirst" }));
        return;
      }
      requestConversationExportOrExplain(activeTaskId, action, intl);
    },
    [activeTaskId, intl],
  );
  // specs/session-replay.md: read-only playback of the open task, or of a saved replay file.
  const handleReplayActiveTask = useCallback(() => {
    if (!activeTaskId) return;
    requestTaskReplay(
      { taskId: activeTaskId, workspacePath: workspaceAbsPath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
      null,
      workspaceRemoteSessionId,
      false,
    );
  }, [activeTaskId, workspaceAbsPath, workspaceIdentity, workspaceRemoteSessionId]);
  const handleOpenReplayFile = useCallback(() => {
    void pickAndOpenReplayFile().then((error) => {
      if (error) toast(error, { variant: "warning" });
    });
  }, []);
  const handleOpenCheckpoints = useCallback(() => {
    if (!activeTaskId || !requestCheckpointTree({ taskId: activeTaskId })) {
      toast(intl.formatMessage({ id: "checkpoints.openTaskFirst" }));
    }
  }, [activeTaskId, intl]);
  useTemporaryChatLifecycle(platform);
  const handleSelectPreviousConversation = useCallback(() => {
    handleSelectAdjacentConversation("previous");
  }, [handleSelectAdjacentConversation]);
  const handleSelectNextConversation = useCallback(() => {
    handleSelectAdjacentConversation("next");
  }, [handleSelectAdjacentConversation]);
  const handleManageInstalledPlugins = useCallback(() => {
    setPendingSettingsPluginIntent("plugins", {
      origin: "plugin-store",
      scopeKey: pluginStoreReturnScopeKey,
    });
    openSettingsTab();
  }, [openSettingsTab, pluginStoreReturnScopeKey]);
  const handlePrimaryNavigationBack =
    workspaceMainView === "plugin-store" ? handleManageInstalledPlugins : handleTaskNavBack;
  const canPrimaryNavigationBack = workspaceMainView === "plugin-store" || canTaskNavBack;
  const shellPanelIds = useMemo(() => ["sidebar", "content"], []);

  useThemePreferenceSettingsSync();
  useDesktopTaskMenuSummarySync(Boolean(isDesktop));
  usePersonalPreferencesSync();
  useAppBackgroundSync();
  // A task's cleared-draft slot goes when the task closes (row 1649).
  useEffect(() => watchTaskCloseForClearedDrafts(useOpenTaskTabsStore), []);
  // Number keys 1 to 9 choose an item of any open menu (row 1940).
  useNumberedMenuSelection();
  useAppKeyboard({
    openCommandCenter: handleOpenQuickPick,
    // Open the settings page: Share with the settings input button tabStore.openSettingsTab; default ⌘,/Ctrl+,(The system practice)
    openSettings: openSettingsTab,
    findInTask: handleOpenTaskFind,
    toggleMarkdownView: requestMarkdownViewToggle,
    quickOpenFile: () => runVisibleWorkspaceCommand(() => requestQuickOpen()),
    toggleSidebar: () => runVisibleWorkspaceCommand(handleToggleSidebar),
    switchTheme: handleSwitchTheme,
    cycleAppearanceMode: handleCycleAppearanceMode,
    triageProblem: handleTriageProblem,
    toggleTerminal: () => runVisibleWorkspaceCommand(handleToggleTerminalIfWritable),
    // ⌥⌘B and header The right side button is the same toggle The entrance,
    // Avoid quick key and button behavior flows; the display of the empty panel is unified by Open tab The empty hold.
    toggleSidePane: () => runVisibleWorkspaceCommand(handleToggleSidePane),
    // Show-only (specs/keyboard-navigation.md): the same path as the Changes button; never hides.
    openChangesPanel: () => runVisibleWorkspaceCommand(handleOpenGitIfWritable),
    // specs/side-panel-overview.md: newest first; the handler re-checks workspace and owner scope.
    reopenClosedSidePaneTab: () => runVisibleWorkspaceCommand(() => {
      const last = recentClosedSidePaneTabs[0];
      if (last) handleReopenClosedSidePaneTab(last.tab.id);
    }),
    previousConversation: handleSelectPreviousConversation,
    nextConversation: handleSelectNextConversation,
    newTemporaryTask: handleNewTemporaryTask,
    goToTask1: () => handleGoToTask(1),
    goToTask2: () => handleGoToTask(2),
    goToTask3: () => handleGoToTask(3),
    goToTask4: () => handleGoToTask(4),
    goToTask5: () => handleGoToTask(5),
    goToTask6: () => handleGoToTask(6),
    goToTask7: () => handleGoToTask(7),
    goToTask8: () => handleGoToTask(8),
    goToTask9: () => handleGoToTask(9),
    nextAttentionTask: handleNextAttentionTask,
    openAgentManager: () => runVisibleWorkspaceCommand(handleOpenAgentManager),
    openStudio: () => runVisibleWorkspaceCommand(() => setWorkspaceMainView("studio")),
    // specs/notification-center.md
    openNotificationCenter: () =>
      runVisibleWorkspaceCommand(() => useNotificationCenterStore.getState().toggleOpen()),
    approvePendingRequest: () => handlePermissionShortcut("approve"),
    denyPendingRequest: () => handlePermissionShortcut("deny"),
    openCheckpoints: handleOpenCheckpoints,
    // specs/voice-conversation.md: voice mode in the focused (else most recent) task pane.
    toggleVoiceMode: () => {
      if (!toggleVoiceModeFromShortcut()) toast("Open a task to talk with Orvlet.");
    },
    // specs/transcript-views.md: only the open task's conversation answers.
    cycleTranscriptView: () => {
      if (!activeTaskId || !requestCycleTranscriptView(activeTaskId)) {
        toast(intl.formatMessage({ id: "transcriptViews.noTask" }));
      }
    },
    // specs/keyboard-navigation.md "Transcript selection" (row 2416).
    ...transcriptSelectionHandlers,
    // Edit ▸ Restore Cleared Draft (specs/composer-v508-draft-history-quote-paste.md).
    restoreClearedDraft: () => {
      const result = requestRestoreClearedDraft();
      if (!result.handled) toast("Click in a task's composer, then restore its cleared draft.");
      else if (result.refusal) toast(result.refusal);
    },
    // Edit ▸ Find ▸ Find Next / Previous and Help ▸ Keyboard Shortcuts (specs/native-desktop-edges.md).
    findNext: () =>
      isFocusInFileEditor()
        ? undefined
        : isFocusInTerminal()
          ? void runFocusedTerminalSearch("next")
        : requestFocusedAuxThreadFindStep("next")
          ? undefined
        : isTaskFindOpen
          ? dispatchTaskFindNavigate("next")
          : handleOpenTaskFind(),
    findPrevious: () =>
      isFocusInFileEditor()
        ? undefined
        : isFocusInTerminal()
          ? void runFocusedTerminalSearch("previous")
        : requestFocusedAuxThreadFindStep("previous")
          ? undefined
        : isTaskFindOpen
          ? dispatchTaskFindNavigate("previous")
          : handleOpenTaskFind(),
    showKeyboardShortcuts: () => setIsKeyboardShortcutsOpen(true),
    navigateBack: canPrimaryNavigationBack
      ? () => runVisibleWorkspaceCommand(handlePrimaryNavigationBack)
      : null,
    navigateForward: canTaskNavForward
      ? () => runVisibleWorkspaceCommand(handleTaskNavForward)
      : null,
  });
  // The agent's approved app control commands for this workspace (specs/app-control-tools.md).
  useWorkspaceAppControl({
    taskService: services.orvletTaskService,
    workspacePath: workspaceAbsPath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(workspaceRemoteSessionId ? { workspaceRemoteSessionId } : {}),
    activeTaskId,
    isDesktop: Boolean(isDesktop),
    supportsEmbeddedBrowser,
    isSidebarVisible,
    ...(workspaceReadOnlyReason ? { readOnlyReason: workspaceReadOnlyReason } : {}),
    runVisible: runVisibleWorkspaceCommand,
    selectTask: handleSelectTask,
    openDiff: handleOpenGitIfWritable,
    openTerminal: handleOpenTerminalTabIfWritable,
    openBrowser: handleOpenBrowserTab,
    openCodeViewer: handleOpenCodeViewerIfWritable,
    openFeedbackReport: handleOpenFeedbackDraft,
    installMcpPreset: handleInstallMcpPreset,
    toggleSidebar: handleToggleSidebar,
  });

  const simulatorCommandAvailable = useSimulatorCommandAvailable();
  const sidePaneCommandAvailable = useSidePaneCommandAvailable();
  const quickPickCommands = useMemo(
    () =>
      createQuickPickCommands({
        supportsTerminal: !isOfficeMode,
        supportsReview: !isOfficeMode,
        allowOpenWorkspace,
        supportsExportLogs: Boolean(isDesktop),
        isSidebarVisible,
        supportsEmbeddedBrowser,
        themeTarget,
        shortcuts: {
          newTask: newTaskShortcutLabel,
          newTemporaryTask: newTemporaryTaskShortcutLabel,
          openWorkspace: openWorkspaceShortcutLabel,
          toggleSidebar: toggleSidebarShortcutLabel,
          toggleTerminal: toggleTerminalShortcutLabel,
          openSettings: openSettingsShortcutLabel,
          switchTheme: switchThemeShortcutLabel,
          openAgentManager: openAgentManagerShortcutLabel,
          openStudio: openStudioShortcutLabel,
          openNotificationCenter: openNotificationCenterShortcutLabel,
        },
        handlers: {
          createTask: () => runVisibleWorkspaceCommand(() => handleCreateTaskIfWritable()),
          openFeatureLessons: () => setIsFeatureLessonsOpen(true),
          togglePresentationMode: presentationModeSetting.toggle,
          createTemporaryTask: handleNewTemporaryTask,
          triageProblem: handleTriageProblem,
          copyConversationAsMarkdown: activeTaskId ? () => handleConversationExport("copyMarkdown") : null,
          copyDraftLink: () => {
            void (async () => {
              let raw: string;
              try {
                raw = await navigator.clipboard.readText();
              } catch {
                toast(intl.formatMessage({ id: "quickPick.draftLink.readFailed" }), { variant: "warning" });
                return;
              }
              const text = raw.trim();
              if (!text) {
                toast(intl.formatMessage({ id: "quickPick.draftLink.empty" }), { variant: "warning" });
                return;
              }
              const workspace = tabStoreApi.getState().activeWorkspacePath ?? undefined;
              try {
                await navigator.clipboard.writeText(buildOrvletNewLink({ prompt: text, ...(workspace ? { workspace } : {}) }));
                toast(intl.formatMessage({ id: "chat.message.draftLinkCopied" }));
              } catch {
                toast(intl.formatMessage({ id: "quickPick.draftLink.writeFailed" }), { variant: "warning" });
              }
            })();
          },
          copyTaskLink: activeTaskId ? () => void runAppKeyboardCommand("copyTaskLink") : null,
          copyPullRequestLink: activeTaskId ? () => void runAppKeyboardCommand("copyPullRequestLink") : null,
          copyPullRequestNumber: activeTaskId ? () => void runAppKeyboardCommand("copyPullRequestNumber") : null,
          exportConversation: activeTaskId ? () => handleConversationExport("export") : null,
          openDeliverables: activeTaskId ? () => requestTaskOutputsOrExplain(activeTaskId, "task") : null,
          openArtifactsGallery: activeTaskId ? () => requestTaskOutputsOrExplain(activeTaskId, "all") : null,
          // Design canvas (specs/design-canvas.md, "Opening"): the active task's canvas tab, same as /design.
          openDesignCanvas:
            platform.artifacts && activeTaskId && workspaceAbsPath
              ? () =>
                  runVisibleWorkspaceCommand(() =>
                    handleOpenArtifact({
                      taskId: activeTaskId,
                      workspacePath: workspaceAbsPath,
                      ...(workspaceIdentity ? { workspaceIdentity } : {}),
                      ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
                      target: { kind: "design-canvas", title: DESIGN_CANVAS_TAB_TITLE },
                    }),
                  )
              : null,
          publishConversation: activeTaskId ? () => requestPublishConversationOrExplain(activeTaskId) : null,
          toggleSidePane: () => runVisibleWorkspaceCommand(handleToggleSidePane),
          openInEditor:
            activeTaskId && workspaceAbsPath && isDesktop
              ? () => {
                  if (!requestOpenInEditor()) toast("No supported editor was found for this project.");
                }
              : null,
          switchSidePaneDock: () => {
            const layout = useSidePaneRegionLayoutStore.getState();
            layout.setDock(layout.dock === "left" ? "right" : "left");
          },
          replayTask: activeTaskId ? handleReplayActiveTask : null,
          openReplayFile: handleOpenReplayFile,
          openCheckpoints: activeTaskId ? handleOpenCheckpoints : null,
          newTaskFromRecipe: projectAuthoringTarget
            ? () => runVisibleWorkspaceCommand(() => requestProjectAuthoring({ kind: "recipe-launch", target: projectAuthoringTarget }))
            : null,
          newDocumentFromTemplate:
            workspaceAbsPath && !workspaceReadOnlyReason
              ? () =>
                  runVisibleWorkspaceCommand(() =>
                    requestProjectAuthoring({
                      kind: "document-template",
                      target: { workspacePath: workspaceAbsPath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
                    }),
                  )
              : null,
          compareDocuments: workspaceAbsPath
            ? () => runVisibleWorkspaceCommand(() => setIsDocumentComparisonOpen(true))
            : null,
          scanDocuments: documentScanAvailable(platform) ? () => setIsDocumentScanOpen(true) : null,
          joinSharedConversation: isDesktop && platform?.joinCollabPeer ? () => useCollabPeerStore.getState().setOpen(true) : null,
          openLessons: experimentalTools && projectAuthoringTarget && isDesktop ? () => runVisibleWorkspaceCommand(() => requestProjectAuthoring({ kind: "lessons", target: projectAuthoringTarget })) : null,
          openRoleBudget: projectAuthoringTarget && isDesktop ? () => runVisibleWorkspaceCommand(() => requestProjectAuthoring({ kind: "role-budget", target: projectAuthoringTarget })) : null,
          openGuardianLink: projectAuthoringTarget && isDesktop ? () => runVisibleWorkspaceCommand(() => requestProjectAuthoring({ kind: "guardian-link", target: projectAuthoringTarget })) : null,
          openContinuingEducation: projectAuthoringTarget && isDesktop ? () => runVisibleWorkspaceCommand(() => requestProjectAuthoring({ kind: "continuing-education", target: projectAuthoringTarget })) : null,
          shareProject:
            isDesktop && projectAuthoringTarget && platform?.startProjectShare
              ? () =>
                  useProjectShareStore.getState().openDialog({
                    ...projectAuthoringTarget,
                    projectName: projectAuthoringTarget.workspacePath.split("/").filter(Boolean).at(-1) ?? "Project",
                    ...(activeTaskId ? { activeTaskId } : {}),
                  })
              : null,
          openMeetings: projectAuthoringTarget && isDesktop
            ? () => runVisibleWorkspaceCommand(() => requestProjectAuthoring({ kind: "meetings", target: projectAuthoringTarget }))
            : null,
          openProjectBriefing: workspaceAbsPath
            ? () => runVisibleWorkspaceCommand(() => requestProjectAuthoring({
                kind: "project-briefing",
                target: { workspacePath: workspaceAbsPath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
                ...(workspaceRpcTarget.remoteSessionId ? { remoteSessionId: workspaceRpcTarget.remoteSessionId } : {}),
              }))
            : null,
          openTaskEvidence: projectAuthoringTarget && activeTaskId
            ? () => runVisibleWorkspaceCommand(() => requestProjectAuthoring({ kind: "task-evidence", target: projectAuthoringTarget, taskId: activeTaskId }))
            : null,
          openProjectKnowledge: projectAuthoringTarget
            ? () => runVisibleWorkspaceCommand(() => requestProjectAuthoring({ kind: "knowledge", target: projectAuthoringTarget }))
            : null,
          importTask: projectAuthoringTarget
            ? () => runVisibleWorkspaceCommand(() => requestProjectAuthoring({ kind: "import-task", target: projectAuthoringTarget }))
            : null,
          checkoutPullRequest: projectAuthoringTarget
            ? () => runVisibleWorkspaceCommand(() => requestProjectAuthoring({ kind: "checkout-pr", target: projectAuthoringTarget }))
            : null,
          autoModeSetup: () => useAutoModeSetupStore.getState().setOpen(true),
          openUsage: () => handleOpenSettingsSection("usage"),
          openAppearanceSettings: () => handleOpenSettingsSection("appearance"),
          cloneProject: () => setIsCloneRepositoryOpen(true),
          searchLocalFiles: isDesktop ? () => runVisibleWorkspaceCommand(() => void requestLocalFileSearch()) : null,
          deleteProjectData:
            isDesktop && projectAuthoringTarget
              ? () => runVisibleWorkspaceCommand(() => void requestProjectStatePurge(projectAuthoringTarget.workspacePath))
              : null,
          createGitTagAtHead: projectAuthoringTarget
            ? () =>
                runVisibleWorkspaceCommand(() =>
                  requestGitWorkbench({ ...projectAuthoringTarget, localHost: true, view: { kind: "create-tag-at-head" } }),
                )
            : null,
          openGitWorkbenchView: projectAuthoringTarget
            ? (kind) =>
                runVisibleWorkspaceCommand(() => requestGitWorkbench({ ...projectAuthoringTarget, localHost: true, view: { kind } }))
            : null,
          openRunnerTasks: projectAuthoringTarget
            ? () => runVisibleWorkspaceCommand(() => requestProjectAuthoring({ kind: "runner-tasks", target: projectAuthoringTarget }))
            : null,
          nextAttentionTask: handleNextAttentionTask,
          openAgentManager: () => runVisibleWorkspaceCommand(handleOpenAgentManager),
          openStudio: () => runVisibleWorkspaceCommand(() => setWorkspaceMainView("studio")),
          openParityLedger: () => runVisibleWorkspaceCommand(() => setWorkspaceMainView("parity-ledger")),
          openWorkChat: experimentalTools ? () => runVisibleWorkspaceCommand(handleOpenWorkChatPane) : undefined,
          runSimulatorCommand: simulatorCommandAvailable ? runSimulatorCommand : null,
          runSidePaneCommand: sidePaneCommandAvailable ? runSidePaneCommand : null,
          openCouncil: isDesktop ? () => runVisibleWorkspaceCommand(() => setWorkspaceMainView("council")) : undefined,
          newCouncil: isDesktop ? () => runVisibleWorkspaceCommand(() => requestNewCouncil()) : undefined,
          openRooms: experimentalTools ? () => runVisibleWorkspaceCommand(() => setWorkspaceMainView("rooms")) : undefined,
          openRemoteFiles: () => runVisibleWorkspaceCommand(() => setWorkspaceMainView("remote-files")),
          newRoom: experimentalTools ? () =>
            runVisibleWorkspaceCommand(() => {
              requestNewRoom();
              setWorkspaceMainView("rooms");
            }) : undefined,
          openNotificationCenter: () =>
            runVisibleWorkspaceCommand(() => useNotificationCenterStore.getState().setOpen(true)),
          openWorkspace: () => runVisibleWorkspaceCommand(onOpenWorkspace),
          openSettings: openSettingsTab,
          openSkillsSettings: () => {
            setPendingSettingsPluginIntent("skills");
            openSettingsTab();
          },
          openMcpSettings: () => {
            setPendingSettingsPluginIntent("mcps");
            openSettingsTab();
          },
          restoreDefaultMarketplaces: workspaceAbsPath ? handleRestoreDefaultMarketplaces : null,
          importTerminalSettings: () => setIsTerminalImportOpen(true),
          switchTheme: handleSwitchTheme,
          switchColorTheme: () => setColorThemeSwitcherOpen(true),
          openFeedback: handleOpenFeedback,
          exportLogs: handleExportLogs,
          openProductDocs: handleOpenProductDocs,
          toggleSidebar: () => runVisibleWorkspaceCommand(handleToggleSidebar),
          toggleTerminal: () => runVisibleWorkspaceCommand(handleToggleTerminalIfWritable),
          togglePreview: () => runVisibleWorkspaceCommand(handleToggleBrowser),
          openTerminalTab: () => runVisibleWorkspaceCommand(handleOpenTerminalTabIfWritable),
          openBrowserTab: () => runVisibleWorkspaceCommand(handleOpenBrowserTab),
          openReviewTab: () => runVisibleWorkspaceCommand(handleOpenGitIfWritable),
          reviewChanges: () =>
            runVisibleWorkspaceCommand(() => {
              if (workspaceReadOnlyReason) return;
              handleOpenGitIfWritable();
              requestChangeReview(workspaceIdentity?.trim() || workspaceAbsPath);
            }),
        },
      }),
    [
      allowOpenWorkspace,
      isOfficeMode,
      isDesktop,
      platform,
      handleExportLogs,
      handleOpenFeedback,
      handleOpenProductDocs,
      handleRestoreDefaultMarketplaces,
      workspaceAbsPath,
      handleOpenSettingsSection,
      handleSwitchTheme,
      handleOpenBrowserTab,
      handleOpenGitIfWritable,
      handleOpenTerminalTabIfWritable,
      handleToggleBrowser,
      handleToggleSidebar,
      handleToggleSidePane,
      handleToggleTerminalIfWritable,
      isSidebarVisible,
      newTaskShortcutLabel,
      newTemporaryTaskShortcutLabel,
      handleNewTemporaryTask,
      handleConversationExport,
      handleOpenCheckpoints,
      handleReplayActiveTask,
      handleOpenReplayFile,
      projectAuthoringTarget,
      workspaceRpcTarget.remoteSessionId,
      handleNextAttentionTask,
      handleOpenAgentManager,
      simulatorCommandAvailable,
      sidePaneCommandAvailable,
      openAgentManagerShortcutLabel,
      openStudioShortcutLabel,
      experimentalTools,
      openNotificationCenterShortcutLabel,
      activeTaskId,
      handleCreateTaskIfWritable,
      presentationModeSetting.toggle,
      onOpenWorkspace,
      runVisibleWorkspaceCommand,
      openSettingsTab,
      openWorkspaceShortcutLabel,
      supportsEmbeddedBrowser,
      toggleSidebarShortcutLabel,
      toggleTerminalShortcutLabel,
      openSettingsShortcutLabel,
      switchThemeShortcutLabel,
      themeTarget,
      workspaceAbsPath,
      workspaceIdentity,
      workspaceReadOnlyReason,
      handleOpenArtifact,
      workspaceRemoteSessionId,
    ],
  );
  const taskFindDialogProps = useMemo<TaskFindDialogProps>(
    () => ({
      open: isTaskFindOpen,
      focusRequestId: taskFindFocusRequestId,
      isMacDesktop,
      conversationSearching: conversationFindSearching,
      conversationMatchCount: conversationFindMatchCount,
      conversationMatchIndex: conversationFindState.activeIndex,
      fileChangeMatchCount: fileChangeFindMatchCount,
      fileChangeMatchIndex: fileChangeFindState.activeIndex,
      onOpenChange: handleTaskFindOpenChange,
      onConversationFindChange: handleConversationFindChange,
      onConversationFindNavigate: handleConversationFindNavigate,
      onFileChangeFindChange: handleFileChangeFindChange,
      onFileChangeFindNavigate: handleFileChangeFindNavigate,
      onOpenFileChanges: handleOpenGitIfWritable,
    }),
    [
      conversationFindSearching,
      conversationFindMatchCount,
      conversationFindState.activeIndex,
      fileChangeFindMatchCount,
      fileChangeFindState.activeIndex,
      handleConversationFindChange,
      handleConversationFindNavigate,
      handleFileChangeFindChange,
      handleFileChangeFindNavigate,
      handleOpenGitIfWritable,
      handleTaskFindOpenChange,
      isMacDesktop,
      isTaskFindOpen,
      taskFindFocusRequestId,
    ],
  );

  return (
    <>
      {isQuickPickOpen ? (
        <Suspense fallback={null}>
          <CommandCenterDialog
            open={isQuickPickOpen}
            commands={quickPickCommands}
            workspaceAbsPath={workspaceAbsPath}
            workspaceIdentity={workspaceIdentity}
            workspaceRemoteSessionId={resolvedWorkspaceRemoteSessionId ?? workspaceRpcTarget.remoteSessionId ?? workspaceRemoteSessionId}
            activeTaskId={activeTaskId}
            activeTaskChangeSummary={activeTaskChangeSummary}
            workspaceTabs={commandCenterWorkspaceTabs}
            onOpenChange={setIsQuickPickOpen}
            presetQuery={commandCenterPresetQuery}
            onSelectTask={handleSelectTask}
            onSearchResultHighlightRequest={handleSearchResultHighlightRequest}
            onOpenCodeViewer={handleOpenCodeViewerIfWritable}
          />
        </Suspense>
      ) : null}

      {colorThemeSwitcherOpen ? <ColorThemeSwitcher onClose={() => setColorThemeSwitcherOpen(false)} /> : null}

      <FeedbackDialog
        open={feedbackOpen}
        draft={feedbackDraft ?? undefined}
        onOpenChange={(nextOpen) => {
          setFeedbackOpen(nextOpen);
          if (!nextOpen) setFeedbackDraft(null);
        }}
        platform={platform}
        loadUsageSnapshot={loadSupportBundleUsage}
      />
      <FolderTrustPrompt />
      <GitRepositoryTrustPrompt />
      {/* specs/safe-mode.md: persistent while this launch is in safe mode. */}
      <SafeModeBanner />
      {/* specs/task-quick-actions.md: mark all read, recent tasks, prompt jumps, fork and PR. */}
      <TaskQuickCommands
        activeTaskId={activeTaskId ?? null}
        activeTaskTitle={activeTaskTitle}
        workspacePath={workspaceAbsPath}
        workspaceIdentity={workspaceIdentity}
        onSelectTask={handleSelectTask}
      />
      {/* The leader key and its hint list (specs/keyboard-navigation.md, row 1663). */}
      <LeaderKeyOverlay />
      <FeatureLessonsDialog open={isFeatureLessonsOpen} onOpenChange={setIsFeatureLessonsOpen} />
      <TerminalSettingsImportDialog open={isTerminalImportOpen} onOpenChange={setIsTerminalImportOpen} />
      {isCloneRepositoryOpen ? <CloneRepositoryDialog open onOpenChange={setIsCloneRepositoryOpen} /> : null}
      {/* Presentation mode hides identity details wherever text is drawn (specs/app-ui-refresh-2026-10.md §1). */}
      <PresentationRedactionLayer workspacePath={workspaceAbsPath} />
      <KeyboardShortcutsDialog
        open={isKeyboardShortcutsOpen}
        onOpenChange={setIsKeyboardShortcutsOpen}
        onOpenShortcutSettings={() => handleOpenSettingsSection("shortcuts")}
      />
      {/* Resume a stopped task at the provider's reported usage-limit reset (row 3181). */}
      <ResumeAtResetClock />
      {/* Approve Once / Deny / Reply from notifications (specs/native-desktop-edges.md). */}
      {shouldMountNotificationActionHost({ isDesktop, isMacDesktop, platform }) ? (
        <NotificationActionHost />
      ) : null}
      {/* Remote control from a paired phone or browser (specs/remote-control.md). */}
      {isDesktop ? <RemoteControlHost /> : null}
      {/* Read-only task links served by this Mac (specs/task-share-read-only-link-row3152.md). */}
      {isDesktop ? <TaskShareHost /> : null}
      {isDesktop ? <McpBridgeHost /> : null}
      {/* MCP tools asked for by Engine API keys (specs/engine-api-mcp-tools.md). */}
      {isDesktop ? <ApiToolHost /> : null}
      {/* Videos asked for by Engine API keys with the media scope (specs/local-video-endpoint.md, "Engine port"). */}
      {isDesktop ? <ApiVideoHost /> : null}
      {/* Live session sharing (specs/collab.md) and the task-scoped agent computer (specs/agent-computer-browser-v153-row1371.md). */}
      {isDesktop ? <CollabHost /> : null}
      {isDesktop ? <CollabPeerHost /> : null}
      {isDesktop ? <ProjectShareHost /> : null}
      {isDesktop ? <LanRelayHost /> : null}
      {isDesktop ? (
        <ComputerUsePreviewPanel
          scope={computerPreviewScope}
          workspacePath={workspaceAbsPath}
          browserTab={computerBrowserTab}
          onOpenBrowser={() => {
            if (!computerBrowserTab) return;
            handleActivateSidePaneTab(computerBrowserTab.id);
            setIsSidePaneCollapsed(false);
          }}
        />
      ) : null}
      {isDesktop ? <MessagingChannelsHost /> : null}
      {/* The Quick Entry panel conversation (specs/desktop-windows.md, section 3). */}
      {isDesktop ? <QuickEntryConversationHost /> : null}
      {/* Opt-in Spotlight index of recent task titles (specs/shortcuts-and-spotlight.md). */}
      {isDesktop ? <SpotlightTaskReporter /> : null}
      {/* Companion pet overlay state (specs/companion-pet-overlay.md). */}
      {isDesktop ? <CompanionPetReporter /> : null}
      {/* Optional Engine resource HUD; it reads the existing local monitor only. */}
      {isDesktop ? <EngineResourceHudHost /> : null}
      {/* MCP bundle files opened with the app (specs/mcp-bundles.md). */}
      <McpBundleOpenFileHost />
      {/* orvlet:// recipe and extension links, reviewed before anything is saved (specs/orvlet-links.md). */}
      <OrvletLinkHost workspacePath={workspaceAbsPath} workspaceIdentity={workspaceIdentity} />
      {/* Task menu → Show last model request… and `/request` (specs/request-inspector.md). */}
      <LastModelRequestDialogHost />
      {/* `/limits` (specs/rate-limits-and-reset.md). */}
      <ProviderRateLimitsDialogHost />

      {/* Artifacts and MCP Apps open in the side pane on request (specs/artifacts.md). */}
      <SourceFileOpenerProvider workspacePath={workspaceAbsPath ?? ""} workspaceIdentity={workspaceIdentity}
        remoteSessionId={workspaceRpcTarget.remoteSessionId ?? undefined} taskId={activeTaskId ?? null}
        onOpen={workspaceReadOnlyReason ? undefined : handleOpenCodeViewerIfWritable}>
      <ArtifactOpenerProvider
        available={Boolean(platform.artifacts)}
        taskId={activeTaskId ?? null}
        workspacePath={workspaceAbsPath}
        workspaceIdentity={workspaceIdentity}
        remoteSessionId={workspaceRemoteSessionId}
        onOpen={handleOpenArtifact}
      >
      {/* Quote / Translate / Ask on a text selection in an Orvlet pane (specs/quick-quote-toolbar.md). */}
      <QuickQuoteToolbar />
      {workspaceAbsPath && isDocumentComparisonOpen ? (
        <Suspense fallback={null}>
          <DocumentComparisonDialog
            open={isDocumentComparisonOpen}
            onOpenChange={setIsDocumentComparisonOpen}
            workspacePath={workspaceAbsPath}
            workspaceIdentity={workspaceIdentity}
            remoteSessionId={workspaceRpcTarget.remoteSessionId ?? undefined}
            taskId={activeTaskId ?? null}
            onOpenSource={workspaceReadOnlyReason ? undefined : handleOpenCodeViewerIfWritable}
          />
        </Suspense>
      ) : null}
      {isDocumentScanOpen && documentScanAvailable(platform) ? (
        <Suspense fallback={null}>
          <DocumentScanDialog open={isDocumentScanOpen} onOpenChange={setIsDocumentScanOpen} />
        </Suspense>
      ) : null}
      {/* orvlet://shortcuts/open-artifact links: show the named view (specs/artifacts.md, "Views and links"). */}
      <ArtifactViewRequestHost />
      <InitialDesignCanvasOpener activeTaskId={activeTaskId ?? null} />
      <WorkspaceShellLayout
        services={services}
        councilSlot={councilSlot}
        workspaceReadOnlyReason={workspaceReadOnlyReason}
        workspaceMainView={workspaceMainView}
        codePresentation={effectiveCodePresentation}
        onCodePresentationChange={setCodePresentation}
        pluginStoreOpenVersion={pluginStoreOpenVersion}
        onSidebarUsedFromSettings={handleSidebarUsedFromSettings}
        openAutomationId={openAutomationId}
        openAutomationTab={openAutomationTab}
        onWorkspaceMainViewChange={setWorkspaceMainView}
        onOpenAutomationConsumed={handleOpenAutomationConsumed}
        handleOpenAutomations={handleOpenAutomations}
        handleOpenPluginStore={handleOpenPluginStoreForScope}
        handleManageInstalledPlugins={handleManageInstalledPlugins}
        onConnectRemote={onConnectRemote}
        onSelectRemoteProject={onSelectRemoteProject}
        onCancelRemoteProject={onCancelRemoteProject}
        onReconnectRemoteWorkspace={onReconnectRemoteWorkspace}
        reconnectingRemoteWorkspaceKeys={reconnectingRemoteWorkspaceKeys}
        remoteWorkspaceErrorByWorkspaceKey={remoteWorkspaceErrorByWorkspaceKey}
        reconnectingRemoteWorkspaceLogsByWorkspaceKey={
          reconnectingRemoteWorkspaceLogsByWorkspaceKey
        }
        remoteConnectionLogs={remoteConnectionLogs}
        onCreateTask={handleCreateTaskIfWritable}
        onCreateConversationTask={onCreateConversationTask}
        onResolveConversationWorkspace={onResolveConversationWorkspace}
        onOpenWorkspace={onOpenWorkspace}
        onOpenFolderFromWorkspaceMenu={onOpenFolderFromWorkspaceMenu}
        onOpenProjectFolderPath={onOpenProjectFolderPath}
        onOpenRemoteWorkspace={onOpenRemoteWorkspace}
        onCreateScratchWorkspace={onCreateScratchWorkspace}
        remoteConnectionInProgress={remoteConnectionInProgress}
        allowOpenWorkspace={allowOpenWorkspace}
        allowRemoteWorkspace={allowRemoteWorkspace}
        remoteWorkspaceSessions={remoteWorkspaceSessions}
        workspaceAbsPath={workspaceAbsPath}
        workspaceRemoteSessionId={resolvedWorkspaceRemoteSessionId ?? workspaceRpcTarget.remoteSessionId ?? workspaceRemoteSessionId}
        workspaceIdentity={workspaceIdentity}
        isWorkspaceVisible={isWorkspaceVisible}
        isDesktop={isDesktop}
        isMacDesktop={isMacDesktop}
        workspaceShellOrvletState={workspaceShellOrvletState}
        theme={theme}
        isMacFullscreen={isMacFullscreen}
        desktopWindowChromeState={desktopWindowChromeState}
        macWindowControlsLeftPaddingPx={macWindowControlsLeftPaddingPx}
        sidebarContainerRef={sidebarContainerRef}
        toggleSidebarShortcutLabel={toggleSidebarShortcutLabel}
        newTaskShortcutLabel={newTaskShortcutLabel}
        goBackShortcutLabel={goBackShortcutLabel}
        goForwardShortcutLabel={goForwardShortcutLabel}
        toggleSidePaneShortcutLabel={toggleSidePaneShortcutLabel}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        canTaskNavBack={canTaskNavBack}
        canTaskNavForward={canTaskNavForward}
        isTerminalOpen={isTerminalOpen}
        isSidebarVisible={isSidebarVisible}
        isBrowserOpen={isBrowserOpen}
        supportsEmbeddedBrowser={supportsEmbeddedBrowser}
        isGitOpen={isGitOpen}
        isWorkChatOpen={isWorkChatOpen}
        isSidePaneOpen={isSidePaneOpen}
        summaryPanelVariantOverride={summaryPanelVariantOverride}
        onSummaryPanelVariantOverrideChange={setSummaryPanelVariantOverride}
        sidePaneState={sidePaneState}
        recentClosedSidePaneTabs={recentClosedSidePaneTabs}
        shellPanelIds={shellPanelIds}
        projectName={projectName}
        workspaceTabs={workspaceTabs}
        activeTaskId={activeTaskId}
        sidePaneOwnerId={sidePaneOwnerId}
        sidePaneTaskId={sidePaneTaskId}
        activeTraceId={activeTraceId}
        activeSessionId={activeSessionId}
        activeTaskProvider={activeTaskProvider}
        resolvedActiveTaskMeta={resolvedActiveTaskMeta}
        activeTaskTitle={activeTaskTitle}
        activeTaskChangeSummary={activeTaskChangeSummary}
        gitWorktreeReviewSourceId={gitWorktreeReviewSourceId}
        gitWorktreeChangeSummary={gitWorktreeChangeSummary}
        activeGitSourceId={activeGitSourceId}
        requestedReviewCommit={reviewCommitRequest}
        onReviewCommitConsumed={consumeReviewCommitRequest}
        gitState={gitState}
        browserNavigationRequest={browserNavigationRequest}
        browserRestoreUrls={browserRestoreUrls}
        taskNativeSessionLogFile={taskNativeSessionLogFile}
        taskSessionFile={taskSessionFile}
        testMessages={testMessages}
        conversationFindActiveIndex={conversationFindState.activeIndex}
        conversationFindNavigationRequestId={conversationFindState.navigationRequestId}
        conversationFindQuery={conversationFindState.query}
        onConversationFindMatchStateChange={handleConversationFindMatchStateChange}
        searchResultHighlightRequest={searchResultHighlightRequest}
        onSearchResultHighlightDone={handleSearchResultHighlightDone}
        fileChangeFindActiveIndex={fileChangeFindState.activeIndex}
        fileChangeFindNavigationRequestId={fileChangeFindState.navigationRequestId}
        fileChangeFindQuery={fileChangeFindState.query}
        onFileChangeFindMatchCountChange={setFileChangeFindMatchCount}
        reloadSessionDisabled={reloadSessionDisabled}
        reloadSessionPending={reloadSessionPending}
        handleReloadSession={handleReloadSession}
        handleSelectTask={handleSelectTask}
        handleTaskNavBack={handleTaskNavBack}
        handleTaskNavForward={handleTaskNavForward}
        handleStartDraftInWorkspace={handleStartDraftInWorkspace}
        handleOpenCommandCenter={handleOpenQuickPick}
        handleRefreshGit={handleRefreshGit}
        handleOpenGitReview={handleOpenGitReview}
        handleBrowserUrlChange={handleBrowserUrlChange}
        handleBrowserPageMetadataChange={handleBrowserPageMetadataChange}
        handleToggleSidebar={handleToggleSidebar}
        handleToggleTerminal={handleToggleTerminalIfWritable}
        handleToggleBrowser={handleToggleBrowser}
        handleOpenBrowserTab={handleOpenBrowserTab}
        handleOpenTemporarySession={handleOpenTemporarySession}
        handleEndTemporarySession={handleEndTemporarySession}
        handleOpenTreemapping={handleOpenTreemappingIfWritable}
        handleOpenWhiteboard={handleOpenWhiteboard}
        handleOpenDeveloperTools={handleOpenDeveloperTools}
        handleOpenRunDebug={handleOpenRunDebug}
        handleOpenFindInFiles={handleOpenFindInFiles}
        handleOpenSpecs={handleOpenSpecs}
        handleOpenNotes={handleOpenNotes}
        handleOpenTerminalTab={handleOpenTerminalTabIfWritable}
        handleTerminalInitialInputConsumed={handleTerminalInitialInputConsumed}
        handleToggleGit={handleToggleGitIfWritable}
        handleToggleWorkChat={handleToggleWorkChat}
        handleOpenWorkChatPane={handleOpenWorkChatPane}
        handleToggleSidePane={handleToggleSidePane}
        handleOpenBrowserUrl={handleOpenBrowserUrl}
        handleOpenCodeViewer={handleOpenCodeViewerIfWritable}
        handleAutoOpenAssistantPptx={handleAutoOpenAssistantPptx}
        handleOpenSubagentSession={handleOpenSubagentSession}
        handleOpenBackgroundBash={handleOpenBackgroundBash}
        handleOpenBackgroundTasks={handleOpenBackgroundTasks}
        handleOpenAgentOffice={handleOpenAgentOffice}
        handleOpenTerminalAt={handleOpenTerminalAt}
        handleMoveSidePaneTab={handleMoveSidePaneTab}
        handleSplitSidePane={handleSplitSidePane}
        handleResizeSidePaneSplit={handleResizeSidePaneSplit}
        handleCloseSidePaneRegion={handleCloseSidePaneRegion}
        handleFocusSidePaneRegion={handleFocusSidePaneRegion}
        handleCloseSidePaneLowerRegion={handleCloseSidePaneLowerRegion}
        handleOpenSubagentDirectory={handleOpenSubagentDirectory}
        handleSyncSubagentSessionTabs={handleSyncSubagentSessionTabs}
        handleOpenSelectionSideChat={handleOpenSelectionSideChat}
        handleOpenPlanDetail={handleOpenPlanDetail}
        handleOpenWorkflowRun={handleOpenWorkflowRun}
        handleOpenWorkflowRunDirectory={handleOpenWorkflowRunDirectory}
        handleOpenWorkflowActorSession={handleOpenWorkflowActorSession}
        handleOpenWorkflowWorkspace={handleOpenWorkflowWorkspace}
        handleOpenWorkflowArtifact={handleOpenWorkflowArtifact}
        handleCloseCodeViewer={handleCloseCodeViewer}
        handleCloseGit={handleCloseGit}
        handleActivateSidePaneTab={handleActivateSidePaneTab}
        handleReorderSidePaneTab={handleReorderSidePaneTab}
        handleCloseSidePaneTab={handleCloseSidePaneTab}
        handleCloseOtherSidePaneTabs={handleCloseOtherSidePaneTabs}
        handleKeepSidePaneTab={handleKeepSidePaneTab}
        handleCloseAllSidePaneTabs={handleCloseAllSidePaneTabs}
        handleReopenClosedSidePaneTab={handleReopenClosedSidePaneTab}
        handleBrowserNavigationRequestHandled={handleBrowserNavigationRequestHandled}
        setIsTerminalOpen={setIsTerminalOpen}
        setGitSelectedSourceId={setGitSelectedSourceId}
        // taskFindDialogProps It is object prop, The creation will give shell In the current update, every round of new quotes is seen.
        taskFindDialogProps={taskFindDialogProps}
      />
      </ArtifactOpenerProvider>
      </SourceFileOpenerProvider>
    </>
  );
}
