/* eslint-disable max-lines -- Root currently starts the processing flow and workspace shell wiring; first, consolidate the entry point to avoid scattering state across layers. */
import { addOpenTriageDraftListener } from "@/lib/triageEvents.js";
import { normalizeIdleCacheCompaction } from "@orvlet/shared/prompt-cache-idle";
import { useStartFreshTaskBridge } from "@/v4/resumeCostWarning.js";
import { addOpenWorktreeTaskListener } from "@/git-action-menu/worktreeTaskEvents.js";
import { carryPeerDraft } from "@/v4/composer/peerDraftMachine.js";
import { addOpenSshLinkListener } from "@/lib/sshLinkEvents.js";
import type { SshConnectionPrefill } from "@/hooks/useRemoteConnectionForm.js";
import { addOpenProjectNewTaskListener } from "@/lib/projectNewTaskEvents.js";
import { AssistantCodeCommentFeatureProvider } from "@/AssistantCodeCommentFeatureProvider.js";
import { DirectoryBrowser } from "@/DirectoryBrowser.js";
import { ScopedErrorBoundary } from "@/ErrorBoundary.js";
import { SSHDialog } from "@/SSHDialog.js";
import { LazySettingsPage as SettingsPage } from "@/LazySettingsPage.js";
import { Button } from "@/components/ui/button.js";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { useProviderHealthScheduler } from "@/hooks/useProviderHealth.js";
import { useDynamicWorkflowAvailabilityLoader } from "@/hooks/useDynamicWorkflowAvailability.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { PlatformProvider } from "@/hooks/usePlatform.js";
import { GitAuthProblemDialog } from "@/git-action-menu/GitAuthProblemDialog.js";
import { UpdateAvailableNotice } from "@/settings/UpdateAvailableNotice.js";
import { UpdateInstallHost } from "@/settings/UpdateInstallDialog.js";
import { useRemoteConnectionLogs } from "@/hooks/useRemoteConnectionLogs.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useTabPersistence } from "@/hooks/useTabPersistence.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import { WebWorkbenchWindowTitle } from "@/lib/windowTitle.js";
import { CLOSE_ACTIVE_CONTEXT_REQUEST_EVENT } from "@/lib/closeActiveContext.js";
import {
  CODE_COMMENT_PREVIEW_RESTORE_BROADCAST_CHANNEL,
  CODE_COMMENT_REMOVE_BROADCAST_CHANNEL,
  isCodeCommentPayload,
  isCodeCommentRemovePayload,
  markCodeCommentRemoved,
} from "@/lib/codeCommentContext.js";
import { setDefaultFileDisplayBasePath } from "@/lib/fileDisplay.js";
import { readRendererLaunchTimings, shouldReportLaunchToInput } from "@/lib/launchToInputReport.js";
import { markStartupPhase } from "@/lib/startupTrace.js";
import {
  shouldBlockRootRender,
  shouldOpenFallbackWorkspaceAfterCreate,
  shouldShowRootStartupLoading,
} from "@/lib/rootStartupGate.js";
import { countAllUnreadTasks } from "@/lib/unreadTaskCount.js";
import { logger } from "@/logger.js";
import { OnboardingDialog } from "@/onboarding/OnboardingDialog.js";
import { ContinueInWorktreeDialogHost } from "@/v4/ContinueInWorktreeDialog.js";
import { TrajectoryRetryDialogHost } from "@/v4/TrajectoryRetryDialog.js";
import { MoveToRunnerDialogHost } from "@/runner-handoff/MoveToRunnerDialog.js";
import { MoveTaskBackDialogHost } from "@/runner-handoff/MoveTaskBackDialog.js";
import { DiffsWorkerPoolProvider } from "@/root/DiffsWorkerPoolProvider.js";
import { RootShell } from "@/root/RootShell.js";
import { HoldToDictateHost } from "@/voice/HoldToDictateHost.js";
import { QuitHoldOverlay } from "@/quit-hold/QuitHoldOverlay.js";
import { HistorySwipeNavigation } from "@/navigation/HistorySwipeNavigation.js";
import { StartupShellOverlay } from "@/root/StartupShellOverlay.js";
import { RootWorkspaceContent } from "@/root/RootWorkspaceContent.js";
import { resolveRootWorkspaceShellTarget } from "@/root/rootWorkspaceShellTarget.js";
import type { RootProps } from "@/root/types.js";
import { useDesktopNativeThemeSync } from "@/root/useDesktopNativeThemeSync.js";
import { useRemoteWorkspaceHistory } from "@/root/useRemoteWorkspaceHistory.js";
import { useRemoteWorkspaceTabLifecycle } from "@/root/useRemoteWorkspaceTabLifecycle.js";
import { useRootPlatformEffects } from "@/root/useRootPlatformEffects.js";
import { addSuggestedTaskStartListener } from "@/lib/suggestedTaskStart.js";
import { useQuickEntryIntake } from "@/root/useQuickEntryIntake.js";
import { useOpenedFilesIntake } from "@/root/useOpenedFilesIntake.js";
import { useAppshotIntake } from "@/root/useAppshotIntake.js";
import { useUserBrowserShareIntake } from "@/root/useUserBrowserShareIntake.js";
import { SelectedTextAiActionIntake } from "@/root/SelectedTextAiActionIntake.js";
import { useRootProviderSettingsSnapshot } from "@/root/useRootProviderSettingsSnapshot.js";
import { useRootProviderStateRefresh } from "@/root/useRootProviderStateRefresh.js";
import {
  resolveActivatedRemoteWorkspaceTarget,
  startSuggestedTaskFromRoot,
  useRootWorkspaceActions,
} from "@/root/useRootWorkspaceActions.js";
import { StoreProvider, useOrvletStore } from "@/store/StoreProvider.js";
import { TabStoreProvider, useTabStore, useTabStoreApi } from "@/store/TabStoreProvider.js";
import { useCodeCommentPreviewStore } from "@/store/codeCommentPreviewStore.js";
import { setMcpStorePlatform } from "@/store/mcpStore.js";
import { registerBaseWorkspaceServices } from "@/store/remoteWorkspaceSessionStore.js";
import { isSettingsTab, isWorkspaceTab } from "@/store/tabStore.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import {
  APP_RUNTIME_PREFERENCES_CHANGED_BROADCAST_CHANNEL,
  normalizeAutoCompactStrategy,
  normalizeAutoCompactThresholdPercent,
  resolveAskUserQuestionAutoResolutionEnabled,
  appRuntimePreferencesChangedBroadcastPayloadSchema,
  DesktopCommandIds,
  type IPlatformService,
  type RemoteTarget,
} from "@orvlet/shared";
import { LucideProvider, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

const DEFAULT_LUCIDE_STROKE_WIDTH = 1.5;
interface RemoteConnectionOpenPreference {
  preferredKind?: RemoteTarget["kind"];
  preferredWslDistro?: string;
  sshPrefill?: SshConnectionPrefill;
  autoSelectDirectory?: string;
}

export interface RootIntakeCapabilitiesInput {
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  isStartupRenderBlocked: boolean;
  hasCompletedFullRestore: boolean;
  isTaskWindow: boolean;
  platform: Pick<
    IPlatformService,
    | "takeQuickEntries"
    | "onQuickEntryAvailable"
    | "syncQuickEntryTarget"
    | "takeOpenedFiles"
    | "onOpenedFilesAvailable"
    | "onSelectedTextAiActionRequested"
    | "completeSelectedTextAiAction"
    | "installDownloadedUpdate"
    | "consumeUpdateInstallResult"
    | "onUpdateAvailable"
  >;
}

export interface RootIntakeCapabilities {
  quickEntryIntakeEnabled: boolean;
  openedFilesIntakeEnabled: boolean;
  appshotIntakeEnabled: boolean;
  userBrowserShareIntakeEnabled: boolean;
  selectedTextAiActionIntakeMounted: boolean;
  holdToDictateMounted: boolean;
  quitHoldOverlayEnabled: boolean;
  updateInstallHostMounted: boolean;
  updateAvailableNoticeMounted: boolean;
}

/**
 * Resolves narrow desktop shell intake gates for Root without globally enabling Electron-only
 * hosts in OrvletMac (`isDesktop: false, isMacDesktop: true`) or plain browser web.
 */
export function resolveRootIntakeCapabilities({
  isDesktop,
  isMacDesktop,
  isStartupRenderBlocked,
  hasCompletedFullRestore,
  isTaskWindow: taskWindow,
  platform,
}: RootIntakeCapabilitiesInput): RootIntakeCapabilities {
  const desktopHost = Boolean(isDesktop);
  const nativeDesktopShell = Boolean(isDesktop || isMacDesktop);
  const intakeReady = !isStartupRenderBlocked && hasCompletedFullRestore;

  const hasQuickEntryCapability = Boolean(
    platform.takeQuickEntries || platform.onQuickEntryAvailable || platform.syncQuickEntryTarget,
  );
  const hasOpenedFilesCapability = Boolean(
    platform.takeOpenedFiles || platform.onOpenedFilesAvailable,
  );
  const hasSelectedTextAiActionCapability = Boolean(
    platform.onSelectedTextAiActionRequested && platform.completeSelectedTextAiAction,
  );

  return {
    quickEntryIntakeEnabled: nativeDesktopShell && intakeReady && hasQuickEntryCapability,
    openedFilesIntakeEnabled: nativeDesktopShell && intakeReady && hasOpenedFilesCapability,
    appshotIntakeEnabled: desktopHost && intakeReady,
    userBrowserShareIntakeEnabled: desktopHost && intakeReady,
    selectedTextAiActionIntakeMounted:
      Boolean(isMacDesktop) && !taskWindow && hasSelectedTextAiActionCapability,
    holdToDictateMounted: desktopHost && Boolean(isMacDesktop) && !taskWindow,
    quitHoldOverlayEnabled: desktopHost,
    updateInstallHostMounted:
      desktopHost && Boolean(platform.installDownloadedUpdate && platform.consumeUpdateInstallResult),
    updateAvailableNoticeMounted: desktopHost && Boolean(platform.onUpdateAvailable),
  };
}

/**
 * Root — the application root component
 *
 * The outer layer is StoreProvider (connecting broadcast services) + TabStoreProvider; the inner layer handles authentication and routing.
 */
export function Root(props: RootProps) {
  return (
    <LucideProvider strokeWidth={DEFAULT_LUCIDE_STROKE_WIDTH}>
      {/*
       * Previously, lucide.tsx wrapped each icon and fixed the default strokeWidth at 1.5.
       * Now that the wrapper file has been removed, if it isn't injected at the root layer, Lucide icons in buttons, lists, and toolbars will use 2,
       * making them look thicker and tighter at the same size class. Here we use the official LucideProvider to keep the default value,
       * while retaining the ability to override strokeWidth for individual symbols.
       */}
      <TooltipProvider>
        {/*
         * There will be a lot of news in the meeting tooltip. Provider If you follow each tooltip The example is created,
         * React When clicking on the switching task, the structure will be synchronized to the same number level Radix Upward-down trees; the root layer can be shared once to retain zero delay configuration.
         */}
        <ServiceProvider services={props.services}>
          <PlatformProvider platform={props.platform}>
            <StoreProvider
              broadcastService={props.services.broadcastService}
            >
              <TabStoreProvider>
                <DiffsWorkerPoolProvider>
                  <AssistantCodeCommentFeatureProvider
                    enabled={props.assistantCodeCommentCardsEnabled}
                  >
                    <RootInner {...props} />
                  </AssistantCodeCommentFeatureProvider>
                </DiffsWorkerPoolProvider>
              </TabStoreProvider>
            </StoreProvider>
          </PlatformProvider>
        </ServiceProvider>
      </TooltipProvider>
    </LucideProvider>
  );
}

function RootInner({
  services,
  platform,
  initialWorkspaceAbsPath,
  unavailableWorkspacePath,
  initialWorkspaceIdentity,
  initialWorkspacePurpose,
  initialTaskId,
  isDesktop,
  isMacDesktop,
  restoreSession = true,
  supportsSettings = true,
  allowOpenWorkspace = true,
  preferDirectoryBrowser,
  supportsEmbeddedBrowser: explicitSupportsEmbeddedBrowser,
  allowRemoteWorkspace = true,
  initialWorkspaceLoadingFallback,
  statusFirstWindowTitle,
}: RootProps) {
  useEffect(() => {
    setMcpStorePlatform(platform);
    return () => {
      setMcpStorePlatform(null);
    };
  }, [platform]);

  useEffect(
    () => () => {
    },
    [],
  );


  const { intl, locale } = useOrvletIntl();
  const theme = useOrvletStore((state) => state.theme);
  const {
    settings: appSettings,
    update: updateAppSettings,
    refresh: refreshAppSettings,
  } = useSettings();
  // The only loader of the dynamic workflow availability snapshot, at the app-level ServiceProvider;
  // automation pages and the run panel only read it. It is read again when the "Allow dynamic
  // workflows" setting changes (specs/dynamic-workflows.md, "Availability").
  useProviderHealthScheduler();
  useDynamicWorkflowAvailabilityLoader(
    services.clientConfigService,
    appSettings?.dynamicWorkflowsEnabled,
  );
  const rootModelSelectionRead = useModelSelectionServiceView(services.modelSelectionService);
  const rootModelSelectionErrorNode =
    rootModelSelectionRead.state.status === "error" ? (
      <div className="fixed right-4 bottom-4 z-50 flex max-w-sm items-center gap-3 rounded-lg border border-destructive/30 bg-surface-raised px-3 py-2 text-ui-base text-foreground shadow-lg">
        <span className="min-w-0 flex-1">
          {intl.formatMessage({ id: "root.modelSelection.loadFailed" })}
        </span>
        <Button type="button" variant="ghost" size="sm" onClick={rootModelSelectionRead.reload}>
          <RefreshCw className="size-3.5" aria-hidden="true" />
          {intl.formatMessage({ id: "common.retry" })}
        </Button>
      </div>
    ) : null;
  const [remoteConnectionDialogOpen, setRemoteConnectionDialogOpen] = useState(false);
  const [remoteConnectionOpenPreference, setRemoteConnectionOpenPreference] =
    useState<RemoteConnectionOpenPreference | null>(null);
  const [directoryBrowserOpen, setDirectoryBrowserOpen] = useState(false);
  const [remoteConnectionInProgress, setRemoteConnectionInProgress] = useState(false);
  const [remoteConnectionRequestId, setRemoteConnectionRequestId] = useState<string | null>(null);
  const [isCreatingFallbackWorkspace, setIsCreatingFallbackWorkspace] = useState(false);
  const { connectionLogs: remoteConnectionLogs, resetConnectionLogs: resetRemoteConnectionLogs } =
    useRemoteConnectionLogs(remoteConnectionRequestId);
  const [isBootstrappingInitialWorkspace, setIsBootstrappingInitialWorkspace] = useState(
    Boolean(initialWorkspaceAbsPath),
  );
  const previousRemoteConnectionInProgressRef = useRef(false);
  const didRequestFallbackWorkspaceRef = useRef(false);
  const rootInnerMountedRef = useRef(true);
  const [hasEnteredNativeThemeSyncSurface, setHasEnteredNativeThemeSyncSurface] = useState(false);

  useEffect(() => {
    return () => {
      rootInnerMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const disposable = services.broadcastService.onMessage((message) => {
      if (message.channel === APP_RUNTIME_PREFERENCES_CHANGED_BROADCAST_CHANNEL) {
        const parsed = appRuntimePreferencesChangedBroadcastPayloadSchema.safeParse(
          message.payload,
        );
        if (!parsed.success) {
          logger.warn("[settings] Prefer to broadcast when leaving ineffective operation", {
            issues: parsed.error.issues,
          });
          return;
        }
        void refreshAppSettings();
        void services.orvletAgentService.syncAppRuntimePreferences(parsed.data).catch((error) => {
          logger.warn("[settings] Preference fails when synchronizing through windows", error);
        });
        return;
      }

      if (message.channel === CODE_COMMENT_PREVIEW_RESTORE_BROADCAST_CHANNEL) {
        if (!isCodeCommentPayload(message.payload) || !message.payload.id) {
          return;
        }
        useCodeCommentPreviewStore.getState().restoreCommentFromAttachment({
          ...message.payload,
          id: message.payload.id,
        });
        return;
      }

      if (message.channel !== CODE_COMMENT_REMOVE_BROADCAST_CHANNEL) {
        return;
      }

      if (!isCodeCommentRemovePayload(message.payload)) {
        return;
      }

      // Closing the documents tab after PreviewPane It will be removed and no longer depend on it PreviewPane Hearing the window cleaning incident.
      // here is Root Sync cleaning during the life cycle renderer grade preview store, Avoid reopen the file and restore the old comment.
      markCodeCommentRemoved(message.payload);
      useCodeCommentPreviewStore.getState().removeCommentBySource(message.payload);
    });

    return () => {
      disposable.dispose();
    };
  }, [refreshAppSettings, services.broadcastService, services.orvletAgentService]);

  useEffect(() => {
    if (!appSettings) {
      return;
    }
    void services.orvletAgentService
      .syncAppRuntimePreferences({
        askUserQuestionAutoResolutionEnabled:
          resolveAskUserQuestionAutoResolutionEnabled(appSettings.askUserQuestionAutoResolutionEnabled),
        modelIoFullRetentionEnabled: appSettings.modelIoFullRetentionEnabled === true,
        autoCompactThresholdPercent: normalizeAutoCompactThresholdPercent(appSettings.autoCompactThresholdPercent),
        autoCompactStrategy: normalizeAutoCompactStrategy(appSettings.autoCompactStrategy),
        attachmentTokenBudget: appSettings.attachmentTokenBudget ?? null,
        contextHandoffMaxChars: appSettings.contextHandoffMaxChars ?? null,
        idleCacheCompaction: normalizeIdleCacheCompaction(appSettings.idleCacheCompaction),
      })
      .catch((error) => {
        logger.warn("[settings] Preference to fail when starting", error);
      });
  }, [
    appSettings?.askUserQuestionAutoResolutionEnabled,
    appSettings?.modelIoFullRetentionEnabled,
    appSettings?.autoCompactThresholdPercent,
    appSettings?.autoCompactStrategy,
    appSettings?.attachmentTokenBudget,
    appSettings?.contextHandoffMaxChars,
    appSettings?.idleCacheCompaction?.enabled,
    appSettings?.idleCacheCompaction?.minTokens,
    services.orvletAgentService,
  ]);

  const tabs = useTabStore((state) => state.tabs);
  const windowWorkspaceTabs = useMemo(() => tabs.filter(isWorkspaceTab), [tabs]);
  const activeTabId = useTabStore((state) => state.activeTabId);
  const activeWorkspacePath = useTabStore((state) => state.activeWorkspacePath);
  const activeWorkspaceIdentity = useTabStore((state) => state.activeWorkspaceIdentity);
  const activeTab = activeTabId ? (tabs.find((tab) => tab.id === activeTabId) ?? null) : null;
  const activeWorkspaceTab = activeTab && isWorkspaceTab(activeTab) ? activeTab : null;
  const isSettingsTabActive = activeTab ? isSettingsTab(activeTab) : false;
  const {
    workspaceShellPath,
    workspaceIdentity: workspaceShellIdentity,
    workspaceRemoteSessionId: workspaceShellRemoteSessionId,
  } = resolveRootWorkspaceShellTarget({
    activeWorkspaceTab,
    activeWorkspacePath,
    activeWorkspaceIdentity,
    // Settings The cover is still covered tab To complete remote identity, avoid notifications and side boards to create repeated subscriptions.
    workspaceTabs: windowWorkspaceTabs,
  });
  const workspaceScopedServices = useWorkspaceServices(
    workspaceShellPath,
    workspaceShellRemoteSessionId,
    workspaceShellIdentity,
  );

  const localWorkspacePathForRemoteConnection = useTabStore((state) => {
    const activeTab = state.activeTabId
      ? state.tabs.find((tab) => tab.id === state.activeTabId)
      : null;
    if (
      !activeTab ||
      !isWorkspaceTab(activeTab) ||
      activeTab.remoteSessionId ||
      activeTab.remoteTarget ||
      activeTab.workspaceIdentity ||
      activeTab.workspacePurpose === "conversation"
    ) {
      return undefined;
    }
    return activeTab.workspacePath;
  });
  const totalUnreadTaskCount = useOrvletSessionStore((state) =>
    countAllUnreadTasks(state.workspaces),
  );
  const addTab = useTabStore((state) => state.addTab);
  const activateTabByPath = useTabStore((state) => state.activateTabByPath);
  const tabStoreApi = useTabStoreApi();
  const refreshProviderState = useRootProviderStateRefresh(services);
  useRootProviderSettingsSnapshot(services);
  const shouldPreferDirectoryBrowser = Boolean(preferDirectoryBrowser);
  const supportsEmbeddedBrowser = explicitSupportsEmbeddedBrowser ?? Boolean(isDesktop);

  useEffect(() => {
    // by trans workspace the task list needs a stable local/root services”The entrance.
    // The table end renderer It will be registered once, but Web The test entrance will also be directly hanged Root;
    // here again Root props Register the bottom and avoid the current remote activation workspace Local list of remote errors host.
    registerBaseWorkspaceServices(services);
  }, [services]);

  const handleOpenRemoteConnection = useCallback((preference?: RemoteConnectionOpenPreference) => {
    setRemoteConnectionOpenPreference(preference ?? null);
    setRemoteConnectionDialogOpen(true);
  }, []);
  const handleOpenDirectoryBrowser = useCallback(() => {
    setDirectoryBrowserOpen(true);
  }, []);
  const {
    setWorkspaceActionError,
    startDraftInWorkspace,
    startNewTaskFromActiveWorkspace,
    handleSelectProject,
    handleSelectConversationWorkspace,
    handleResolveConversationWorkspace,
    handleCreateConversationTask,
    handleOpenWorkspace,
    handleOpenFolderFromWorkspaceMenu,
    handleCreateScratchWorkspace,
    handleCreateTask,
    handleBackFromSettings,
  } = useRootWorkspaceActions({
    intl,
    platform,
    services,
    tabStoreApi,
    addTab,
    activeWorkspacePath,
    activeWorkspaceIdentity,
    supportsSettings,
    allowOpenWorkspace,
    preferDirectoryBrowser: shouldPreferDirectoryBrowser,
    openDirectoryBrowser: handleOpenDirectoryBrowser,
    refreshProviderState,
    updateAppSettings,
    onOpenRemoteConnection: allowRemoteWorkspace ? handleOpenRemoteConnection : undefined,
    // A task window (specs/desktop-windows.md) shows one task: session groups are off there and
    // it neither restores nor persists them (the same switch the remote web client uses).
    ...(isTaskWindow() ? { workbenchGroupClientMode: "web-remote-replayable" as const } : {}),
  });
  // "New worktree task" in the Git pane opens the worktree as its own project (specs/worktrees.md).
  useEffect(
    () =>
      addOpenWorktreeTaskListener(({ worktreePath, draftText, fromWorkspaceKey }) => {
        if (fromWorkspaceKey) carryPeerDraft(fromWorkspaceKey, worktreePath);
        void (async () => {
          await handleSelectProject(worktreePath, { focusExistingWindow: false });
          // "Check out PR #N" (specs/github.md): the pull request's text goes into the new-task
          // draft of the worktree project; the user reviews it and sends.
          if (draftText) {
            startNewTaskFromActiveWorkspace("checkout-pull-request", {
              initialPrompt: draftText,
              targetWorkspace: { workspacePath: worktreePath },
            });
          }
        })();
      }),
    [handleSelectProject, startNewTaskFromActiveWorkspace],
  );
  // "Triage a problem" (specs/problem-triage.md): a project-less task whose draft holds the playbook.
  useEffect(
    () =>
      addOpenTriageDraftListener(({ playbook }) => {
        void (async () => {
          try {
            const path = await handleResolveConversationWorkspace();
            handleSelectConversationWorkspace(path);
            startNewTaskFromActiveWorkspace("triage-problem", {
              initialPrompt: playbook,
              targetWorkspace: { workspacePath: path },
            });
          } catch {
            // handleResolveConversationWorkspace records the error and keeps the current workspace.
          }
        })();
      }),
    [handleResolveConversationWorkspace, handleSelectConversationWorkspace, startNewTaskFromActiveWorkspace],
  );
  // A new-task link by Git remote (specs/shortcuts-and-spotlight.md, row 1854): select the open project and
  // start a new-task draft there. The prompt, when the link has one, is only put into the draft.
  useEffect(
    () =>
      addOpenProjectNewTaskListener(({ workspacePath, prompt }) => {
        void (async () => {
          await handleSelectProject(workspacePath, { focusExistingWindow: false });
          startNewTaskFromActiveWorkspace("new-task-link", {
            ...(prompt ? { initialPrompt: prompt } : {}),
            targetWorkspace: { workspacePath },
          });
        })();
      }),
    [handleSelectProject, startNewTaskFromActiveWorkspace],
  );
  // A confirmed orvlet://ssh link (specs/orvlet-links.md): open the connection form for its host; the
  // prompt waits here until that connection's workspace opens, then becomes the new session's draft.
  const pendingSshLinkPromptRef = useRef<string | null>(null);
  useEffect(
    () =>
      addOpenSshLinkListener(({ host, username, port, folder, prompt }) => {
        pendingSshLinkPromptRef.current = prompt ?? null;
        handleOpenRemoteConnection({
          preferredKind: "ssh",
          sshPrefill: { host, ...(username ? { username } : {}), ...(port ? { port } : {}) },
          ...(folder ? { autoSelectDirectory: folder } : {}),
        });
      }),
    [handleOpenRemoteConnection],
  );
  const handleRemoteWorkspaceActivated = useCallback(
    ({
      workspacePath,
      workspaceIdentity,
    }: {
      workspacePath: string;
      workspaceIdentity: string;
    }) => {
      const linkPrompt = pendingSshLinkPromptRef.current;
      pendingSshLinkPromptRef.current = null;
      if (linkPrompt) {
        startNewTaskFromActiveWorkspace("ssh-link", {
          initialPrompt: linkPrompt,
          // The activated workspace may be this connection's remote Host; route to its exact
          // session, because a remote identity alone is refused as a new-task target.
          targetWorkspace: resolveActivatedRemoteWorkspaceTarget(workspacePath, workspaceIdentity),
        });
        return;
      }
      startDraftInWorkspace(workspacePath, workspaceIdentity);
    },
    [startDraftInWorkspace, startNewTaskFromActiveWorkspace],
  );

  const {
    remoteWorkspaceSessions,
    reconnectingRemoteWorkspaceKeys,
    remoteWorkspaceErrorByWorkspaceKey,
    reconnectingRemoteWorkspaceLogsByWorkspaceKey,
    buildPersistedTabPatch,
    restorePersistedSession,
    handleCancelRemoteProject,
    handleSelectRemoteProject,
    handleConnectRemote,
    handleReconnectRemoteWorkspace,
    handleRemoteWorkspaceTabsClosed,
  } = useRemoteWorkspaceHistory({
    intl,
    services,
    platform,
    supportsSettings,
    allowRemoteWorkspace,
    // conversation backing workspace Only local desktop owners regain links; remote windows and mobile
    // shared-host attachment Therefore, it is not possible to create an independent local runtime or change replayable The border.
    ensureConversationWorkspaceOnRestore: isDesktop && restoreSession && !initialWorkspaceIdentity,
    deferInactiveWorkspaceRestore: isDesktop && restoreSession && !initialWorkspaceIdentity,
    unavailableWorkspacePath,
    tabStoreApi,
    activateTabByPath,
    addTab,
    onWorkspaceActivated: handleRemoteWorkspaceActivated,
  });

  useEffect(() => {
    // fileDisplay is not told to use basePath; at this point it needs to fall back to the "Active Current" workspace.
    // The clean tool layer cannot get inside the window workspace It can only be returned to the absolute path, which leads to mention / The file display is not brief enough in the input box.
    // here by Root in workspace When switching, synchronize a current upper text, retaining the tool layer reuse and not Zustand Depending on hard-setting into the tool function.
    setDefaultFileDisplayBasePath(activeWorkspacePath);
  }, [activeWorkspacePath]);

  useEffect(() => {
    if (!activeWorkspacePath) {
      return;
    }

    setWorkspaceActionError(null);
  }, [activeWorkspacePath, setWorkspaceActionError]);

  const { isRestoring, hasCompletedInitialRestore, hasCompletedFullRestore } = useTabPersistence({
    settingService: supportsSettings ? services.settingService : undefined,
    // When the first installment of an unconnected account, provider Entrance will be later workspace to recover.
    // If it first recovered workspace, ChatView mount It will trigger the draft session Preheat and report error behind the login page.
    restoreSession,
    persistSession: restoreSession,
    restorePersistedSession,
    buildPersistPatch: buildPersistedTabPatch,
  });

  // Start block is the desktop window protection period, mobile Web Remote control in Root There was a match before/Load the page.
  // Web Continue to use it gate will be workspace tab Injection before rendering RootShell, Discover the browser.
  const isStartupRenderBlocked = shouldShowRootStartupLoading({
    isDesktop,
    welcomeScreenOpen: false,
    isRestoring,
    isBootstrappingInitialWorkspace: isBootstrappingInitialWorkspace || isCreatingFallbackWorkspace,
  });

  const launchReportedRef = useRef(false);
  useEffect(() => {
    if (
      !shouldReportLaunchToInput({
        isStartupRenderBlocked,
        welcomeScreenOpen: false,
        alreadyReported: launchReportedRef.current,
      })
    ) {
      return;
    }
    launchReportedRef.current = true;
    markStartupPhase("rootRestoreDone");
    // Tabs are restored and open-workspace requests are subscribed: Main may now deliver folders opened from
    // Finder, orvlet:// links or a second instance (held until now so the restore cannot replace them).
    platform.notifyRendererReady();
    const timings = readRendererLaunchTimings();
    if (!timings || !timings.marks) {
      return; // Lack of point(Not a table/not injected marks),The whole group jumped
    }
  }, [isStartupRenderBlocked, platform]);

  useRootPlatformEffects({
    initialWorkspaceAbsPath,
    initialWorkspaceIdentity,
    initialWorkspacePurpose,
    initialTaskId,
    // The system right key/Service Cold start entrance initialWorkspacePath We must first restore history tabs,
    // put the goal again workspace Joint activate. otherwise first addTab will be restoreTabs Replacement of the whole;
    // Directly prohibited restoreSession Let the others again workspace It all disappeared.
    canBootstrapInitialWorkspace: hasCompletedInitialRestore,
    addTab,
    setIsBootstrappingInitialWorkspace,
    platform,
    activateTabByPath,
    startDraftInWorkspace,
    startNewTaskFromActiveWorkspace,
    openWorkspace: handleOpenWorkspace,
    openWorkspacePath: (path) => {
      void handleSelectProject(path);
    },
    setWorkspaceActionError,
    allowOpenWorkspace,
    isDesktop,
    locale,
    tabs,
    activeWorkspacePath,
    activeWorkspaceIdentity,
    reconnectingRemoteWorkspaceKeys,
    remoteWorkspaceErrorByWorkspaceKey,
    totalUnreadTaskCount,
    hasCompletedFullTabRestore: hasCompletedFullRestore,
  });

  const intakeCapabilities = resolveRootIntakeCapabilities({
    isDesktop,
    isMacDesktop,
    isStartupRenderBlocked,
    hasCompletedFullRestore,
    isTaskWindow: isTaskWindow(),
    platform,
  });

  // Quick Entry / Shortcuts ask (specs/desktop-windows.md): report this window's project and start queued texts.
  useQuickEntryIntake({
    platform,
    enabled: intakeCapabilities.quickEntryIntakeEnabled,
    activeTab: activeWorkspaceTab,
    tabs,
    startNewTask: startNewTaskFromActiveWorkspace,
  });
  // Files opened with Orvlet (specs/dock-file-drop.md): a new task with the files attached.
  useOpenedFilesIntake({
    platform,
    enabled: intakeCapabilities.openedFilesIntakeEnabled,
    startNewTask: startNewTaskFromActiveWorkspace,
    activeWorkspaceKey: () => {
      const { activeWorkspacePath: path, activeWorkspaceIdentity: identity } = tabStoreApi.getState();
      return identity?.trim() || path || null;
    },
  });
  // Start fresh from the resume warning (specs/prompt-cache-idle.md): a new task in that workspace
  // whose draft links to the idle task; nothing is sent.
  const startFreshRequest = useStartFreshTaskBridge((state) => state.pending);
  useEffect(() => {
    if (!startFreshRequest) return;
    useStartFreshTaskBridge.getState().consume(startFreshRequest.requestId);
    startNewTaskFromActiveWorkspace("resume-start-fresh", {
      initialPrompt: startFreshRequest.initialPrompt,
      targetWorkspace: {
        workspacePath: startFreshRequest.workspacePath,
        ...(startFreshRequest.workspaceIdentity ? { workspaceIdentity: startFreshRequest.workspaceIdentity } : {}),
      },
    });
  }, [startFreshRequest, startNewTaskFromActiveWorkspace]);
  // Appshots (specs/appshots.md): attach captures Main pushes to the focused composer.
  useAppshotIntake({
    platform,
    enabled: intakeCapabilities.appshotIntakeEnabled,
  });
  // Browser extension context-menu page share (specs/browser-extension-page-share.md): opens an
  // unsent draft prefilled with the shared page or selection.
  useUserBrowserShareIntake({
    platform,
    enabled: intakeCapabilities.userBrowserShareIntakeEnabled,
    startNewTask: startNewTaskFromActiveWorkspace,
  });
  // Start task on a suggested-task chip (specs/suggested-tasks.md): a new task in the suggestion's
  // own workspace, sent through the Quick Entry path.
  useEffect(
    () =>
      addSuggestedTaskStartListener((request) =>
        startSuggestedTaskFromRoot(request, startNewTaskFromActiveWorkspace),
      ),
    [startNewTaskFromActiveWorkspace],
  );

  useEffect(() => {
    if (!platform.onCloseActiveContextRequest) {
      return;
    }

    return platform.onCloseActiveContextRequest(() => {
      const event = new Event(CLOSE_ACTIVE_CONTEXT_REQUEST_EVENT, { cancelable: true });
      window.dispatchEvent(event);
      if (event.defaultPrevented) {
        return;
      }

      // Closing the request for first broadcasting workspace level judgment side pane active tab.
      // No visible workspace or not closed side pane tab Then he returned to the window.
      void platform.executeDesktopCommand(DesktopCommandIds.CloseWindow);
    });
  }, [platform]);

  const canEnterNativeThemeSyncSurface = Boolean(
    !isStartupRenderBlocked &&
    (workspaceShellPath || isSettingsTabActive),
  );

  useEffect(() => {
    if (!canEnterNativeThemeSyncSurface) {
      return;
    }

    // macOS nativeTheme affects the window vibrancy. Sync it only once tabs are restored and the workspace or
    // settings surface is rendered, so the startup shell's background is not repainted while it is shown.
    setHasEnteredNativeThemeSyncSurface(true);
  }, [canEnterNativeThemeSyncSurface]);

  useDesktopNativeThemeSync({
    enabled: hasEnteredNativeThemeSyncSurface,
    isDesktop,
    isMacDesktop,
    platform,
    theme,
  });

  useRemoteWorkspaceTabLifecycle({
    tabs,
    activeWorkspaceTab,
    platform,
    onRemoteWorkspaceTabsClosed: handleRemoteWorkspaceTabsClosed,
  });

  useEffect(() => {
    if (
      shouldBlockRootRender({
        isRestoring,
        isBootstrappingInitialWorkspace,
      }) ||
      workspaceShellPath ||
      isSettingsTabActive ||
      !allowOpenWorkspace ||
      didRequestFallbackWorkspaceRef.current
    ) {
      return;
    }

    didRequestFallbackWorkspaceRef.current = true;
    setIsCreatingFallbackWorkspace(true);
    // Previously tab store The default emptiness will be Root Take to open workspace middle page.
    // After deleting the entire page process, start restore as empty or the entrance is not transmitted initialWorkspacePath The time must be Root
    // Fall back to the default workspace, avoiding the user first seeing an "Open workspace" intermediate or blank page.
    // This cannot be used today effect of cleanup As an abstractive cancellation: setIsCreatingFallbackWorkspace
    // or addTab after the workspaceShellPath Changes will allow React Run first cleanup, If I jumped finally,
    // start loading gate will remain forever true.
    services.fileService
      .ensureConversationWorkspace()
      .then((result) => {
        // Start the directory can be earlier than the session restart starts, and later than the restart is completed.
        // After returning must be tab store The latest active workspace Again judgment, avoid delayed default project stealing the last recovery tab.
        if (
          !shouldOpenFallbackWorkspaceAfterCreate({
            isMounted: rootInnerMountedRef.current,
            activeWorkspacePath: tabStoreApi.getState().activeWorkspacePath,
          })
        ) {
          return;
        }
        handleSelectConversationWorkspace(result.path);
      })
      .catch((error) => {
        if (!rootInnerMountedRef.current) {
          return;
        }
        logger.error("[Root] Start the default creation workspace failed", { error });
        setWorkspaceActionError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (rootInnerMountedRef.current) {
          setIsCreatingFallbackWorkspace(false);
        }
      });
  }, [
    allowOpenWorkspace,
    handleSelectConversationWorkspace,
    isBootstrappingInitialWorkspace,
    isRestoring,
    isSettingsTabActive,
    services.fileService,
    setWorkspaceActionError,
    tabStoreApi,
    workspaceShellPath,
  ]);

  useEffect(() => {
    if (!workspaceShellPath) {
      return;
    }

    logger.info(
      `[Root] settings view ${isSettingsTabActive ? "open" : "closed"} workspace=${workspaceShellPath}`,
    );
  }, [isSettingsTabActive, workspaceShellPath]);

  const handleRemoteConnectionDialogOpenChange = useCallback((open: boolean) => {
    setRemoteConnectionDialogOpen(open);
    if (!open) {
      setRemoteConnectionOpenPreference(null);
      pendingSshLinkPromptRef.current = null;
    }
  }, []);

  const remoteConnectionDialog = allowRemoteWorkspace ? (
    <SSHDialog
      onConnect={handleConnectRemote}
      onSelectProject={handleSelectRemoteProject}
      onCancelSession={handleCancelRemoteProject}
      localWorkspacePath={localWorkspacePathForRemoteConnection}
      remoteWorkspaceSessions={remoteWorkspaceSessions}
      open={remoteConnectionDialogOpen}
      onOpenChange={handleRemoteConnectionDialogOpenChange}
      onFlowActiveChange={setRemoteConnectionInProgress}
      onFlowRequestIdChange={setRemoteConnectionRequestId}
      preferredKind={remoteConnectionOpenPreference?.preferredKind}
      preferredWslDistro={remoteConnectionOpenPreference?.preferredWslDistro}
      sshPrefill={remoteConnectionOpenPreference?.sshPrefill}
      autoSelectDirectory={remoteConnectionOpenPreference?.autoSelectDirectory}
      hideTriggerWhenClosed
    />
  ) : null;
  const directoryBrowserDialog = directoryBrowserOpen ? (
    <ScopedErrorBoundary
      scope="directory-browser"
      resetKeys={["directory-browser"]}
      variant="silent"
    >
      <DirectoryBrowser
        services={services}
        onCancel={() => setDirectoryBrowserOpen(false)}
        onSelect={(path) => {
          setDirectoryBrowserOpen(false);
          void handleSelectProject(path, { focusExistingWindow: false });
        }}
      />
    </ScopedErrorBoundary>
  ) : null;

  useEffect(() => {
    const wasInProgress = previousRemoteConnectionInProgressRef.current;
    if (!wasInProgress && remoteConnectionInProgress) {
      resetRemoteConnectionLogs();
    }
    previousRemoteConnectionInProgressRef.current = remoteConnectionInProgress;
  }, [remoteConnectionInProgress, resetRemoteConnectionLogs]);

  const settingsLayerProps = {
    isDesktop,
    isMacDesktop,
    captionWorkspacePath: activeWorkspacePath,
    onBack: activeWorkspacePath ? handleBackFromSettings : undefined,
    onCreateTask: handleCreateTask,
    onOpenWorkspace: handleOpenWorkspace,
    allowOpenWorkspace,
  };

  const enableStatusFirstWebTitle = Boolean(statusFirstWindowTitle || (!isDesktop && !isTaskWindow()));
  const windowTitleSyncNode = (
    <WebWorkbenchWindowTitle
      enabled={enableStatusFirstWebTitle}
      activeWorkspacePath={activeWorkspacePath}
      activeWorkspaceIdentity={activeWorkspaceIdentity}
      isSettingsTabActive={isSettingsTabActive}
    />
  );

  // The cached startup shell stays over the live shell until the live sidebar and composer have filled in.
  const startupShellNode = (
    <StartupShellOverlay
      enabled={Boolean(isDesktop)}
      blocked={isStartupRenderBlocked}
      hasWorkspaceSurface={Boolean(workspaceShellPath) && !isSettingsTabActive}
      isMacDesktop={isMacDesktop}
    />
  );

  if (isStartupRenderBlocked) {
    // Tabs are still being restored: keep showing the same cached shell the renderer painted before the
    // Local Host was ready (specs/standalone-desktop.md, "Startup"), not a separate loading screen.
    return (
      <RootShell>
        {windowTitleSyncNode}
        {rootModelSelectionErrorNode}
        {remoteConnectionDialog}
        {directoryBrowserDialog}
        {startupShellNode}
      </RootShell>
    );
  }

  if (
    !workspaceShellPath &&
    !isDesktop &&
    initialWorkspaceAbsPath &&
    initialWorkspaceLoadingFallback
  ) {
    // Not a table entrance workspace tab by effect Injection, the first one cannot return null.
    // Continue the entrance loading, wait until the task list has workspaceShellPath Then switch again, to avoid exposing the browser’s white bottom.
    return (
      <RootShell>
        {windowTitleSyncNode}
        {rootModelSelectionErrorNode}
        {initialWorkspaceLoadingFallback}
        {directoryBrowserDialog}
      </RootShell>
    );
  }

  return (
    <RootShell>
      {windowTitleSyncNode}
      {rootModelSelectionErrorNode}
      {remoteConnectionDialog}
      {directoryBrowserDialog}
      {startupShellNode}
      {intakeCapabilities.selectedTextAiActionIntakeMounted ? (
        <SelectedTextAiActionIntake
          platform={platform}
          enabled={appSettings?.sendToOrvletServices === true}
        />
      ) : null}
      {intakeCapabilities.holdToDictateMounted && appSettings?.voiceHoldToDictate === true ? (
        <HoldToDictateHost platform={platform} />
      ) : null}
      <QuitHoldOverlay enabled={intakeCapabilities.quitHoldOverlayEnabled} />
      <HistorySwipeNavigation />
      {intakeCapabilities.updateInstallHostMounted ? <UpdateInstallHost platform={platform} /> : null}
      {intakeCapabilities.updateAvailableNoticeMounted ? <UpdateAvailableNotice platform={platform} /> : null}
      <GitAuthProblemDialog />
      <>
        {/* The new guide belongs to the application level preferences; it is also to be loaded when there is no project to respond to the manually open request of the setup page. */}
        {!workspaceShellPath ? (
          isSettingsTabActive ? (
            <ScopedErrorBoundary
              scope="settings-page"
              resetKeys={["settings-root"]}
              variant="panel"
              className="h-full"
            >
              <SettingsPage {...settingsLayerProps} />
            </ScopedErrorBoundary>
          ) : null
        ) : (
          <RootWorkspaceContent
            workspaceScopedServices={workspaceScopedServices}
            workspaceShellPath={workspaceShellPath}
            workspaceIdentity={workspaceShellIdentity}
            workspaceRemoteSessionId={workspaceShellRemoteSessionId}
            activeWorkspacePath={activeWorkspacePath}
            isSettingsTabActive={isSettingsTabActive}
            handleConnectRemote={handleConnectRemote}
            handleSelectRemoteProject={handleSelectRemoteProject}
            handleCancelRemoteProject={handleCancelRemoteProject}
            handleReconnectRemoteWorkspace={handleReconnectRemoteWorkspace}
            handleCreateTask={handleCreateTask}
            handleCreateConversationTask={handleCreateConversationTask}
            handleResolveConversationWorkspace={handleResolveConversationWorkspace}
            handleOpenWorkspace={handleOpenWorkspace}
            handleOpenFolderFromWorkspaceMenu={handleOpenFolderFromWorkspaceMenu}
            handleOpenProjectFolderPath={handleSelectProject}
            handleOpenRemoteWorkspace={
              allowRemoteWorkspace ? handleOpenRemoteConnection : undefined
            }
            handleCreateScratchWorkspace={handleCreateScratchWorkspace}
            remoteConnectionInProgress={remoteConnectionInProgress}
            remoteWorkspaceSessions={remoteWorkspaceSessions}
            allowRemoteWorkspace={allowRemoteWorkspace}
            handleBackFromSettings={handleBackFromSettings}
            reconnectingRemoteWorkspaceKeys={reconnectingRemoteWorkspaceKeys}
            remoteWorkspaceErrorByWorkspaceKey={remoteWorkspaceErrorByWorkspaceKey}
            reconnectingRemoteWorkspaceLogsByWorkspaceKey={
              reconnectingRemoteWorkspaceLogsByWorkspaceKey
            }
            remoteConnectionLogs={remoteConnectionLogs}
            allowOpenWorkspace={allowOpenWorkspace}
            isDesktop={isDesktop}
            isMacDesktop={isMacDesktop}
            supportsEmbeddedBrowser={supportsEmbeddedBrowser}
          />
        )}
        <ScopedErrorBoundary
          scope="onboarding-dialog"
          resetKeys={[workspaceShellIdentity?.trim() || workspaceShellPath]}
          variant="silent"
        >
          <OnboardingDialog
            workspacePath={workspaceShellPath || undefined}
            workspaceIdentity={workspaceShellIdentity}
            isDesktop={Boolean(isDesktop || isMacDesktop)}
          />
        </ScopedErrorBoundary>
        {/* `/worktree` (specs/worktrees.md, "Continue a task in a new worktree"): one dialog per window. */}
        <ScopedErrorBoundary scope="continue-in-worktree-dialog" resetKeys={["continue-in-worktree"]} variant="silent">
          <ContinueInWorktreeDialogHost />
          <TrajectoryRetryDialogHost />
        </ScopedErrorBoundary>
        {/* Move to runner (specs/cloud-runner-sessions.md): desktop windows that can open SSH workspaces. */}
        {isDesktop && allowRemoteWorkspace ? (
          <ScopedErrorBoundary scope="move-to-runner-dialog" resetKeys={["move-to-runner"]} variant="silent">
            <MoveToRunnerDialogHost
              remoteWorkspaceSessions={remoteWorkspaceSessions}
              connectRemote={handleConnectRemote}
              selectRemoteProject={handleSelectRemoteProject}
              cancelRemoteSession={handleCancelRemoteProject}
            />
          </ScopedErrorBoundary>
        ) : null}
        {/* Move back to this Mac (specs/task-host-move.md, "Desktop"): mounted with Move to runner. */}
        {isDesktop && allowRemoteWorkspace ? (
          <ScopedErrorBoundary scope="move-task-back-dialog" resetKeys={["move-task-back"]} variant="silent">
            <MoveTaskBackDialogHost />
          </ScopedErrorBoundary>
        ) : null}
      </>
    </RootShell>
  );
}
