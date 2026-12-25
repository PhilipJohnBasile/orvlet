/* eslint-disable max-lines */
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import type { OpenArtifactRequest } from "@/artifacts/artifactSidePaneTab.js";
import { openArtifactSidePane } from "@/artifacts/openArtifactSidePane.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { terminalInstanceRegistry } from "@/terminal/terminalInstanceRegistry.js";
import { OPEN_TERMINAL_LINK_EVENT, type OpenTerminalLinkDetail } from "@/lib/terminalLink.js";
import {
  applySidePaneGroupGeometry,
  liveGroupGeometry,
  useSidePaneGroupGeometryBridge,
} from "@/lib/sidePaneGroupGeometry.js";
import { normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { useSettings } from "@/hooks/useSettingService.js";
import { resolveTerminalOpenTarget, resolveTerminalShortcutTarget } from "@/lib/terminalLocation.js";
import { createUuid, isTemporaryBrowserPartition, temporaryBrowserPartitionKind } from "@orvlet/shared";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import type { EmbeddedBrowserOpenUrlRequest, IPlatformService } from "@orvlet/shared";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
// NOTE: side pane terminal sessions move up to a module-level registry so they can cross workspaces.
// When closing a terminal tab, the release must be cleared in order to kill the PTY, avoiding permanently orphaned processes in the registry.
import { sidePaneTerminalSessionRegistry } from "@/terminal/sidePaneTerminalSessionRegistry.js";
import { confirmCloseRunningTerminal } from "@/terminal/terminalCloseConfirmation.js";
import {
  mcpAppPanelsChanged,
  mcpAppPanelsOfScope,
  readStoredMcpAppPanels,
  restoreStoredMcpAppPanels,
  writeStoredMcpAppPanels,
} from "@/artifacts/mcpAppPanelStore.js";
import {
  buildTaskSidePaneMemoryKey,
  getSidePaneCollapsedPreference,
  readTaskSidePaneMemoryState,
  saveTaskSidePaneCollapsedPreference,
  saveTaskSidePaneMemoryState,
} from "@/lib/taskSidePaneMemory.js";
import { addDraftSessionPromotedListener } from "@/lib/draftSessionPromotion.js";
import {
  adoptDraftSidePaneTabs,
  closeSidePaneTab,
  closeSidePaneTabForParent,
  closeGitSidePane,
  closeCodeViewerSidePane,
  openWhiteboardSidePane,
  openModelTrajectorySidePane,
  openTerminalSidePane,
  openSubagentSessionSidePane,
  openSubagentDirectorySidePane,
  openSelectionSideChatPane,
  openPlanDetailSidePane,
  openWorkflowRunSidePane,
  replaceWorkflowRunSidePane,
  openWorkflowRunDirectorySidePane,
  openWorkflowActorSessionSidePane,
  openWorkflowWorkspaceSidePane,
  openWorkflowArtifactSidePane,
  activateDeveloperToolsSidePane,
  activateRunDebugSidePane,
  activateFindInFilesSidePane,
  activateSpecsSidePane,
  activateNotesSidePane,
  openBrowserSidePane,
  openOrActivateBrowserSidePaneByUrl,
  findBrowserSidePaneTabByUrl,
  applyBrowserUseSidePaneEvent,
  applyRestoredBrowserUseShells,
  selectBrowserUseSidePaneOnOpen,
  applyBrowserUseSidePaneVisibilityEvent,
  applyBrowserTabResidencyEvent,
  BROWSER_USE_OPERATION_INDICATOR_DURATION_MS,
  openCodeViewerSidePane,
  openCodeViewerPreviewSidePane,
  keepSidePanePreviewTab,
  openCodeViewerSidePanes,
  activateGitSidePane,
  activateWorkChatSidePane,
  clearTerminalInitialInput,
  getActiveSidePaneTab,
  getVisibleSidePaneTabs,
  isExperimentalWorkspaceTab,
  sidePaneOwnerKey,
  markBrowserUseSidePaneTabOperation,
  reorderSidePaneTab,
  resolveSidePaneScopeState,
  restoreSidePaneTab,
  setActiveSidePaneTab,
  syncSubagentSessionSidePaneTabs,
  toggleBrowserSidePane,
  toggleGitSidePane,
  toggleWorkChatSidePane,
  updateBrowserSidePaneTab,
  stampSidePaneTabsOwnership,
  type BrowserSidePaneMetadata,
  type TreemappingSidePaneTab,
  type OpenScopedSubagentSideTabRequest,
  type OpenBackgroundBashSideTabRequest,
  openBackgroundBashSidePane,
  openBackgroundTasksSidePane,
  type OpenBackgroundTasksSideTabRequest,
  openAgentOfficeSidePane,
  openSessionInfoSidePane,
  type OpenAgentOfficeSideTabRequest,
  deviceScreenSidePaneTabId,
  openDeviceScreenSidePane,
  type OpenScopedSubagentDirectorySideTabRequest,
  type OpenSelectionSideChatRequest,
  type OpenScopedPlanDetailSideTabRequest,
  type OpenScopedWorkflowRunSideTabRequest,
  type OpenScopedWorkflowRunDirectorySideTabRequest,
  type OpenScopedWorkflowActorSessionSideTabRequest,
  type OpenScopedWorkflowArtifactSideTabRequest,
  type OpenScopedWorkflowWorkspaceSideTabRequest,
  type WorkspaceSidePaneState,
  type WorkspaceSidePaneTab,
} from "@/lib/workspaceSidePane.js";
import { logger } from "@/logger.js";
import { getPathLeaf, joinFilePath, toFileUrl } from "@/lib/path.js";
import { shouldOpenWorkflowArtifactInBrowser } from "@/lib/workflowArtifactOpen.js";
import { useWhiteboardStore } from "@/store/whiteboardStore.js";
import { useModelTrajectoryOpenBridge } from "@/hooks/useModelTrajectoryOpenBridge.js";
import { useEnvironmentBrowserOpenBridge } from "@/environments/environmentBrowserBridge.js";
import { useServices } from "@/hooks/useServices.js";
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import { clearSelectionSideChat } from "@/lib/selectionSideChatRuntime.js";
import { clearConversationSelectionReferenceScope } from "@/lib/conversationSelectionReference.js";
import { subscribeTaskLifecycle } from "@/lib/taskLifecycleEvents.js";
import { reportDeviceScreenTabClosed, subscribeSimulatorArchiveReports } from "@/lib/simulatorLifecycleReporter.js";
import {
  deviceScreenReplacementRegionOverride,
  moveSidePaneTabToRegion,
  reconcileSidePaneRegions,
  resolveSidePaneRegionView,
  hasExplicitSidePaneSplit,
  openSidePaneSplit,
  focusSidePaneRegion,
  mergeSidePaneRegion,
  resizeSidePaneSplit,
  getSidePaneTabRegion,
  type SidePaneRegion,
} from "@/lib/sidePaneRegions.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  currentSidePaneLayoutWindowKey,
  useSidePaneRegionLayoutStore,
} from "@/lib/sidePaneRegionLayoutStore.js";
import {
  readStoredSidePaneGroupTree,
  storedSidePaneGroupTreeWrite,
  writeStoredSidePaneGroupTree,
} from "@/lib/sidePaneGroupTreeStore.js";
import {
  backgroundTasksRequestWorkspaceKey,
  useBackgroundTasksOpenBridge,
  useBackgroundWorkStartedStore,
  type BackgroundTasksOpenRequest,
} from "@/lib/backgroundTasksBridge.js";
import {
  deviceScreenRequestWorkspaceKey,
  publishOpenDeviceScreenTabs,
  useDeviceScreenCloseBridge,
  useDeviceScreenOfferStore,
  useDeviceScreenOpenBridge,
  type DeviceScreenCloseRequest,
  type DeviceScreenOpenRequest,
} from "@/lib/deviceScreenBridge.js";
import { useSessionInfoOpenBridge, type SessionInfoOpenRequest } from "@/lib/sessionInfoBridge.js";

export interface BrowserNavigationRequest {
  id: string;
  targetTabId: string;
  url: string;
}

/**
 * Where a browser open request lands. A popup of a tab the user does not control carries a
 * Main-assigned `browser:agent-popup:` id: it always opens as its own new, agent-marked tab under
 * that id, never by reusing a tab for the same URL (specs/browser-use.md).
 */
export function resolveBrowserOpenTarget(
  payload: EmbeddedBrowserOpenUrlRequest,
  createId: () => string,
): { isShareUrl: boolean; targetTabId: string; agentOpened: boolean } {
  const agentPopupTabId = payload.popupTabId?.startsWith("browser:agent-popup:")
    ? payload.popupTabId
    : undefined;
  return {
    isShareUrl: !agentPopupTabId && /^https?:\/\/[^/]+\/(?:cn\/)?share\/[^/]+$/u.test(payload.url),
    targetTabId: agentPopupTabId ?? `browser:${createId()}`,
    // An agent-controlled guest's popup stays a model-operated tab, not a new user tab.
    agentOpened: Boolean(agentPopupTabId) || isAgentOpenedBrowserPopup(payload),
  };
}

function isAgentOpenedBrowserPopup(payload: EmbeddedBrowserOpenUrlRequest): boolean {
  // The human webview owner uses unclaimed-iab; legacy-iab and iab:<uuid> are both owned by the Agent
  // The controlled text's sourceTabId also prevents ordinary external links/terminal links from being mistaken for a modal popup.
  return Boolean(payload.sourceTabId && payload.browserId && payload.browserId !== "unclaimed-iab");
}

/**
 * Window temporary sessions (`user-<uuid>`) whose last tab is among `closedTabIds`: closing that
 * last tab ends the session and Main discards its storage (specs/browser-use.md, "Temporary
 * signed-out sessions"). Task-shared sessions are never auto-ended here: the task's agent may
 * still use one; they end at task release, an explicit End session, window close or quit.
 */
function emptiedTemporaryWindowPartitions(
  state: WorkspaceSidePaneState | null,
  closedTabIds: ReadonlySet<string>,
): string[] {
  const closed = new Set<string>();
  const remaining = new Set<string>();
  for (const tab of state?.tabs ?? []) {
    const partition =
      tab.type === "browser" || tab.type === "browser-use" ? tab.partition : undefined;
    if (!partition || temporaryBrowserPartitionKind(partition) !== "window") continue;
    if (closedTabIds.has(tab.id)) closed.add(partition);
    else remaining.add(partition);
  }
  return [...closed].filter((partition) => !remaining.has(partition));
}

import {
  canReopenSidePaneTab,
  isAdmittedSidePaneTabCurrent,
  prepareReopenedSidePaneTab,
  rememberClosedSidePaneTabs,
  removeClosedSidePaneTabs,
  type RecentClosedSidePaneTab,
} from "@/lib/closedSidePaneTabs.js";
export type { RecentClosedSidePaneTab } from "@/lib/closedSidePaneTabs.js";

function createTerminalSidePaneTitle(
  current: WorkspaceSidePaneState | null,
  workspaceAbsPath: string,
): string {
  const baseTitle = getPathLeaf(workspaceAbsPath) || "Terminal";
  const usedTitles = new Set(
    current?.tabs
      .filter((tab) => tab.type === "terminal")
      .map((tab) => tab.title.trim())
      .filter(Boolean) ?? [],
  );

  if (!usedTitles.has(baseTitle)) {
    return baseTitle;
  }

  for (let index = 2; ; index += 1) {
    const candidate = `${baseTitle} ${index}`;
    if (!usedTitles.has(candidate)) {
      return candidate;
    }
  }
}

export function useAppPanels(options: {
  workspaceAbsPath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string | null;
  activeTaskId: string | null;
  /** Stability and official tasks id, As a side bar dialogue isolate the boundaries. */
  sidePaneOwnerId: string | null;
  isDesktop?: boolean;
  /**
   * Visibility: whether the view is presented to the user right now (false
   * when the settings page covers it). This hook intentionally does not
   * consume it — Browser View events are main-side authority transfers, and
   * the subscription must not be affected by visibility; subscriptions stay
   * active even when the settings overlay is visible.
   */
  isWorkspaceVisible?: boolean;
  supportsEmbeddedBrowser?: boolean;
  defaultWhiteboardNamePrefix: string;
  platform?: Pick<
    IPlatformService,
    | "onOpenBrowserUrl"
    | "onBrowserViewReady"
    | "onBrowserViewOperation"
    | "onBrowserViewVisibility"
    | "onBrowserViewCloseTab"
    | "onBrowserViewSuspend"
    | "onBrowserViewRestore"
    | "browserViewCloseTab"
    | "browserViewEnsureResident"
    | "browserViewRestoreTabs"
    | "browserViewOpenTemporarySession"
    | "browserViewEndTemporarySession"
    | "simulatorLifecycle"
  >;
}) {
  const requestConfirmation = useConfirmDialog();
  const {
    workspaceAbsPath,
    workspaceIdentity,
    workspaceRemoteSessionId,
    activeTaskId,
    sidePaneOwnerId,
    isDesktop,
    supportsEmbeddedBrowser: explicitSupportsEmbeddedBrowser,
    defaultWhiteboardNamePrefix,
    platform,
  } = options;
  const supportsEmbeddedBrowser = explicitSupportsEmbeddedBrowser ?? Boolean(isDesktop);
  const activeWorkspaceKey = workspaceIdentity?.trim() || workspaceAbsPath;
  const { orvletAgentService, orvletSessionService } = useServices();
  const { intl } = useOrvletIntl();
  const isOfficeMode = useIsOfficeMode();
  const sidePaneMemoryKey = useMemo(
    () =>
      buildTaskSidePaneMemoryKey({
        workspacePath: workspaceAbsPath,
        workspaceIdentity,
        taskId: activeTaskId,
      }),
    [activeTaskId, workspaceAbsPath, workspaceIdentity],
  );
  const initialSidePaneMemoryState = readTaskSidePaneMemoryState(sidePaneMemoryKey);

  // Repair description: the previous terminal area was fixed in <main> At the bottom, the page will be loaded directly Terminal,
  // Not only the default occupation height, it will also immediately create a terminal session. here it is converted to a clear switch, default closed,
  // Only after the user is clicked Terminal, This will not appear"terminal Not to open"The question.
  const [isTerminalOpen, setIsTerminalOpen] = useState(false);
  // Default terminal location (specs/app-ui-refresh-2026-10.md §3).
  const { settings: panelSettings } = useSettings();
  const defaultTerminalLocation = normalizeAppearancePreferences(
    panelSettings?.appearancePreferences,
  ).defaultTerminalLocation;
  // Repair Description: The right side of the shared panel ( browser / code-viewer)It needs to be closed.
  // If you don’t get into the workspace, you’ll have the main session space, and"Start again only when the user initially looks"The expectation is the opposite.
  const [sidePaneState, setSidePaneState] = useState<WorkspaceSidePaneState | null>(
    initialSidePaneMemoryState.sidePaneState,
  );
  const [isSidePaneCollapsed, setIsSidePaneCollapsed] = useState(
    getSidePaneCollapsedPreference(initialSidePaneMemoryState, sidePaneOwnerId) ??
      initialSidePaneMemoryState.isSidePaneCollapsed,
  );
  // Interaction description: the side bar display the hidden button on the App The outside, not the outside Sidebar within .
  // So even if the side bar is hidden, the entrance remains in the upper left corner, not appearing"There is no place to start again"the question;
  // At the same time, it is unified macOS Red Green Light Security Zone, avoid the button and system window controls overlap.
  // A task window (specs/desktop-windows.md) opens on its one task with the sidebar hidden.
  const [isSidebarVisible, setIsSidebarVisible] = useState(() => !isTaskWindow());
  const [browserNavigationRequest, setBrowserNavigationRequest] =
    useState<BrowserNavigationRequest | null>(null);
  const [allRecentClosedSidePaneTabs, setAllRecentClosedSidePaneTabs] = useState<
    RecentClosedSidePaneTab[]
  >([]);
  const recentClosedTabsRef = useRef(allRecentClosedSidePaneTabs);
  const mountedRef = useRef(true);
  const pendingClosesRef = useRef(
    new Set<{
      workspaceKey: string;
      tab: WorkspaceSidePaneTab;
      invalidated: boolean;
    }>(),
  );
  const experimentalToolsRef = useRef(false);
  experimentalToolsRef.current = panelSettings?.experimentalWorkspaceTools === true;
  const isOfficeModeRef = useRef(isOfficeMode);
  isOfficeModeRef.current = isOfficeMode;
  const updateClosedTabs = useCallback((next: RecentClosedSidePaneTab[]) => {
    recentClosedTabsRef.current = next;
    if (mountedRef.current) setAllRecentClosedSidePaneTabs(next);
  }, []);
  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = subscribeTaskLifecycle((event) => {
      for (const admission of pendingClosesRef.current) {
        if (
          admission.workspaceKey === event.workspaceKey &&
          admission.tab.ownerTaskId === event.taskId
        ) {
          admission.invalidated = true;
        }
      }
      updateClosedTabs(
        recentClosedTabsRef.current.filter(
          (item) =>
            item.workspaceKey !== event.workspaceKey || item.tab.ownerTaskId !== event.taskId,
        ),
      );
    });
    return () => {
      mountedRef.current = false;
      unsubscribe();
    };
  }, [updateClosedTabs]);
  const lastActiveSubagentTabByRootRef = useRef<Map<string, string>>(new Map());
  const sidePaneOwnerIdRef = useRef(sidePaneOwnerId);
  sidePaneOwnerIdRef.current = sidePaneOwnerId;
  const workspaceRemoteSessionIdRef = useRef(workspaceRemoteSessionId ?? null);
  workspaceRemoteSessionIdRef.current = workspaceRemoteSessionId ?? null;
  const activeWorkspaceKeyRef = useRef(activeWorkspaceKey);
  activeWorkspaceKeyRef.current = activeWorkspaceKey;
  const activeTabByOwnerRef = useRef<Map<string, string>>(new Map());
  const activeSidePaneMemoryKeyRef = useRef<string | null>(sidePaneMemoryKey);
  const latestSidePaneMemoryRef = useRef({
    sidePaneState,
    isSidePaneCollapsed,
  });
  latestSidePaneMemoryRef.current = {
    sidePaneState,
    isSidePaneCollapsed,
  };

  const revealSidePaneForCurrentOwner = useCallback(() => {
    setIsSidePaneCollapsed(false);
    latestSidePaneMemoryRef.current = {
      ...latestSidePaneMemoryRef.current,
      isSidePaneCollapsed: false,
    };
    saveTaskSidePaneCollapsedPreference(
      activeSidePaneMemoryKeyRef.current,
      sidePaneOwnerIdRef.current,
      false,
    );
  }, []);

  const commitSidePaneState = useCallback(
    (
      updater: (current: WorkspaceSidePaneState | null) => WorkspaceSidePaneState | null,
      commitOptions?: {
        restore?: boolean;
        opened?: boolean;
        regionOverrides?: ReadonlyMap<string, SidePaneRegion>;
      },
    ) => {
      const previous = latestSidePaneMemoryRef.current.sidePaneState;
      // Region placement (specs/side-pane-layout.md) is applied after every updater, so each open,
      // close and scope path keeps tabs in their region and places new tabs by the stored kinds.
      const next = reconcileSidePaneRegions(previous, updater(previous), {
        scope: {
          workspaceKey: activeWorkspaceKeyRef.current,
          ownerTaskId: sidePaneOwnerIdRef.current,
        },
        opened: commitOptions?.opened,
        lowerKinds: new Set(useSidePaneRegionLayoutStore.getState().lowerKinds),
        ...(commitOptions?.restore ? { restore: true } : {}),
        ...(commitOptions?.regionOverrides
          ? { regionOverrides: commitOptions.regionOverrides }
          : {}),
        isVisible: (tab) =>
          getVisibleSidePaneTabs([tab], {
            workspaceKey: activeWorkspaceKeyRef.current,
            ownerTaskId: sidePaneOwnerIdRef.current,
          }).length > 0,
      });
      // The ordinary side bar interaction and BrowserView IPC can be the same React batch The neighbors arrived.
      // If only BrowserView Updated Sync ref, The subsequent specific values will cover unentended opening, activation or ordering updates.
      // All sides write entrance united first submitted canonical ref, Ensure interaction with lifecycle Strictly mixed according to the receipt order.
      latestSidePaneMemoryRef.current = {
        ...latestSidePaneMemoryRef.current,
        sidePaneState: next,
      };
      setSidePaneState(next);
      // Cold restore (specs/side-pane-layout.md): every change to the explicit group tree of a scope is
      // written to this window's stored trees; merging back to one group removes that scope's entry.
      // Restoring another workspace's memory is not a change the user made and writes nothing, and a
      // commit for a different scope never removes another scope's entry.
      if (!commitOptions?.restore) {
        const write = storedSidePaneGroupTreeWrite(previous?.regionSplit, next?.regionSplit, {
          workspaceKey: activeWorkspaceKeyRef.current,
          ownerTaskId: sidePaneOwnerIdRef.current,
        });
        if (write) {
          writeStoredSidePaneGroupTree(
            currentSidePaneLayoutWindowKey(),
            write.scope,
            write.kind === "set" ? write.tree : null,
          );
        }
        // Row 1621 (specs/mcp-apps.md, "Panel retention across a relaunch"): the open MCP App
        // panels of this scope are stored for this window whenever they change.
        const panelScope = {
          workspaceKey: activeWorkspaceKeyRef.current,
          ownerTaskId: sidePaneOwnerIdRef.current,
        };
        if (mcpAppPanelsChanged(previous, next, panelScope)) {
          writeStoredMcpAppPanels(
            currentSidePaneLayoutWindowKey(),
            panelScope,
            mcpAppPanelsOfScope(next, panelScope),
          );
        }
      }
      return next;
    },
    [],
  );

  const commitOpenedSidePaneState = useCallback(
    (
      updater: (current: WorkspaceSidePaneState | null) => WorkspaceSidePaneState | null,
      commitOptions?: { regionOverrides?: ReadonlyMap<string, SidePaneRegion> },
    ) => {
      commitSidePaneState(
        (current) =>
          stampSidePaneTabsOwnership(updater(current), {
            ownerTaskId: sidePaneOwnerIdRef.current,
            workspaceKey: activeWorkspaceKeyRef.current,
            remoteSessionId: workspaceRemoteSessionId ?? null,
          }),
        { ...commitOptions, opened: true },
      );
    },
    [commitSidePaneState, workspaceRemoteSessionId],
  );

  useEffect(() => {
    const previousKey = activeSidePaneMemoryKeyRef.current;
    if (previousKey === sidePaneMemoryKey) {
      return;
    }

    // side pane It was workspace The momentum of the component, through workspace The change will be covered by a new rendering.
    // here is key Change the old first workspace of tabs/Write in the memory and restore the new workspace, Avoid Differences workspace The state.
    // the same workspace Internal change task should not affect side pane, therefore key No longer pressed task The dimension is cut.
    saveTaskSidePaneMemoryState(previousKey, latestSidePaneMemoryRef.current);
    const restored = readTaskSidePaneMemoryState(sidePaneMemoryKey);
    activeSidePaneMemoryKeyRef.current = sidePaneMemoryKey;
    commitSidePaneState(() => restored.sidePaneState, { restore: true });
    setIsSidePaneCollapsed(
      getSidePaneCollapsedPreference(restored, sidePaneOwnerIdRef.current) ??
        restored.isSidePaneCollapsed,
    );
  }, [commitSidePaneState, sidePaneMemoryKey]);

  useEffect(() => {
    return () => {
      saveTaskSidePaneMemoryState(
        activeSidePaneMemoryKeyRef.current,
        latestSidePaneMemoryRef.current,
      );
    };
  }, []);

  const hasVisibleSidePaneTabs = useCallback(
    (next: WorkspaceSidePaneState | null) =>
      Boolean(
        hasExplicitSidePaneSplit(next, {
          workspaceKey: activeWorkspaceKey,
          ownerTaskId: sidePaneOwnerId,
        }) ||
        (next &&
          getVisibleSidePaneTabs(next.tabs, {
            workspaceKey: activeWorkspaceKey,
            ownerTaskId: sidePaneOwnerId,
          }).length),
      ),
    [activeWorkspaceKey, sidePaneOwnerId],
  );

  const syncSidePaneCollapsedWithTabs = useCallback(
    (next: WorkspaceSidePaneState | null) => {
      const keepingEmptySplit = hasExplicitSidePaneSplit(
        latestSidePaneMemoryRef.current.sidePaneState,
        {
          workspaceKey: activeWorkspaceKeyRef.current,
          ownerTaskId: sidePaneOwnerIdRef.current,
        },
      );
      if (!keepingEmptySplit && !hasVisibleSidePaneTabs(next)) {
        // The life cycle is not visible because there are other sights tab Open the panel, otherwise it will cover the user on the current
        // owner The initiative takes up preferences; it is only compulsory to take up the empty panel when there is no visible content.
        setIsSidePaneCollapsed(true);
      }
    },
    [hasVisibleSidePaneTabs],
  );

  // The first foreground message turned the draft into a task: its tabs (an open Browser tab) move
  // to that task before the scope below switches owner (specs/browser-use.md).
  useEffect(
    () =>
      addDraftSessionPromotedListener((promotion) => {
        if (promotion.workspaceKey !== activeWorkspaceKeyRef.current) return;
        commitSidePaneState((current) => adoptDraftSidePaneTabs(current, promotion));
      }),
    [commitSidePaneState],
  );

  useEffect(() => {
    commitSidePaneState((current) => {
      const scopeKey = `${activeWorkspaceKey}::${sidePaneOwnerId ?? "__draft__"}`;
      const preferredTabId =
        activeTabByOwnerRef.current.get(scopeKey) ??
        (activeTaskId ? lastActiveSubagentTabByRootRef.current.get(activeTaskId) : undefined);
      const collapsedPreference = getSidePaneCollapsedPreference(
        readTaskSidePaneMemoryState(activeSidePaneMemoryKeyRef.current),
        sidePaneOwnerId,
      );
      const scope = { workspaceKey: activeWorkspaceKey, ownerTaskId: sidePaneOwnerId };
      // Cold restore (specs/side-pane-layout.md): a scope without a live explicit tree takes this
      // window's stored tree for the same workspace and owner. Tabs are not restored here; groups
      // whose tabs are gone come back empty. Another owner's tree is never adopted.
      const stored = hasExplicitSidePaneSplit(current, scope)
        ? null
        : readStoredSidePaneGroupTree(currentSidePaneLayoutWindowKey(), scope);
      const withTree = stored
        ? { ...(current ?? { tabs: [], activeTabId: "" }), regionSplit: { ...scope, ...stored } }
        : current;
      // Row 1621: a local scope without open MCP App panels gets this window's stored panels of
      // exactly that workspace and task back, closed until the user reopens them.
      const withPanels =
        workspaceRemoteSessionIdRef.current || mcpAppPanelsOfScope(withTree, scope).length > 0
          ? withTree
          : restoreStoredMcpAppPanels(
              withTree,
              readStoredMcpAppPanels(currentSidePaneLayoutWindowKey(), scope),
            );
      const resolved = resolveSidePaneScopeState(
        withPanels,
        scope,
        preferredTabId,
        collapsedPreference,
      );
      setIsSidePaneCollapsed(resolved.isSidePaneCollapsed);
      logger.debug("[App] Sync dialogue on the right side of the panel scope", {
        activeTabId: resolved.sidePaneState?.activeTabId ?? null,
        activeTaskId,
        isSidePaneCollapsed: resolved.isSidePaneCollapsed,
        ownerTaskId: sidePaneOwnerId,
        preferredTabId: preferredTabId ?? null,
        workspaceKey: activeWorkspaceKey,
      });
      return resolved.sidePaneState;
    });
  }, [activeTaskId, activeWorkspaceKey, commitSidePaneState, sidePaneOwnerId]);

  const handleOpenCodeViewer = useCallback(
    (source: CodeViewerSource, options?: { preview?: boolean }) => {
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => {
        const next = (
          options?.preview ? openCodeViewerPreviewSidePane : openCodeViewerSidePane
        )(current, source, sidePaneOwnerIdRef.current);
        const activeTab = getActiveSidePaneTab(next);
        const activePath =
          activeTab?.type === "code-viewer" ? (activeTab.source.path ?? "none") : "none";
        logger.info(
          `[App] Change the right side panel mode=code-viewer workspace=${workspaceAbsPath} title=${source.title} path=${activePath} tabs=${next.tabs.length}`,
        );
        return next;
      });
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner, workspaceAbsPath],
  );

  const handleOpenCodeViewers = useCallback(
    (sources: readonly CodeViewerSource[]) => {
      if (sources.length === 0) return;
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => {
        const next = openCodeViewerSidePanes(current, sources, sidePaneOwnerIdRef.current, 0);
        logger.info(
          `[App] Open the right-side preview workspace=${workspaceAbsPath} sources=${sources.length} tabs=${next.tabs.length}`,
        );
        return next;
      });
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner, workspaceAbsPath],
  );

  const handleOpenBrowserUrl = useCallback(
    (request: string | EmbeddedBrowserOpenUrlRequest): string | null => {
      const payload: EmbeddedBrowserOpenUrlRequest =
        typeof request === "string" ? { url: request, disposition: "foreground-tab" } : request;
      const sourceWorkspaceKey = payload.workspaceKey ?? activeWorkspaceKeyRef.current;
      const sourceSessionId = payload.sessionId ?? sidePaneOwnerIdRef.current;
      const sourceRemoteSessionId =
        payload.remoteSessionId ?? workspaceRemoteSessionId ?? undefined;
      const isCurrentOwner =
        sourceWorkspaceKey === activeWorkspaceKeyRef.current &&
        (sourceRemoteSessionId ?? "") === (workspaceRemoteSessionId ?? "") &&
        sourceSessionId === sidePaneOwnerIdRef.current;
      if (!supportsEmbeddedBrowser) {
        // Web The end has no built-in browser panel, here returns the browser new tag, at least ensuring that the external chain is accessible.
        window.open(payload.url, "_blank", "noopener,noreferrer");
        return null;
      }

      // Interaction description: the news area is only responsible for throwing"Open this URL"The intention,
      // the real webview Navigation, address scan and panel disclosure are still unified receipt on the browser panel side processed.
      const { isShareUrl, targetTabId, agentOpened } = resolveBrowserOpenTarget(
        payload,
        createUuid,
      );
      // A popup of a temporary signed-out guest carries its session's nonpersistent partition
      // (specs/browser-use.md); it must never fall back to the shared profile.
      const inheritedTemporaryPartition = isTemporaryBrowserPartition(payload.partition)
        ? payload.partition
        : undefined;
      // webview popup The incident was only carried URL, Late conversation 1 The event will be discussed 2
      // of owner Reserve the source scope, Only the source remains owner Time to focus.
      if (!isShareUrl && isCurrentOwner) {
        setBrowserNavigationRequest({
          id: createUuid(),
          targetTabId,
          url: payload.url,
        });
      }
      if (isCurrentOwner) revealSidePaneForCurrentOwner();
      logger.info(
        `[App] ${isCurrentOwner ? "Change" : "The back is charged"}The right side panel mode=browser workspace=${sourceWorkspaceKey} sessionId=${sourceSessionId} url=${payload.url}`,
      );
      commitOpenedSidePaneState((current) =>
        isShareUrl
          ? openOrActivateBrowserSidePaneByUrl(current, {
              initialUrl: payload.url,
              ownerTaskId: sourceSessionId,
              workspaceKey: sourceWorkspaceKey,
              ...(sourceRemoteSessionId ? { remoteSessionId: sourceRemoteSessionId } : {}),
            })
          : openBrowserSidePane(current, {
              tabId: targetTabId,
              initialUrl: payload.url,
              ownerTaskId: sourceSessionId,
              workspaceKey: sourceWorkspaceKey,
              // Both routes take ownerTaskId, stampSidePaneTabsOwnership No more supplement scope,
              // remoteSessionId It must be frozen at the time of creation, otherwise in the distance tab cannot be closed.
              ...(sourceRemoteSessionId ? { remoteSessionId: sourceRemoteSessionId } : {}),
              ...(inheritedTemporaryPartition ? { partition: inheritedTemporaryPartition } : {}),
              activate: isCurrentOwner,
              agentOpened,
            }),
      );
      // The opener may address the new tab later (preview color scheme,
      // specs/project-environments.md "Preview"); a share URL reuses a tab and reports none.
      return isShareUrl ? null : targetTabId;
    },
    [
      commitOpenedSidePaneState,
      revealSidePaneForCurrentOwner,
      supportsEmbeddedBrowser,
      workspaceAbsPath,
      workspaceRemoteSessionId,
    ],
  );

  const handleToggleBrowser = useCallback(() => {
    if (!supportsEmbeddedBrowser) {
      // The limit of capacity: Web/mobile Not supported at the moment Electron webview, not created Browser side pane.
      logger.info(
        `[App] Current shell layer does not support the embedded browser, ignoring the switch request workspace=${workspaceAbsPath}`,
      );
      return;
    }

    commitOpenedSidePaneState((current) => {
      const activeTab = getActiveSidePaneTab(current);
      const closingActiveBrowser =
        activeTab?.type === "browser" &&
        sidePaneOwnerKey(activeTab.ownerTaskId) === sidePaneOwnerKey(sidePaneOwnerIdRef.current);
      const next = toggleBrowserSidePane(
        current,
        sidePaneOwnerIdRef.current,
        workspaceRemoteSessionId,
      );
      if (closingActiveBrowser) {
        syncSidePaneCollapsedWithTabs(next);
      } else {
        revealSidePaneForCurrentOwner();
      }
      const nextActiveTab = getActiveSidePaneTab(next);
      logger.info(
        `[App] Change the right side panel mode=${nextActiveTab?.type ?? "none"} workspace=${workspaceAbsPath} tabs=${next?.tabs.length ?? 0}`,
      );
      return next;
    });
  }, [
    commitOpenedSidePaneState,
    revealSidePaneForCurrentOwner,
    supportsEmbeddedBrowser,
    syncSidePaneCollapsedWithTabs,
    workspaceAbsPath,
    workspaceRemoteSessionId,
  ]);

  const handleOpenBrowserTab = useCallback(() => {
    if (!supportsEmbeddedBrowser) {
      // The limit of capacity: Web/mobile Not supported at the moment Electron webview, not created Browser side pane.
      logger.info(
        `[App] Current shell layer does not support the embedded browser, ignoring new building requests workspace=${workspaceAbsPath}`,
      );
      return;
    }

    revealSidePaneForCurrentOwner();
    commitOpenedSidePaneState((current) => {
      const next = openBrowserSidePane(current);
      const activeTab = getActiveSidePaneTab(next);
      logger.info(
        `[App] New browser on the right side tab=${activeTab?.id ?? "none"} workspace=${workspaceAbsPath} tabs=${next.tabs.length}`,
      );
      return next;
    });
  }, [
    commitOpenedSidePaneState,
    revealSidePaneForCurrentOwner,
    supportsEmbeddedBrowser,
    workspaceAbsPath,
  ]);

  /**
   * Opens an explicitly temporary signed-out browser session (specs/browser-use.md, "Temporary
   * signed-out sessions"). Main allocates a nonpersistent partition that imports nothing and the
   * new tab uses exactly that partition. Opened in a task's side pane the session is shared with
   * that task's agent tabs; in a draft it belongs to this window.
   */
  const handleOpenTemporarySession = useCallback(async () => {
    if (!supportsEmbeddedBrowser || !platform?.browserViewOpenTemporarySession) {
      logger.info("[App] temporary browser sessions are unavailable in this shell");
      return;
    }
    const workspaceKey = workspaceIdentity?.trim() || workspaceAbsPath;
    const sessionId = sidePaneOwnerIdRef.current;
    try {
      const opened = await platform.browserViewOpenTemporarySession({
        workspaceKey,
        ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => {
        const next = openBrowserSidePane(current, {
          partition: opened.partition,
          ownerTaskId: sessionId,
          workspaceKey,
          ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
        });
        const activeTab = getActiveSidePaneTab(next);
        logger.info(
          `[App] Temporary signed-out session opened tab=${activeTab?.id ?? "none"} kind=${opened.kind} workspace=${workspaceAbsPath}`,
        );
        return next;
      });
    } catch (error) {
      logger.warn("[App] Opening a temporary signed-out session failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, [
    commitOpenedSidePaneState,
    platform,
    revealSidePaneForCurrentOwner,
    supportsEmbeddedBrowser,
    workspaceAbsPath,
    workspaceIdentity,
    workspaceRemoteSessionId,
  ]);

  /** Ends a temporary session this window opened; Main discards its storage now. */
  const closeAdmittedSidePaneTabsRef = useRef<
    ((tabs: readonly WorkspaceSidePaneTab[]) => void) | null
  >(null);
  const handleEndTemporarySession = useCallback(
    async (partition: string): Promise<void> => {
      // Close this window's tabs of the session first through the authority path: the in-memory
      // Electron session outlives a bare discard, so open tabs could otherwise repopulate it
      // (specs/browser-use.md, "Temporary signed-out sessions").
      const tabs = (latestSidePaneMemoryRef.current.sidePaneState?.tabs ?? []).filter(
        (tab) =>
          (tab.type === "browser" || tab.type === "browser-use") && tab.partition === partition,
      );
      if (tabs.length > 0) closeAdmittedSidePaneTabsRef.current?.(tabs);
      if (!platform?.browserViewEndTemporarySession) return;
      try {
        const result = await platform.browserViewEndTemporarySession({ partition });
        logger.info("[App] Temporary signed-out session end requested", {
          ended: result.ended,
          reason: result.reason ?? null,
        });
      } catch (error) {
        logger.warn("[App] Ending a temporary signed-out session failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [platform],
  );

  // The group below Browser View The incident is main the authority of the side,
  // cannot be used isWorkspaceVisible (= !isSettingsTabActive)When subscribing the boundary. set page is covered layer, App No
  // Lifecycle events must continue to be handled even when the workspace is not currently visible.
  useEffect(() => {
    if (!supportsEmbeddedBrowser || !isDesktop || !platform?.onOpenBrowserUrl) {
      return;
    }

    return platform.onOpenBrowserUrl((request) => {
      // webview within target=_blank/window.open Or was either popup Strategy to go away,
      // Or delivered Electron Created by default BrowserWindow. main The process has been stopped and tested URL,
      // renderer Here only the controled request is placed to the present workspace The right side Browser tab.
      logger.info(
        `[App] webview Open the browser on the right side tab workspace=${workspaceAbsPath} url=${request.url} disposition=${request.disposition}`,
      );
      handleOpenBrowserUrl(request);
    });
  }, [handleOpenBrowserUrl, isDesktop, platform, supportsEmbeddedBrowser, workspaceAbsPath]);

  // Browser Use The event was frozen when it was created workspace/session, Late to the event only the back of the plot, cannot take the current dialogue focus.
  const handleBrowserViewReady = useCallback(
    (
      payload: Parameters<NonNullable<IPlatformService["onBrowserViewReady"]>>[0] extends (
        value: infer Payload,
      ) => void
        ? Payload
        : never,
    ) => {
      if (!isDesktop) return;
      const activeScope = {
        workspaceKey: activeWorkspaceKeyRef.current,
        remoteSessionId: workspaceRemoteSessionId ?? undefined,
        ownerTaskId: sidePaneOwnerIdRef.current,
      };
      const result = applyBrowserUseSidePaneEvent(
        latestSidePaneMemoryRef.current.sidePaneState,
        payload,
        activeScope,
        { reveal: false },
      );
      commitSidePaneState(() => result.state);
      if (result.shouldReveal) revealSidePaneForCurrentOwner();
      logger.info(
        `[App] Browser acquisition preserves pane selection workspace=${payload.workspaceKey} sessionId=${payload.sessionId} tabId=${payload.tabId}`,
      );
    },
    [commitSidePaneState, isDesktop, revealSidePaneForCurrentOwner, workspaceRemoteSessionId],
  );

  useEffect(() => {
    if (!isDesktop || !platform?.onBrowserViewReady) return;
    return platform.onBrowserViewReady(handleBrowserViewReady);
  }, [handleBrowserViewReady, isDesktop, platform]);

  // After a restart Main may hold recovered agent tabs of a supervised task (specs/browser-use.md,
  // "Attention supervision (row 1531)"). The pane asks once per task in this window and lists
  // them as suspended shells; nothing is selected, revealed or loaded until the user picks one.
  const restoredBrowserTaskKeysRef = useRef(new Set<string>());
  useEffect(() => {
    if (!isDesktop || !supportsEmbeddedBrowser || !platform?.browserViewRestoreTabs) return;
    const sessionId = activeTaskId?.trim();
    const workspaceKey = activeWorkspaceKey.trim();
    if (!sessionId || !workspaceKey) return;
    const remoteSessionId = workspaceRemoteSessionId ?? undefined;
    const requestKey = JSON.stringify([workspaceKey, remoteSessionId ?? "", sessionId]);
    if (restoredBrowserTaskKeysRef.current.has(requestKey)) return;
    restoredBrowserTaskKeysRef.current.add(requestKey);
    void platform
      .browserViewRestoreTabs({
        workspaceKey,
        ...(remoteSessionId ? { remoteSessionId } : {}),
        sessionId,
      })
      .then((shells) => {
        const own = shells.filter(
          (shell) =>
            shell.workspaceKey === workspaceKey &&
            (shell.remoteSessionId ?? "") === (remoteSessionId ?? "") &&
            shell.sessionId === sessionId,
        );
        // Applied only to the workspace memory it was asked for.
        if (own.length === 0 || activeWorkspaceKeyRef.current !== workspaceKey) return;
        commitSidePaneState((current) => applyRestoredBrowserUseShells(current, own));
        logger.info("[App] Recovered browser tabs listed as suspended shells", {
          count: own.length,
          sessionId,
        });
      })
      .catch((error: unknown) => {
        restoredBrowserTaskKeysRef.current.delete(requestKey);
        logger.warn("[App] Browser tab recovery request failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }, [
    activeTaskId,
    activeWorkspaceKey,
    commitSidePaneState,
    isDesktop,
    platform,
    supportsEmbeddedBrowser,
    workspaceRemoteSessionId,
  ]);

  useEffect(() => {
    if (!isDesktop || !platform?.onBrowserViewOperation) return;
    return platform.onBrowserViewOperation((payload) => {
      const operationUntil = Date.now() + BROWSER_USE_OPERATION_INDICATOR_DURATION_MS;
      commitSidePaneState((current) =>
        markBrowserUseSidePaneTabOperation(current, {
          ...payload,
          operationUntil,
        }),
      );
      // browser command the same order of magnitude as the message stream; production must not write info The Diary.
      logger.debug("[App] browser-use operation", {
        operationUntil,
        sessionId: payload.sessionId,
        tabId: payload.tabId,
        workspaceKey: payload.workspaceKey,
      });
    });
  }, [commitSidePaneState, isDesktop, platform]);

  useEffect(() => {
    if (!isDesktop || !platform?.onBrowserViewVisibility) return;
    return platform.onBrowserViewVisibility((payload) => {
      // Browser acquisition/automation does not authorize changing the user's selected pane.
      // Only Main's validated human Reveal path emits this intent.
      if (payload.intent !== "human-reveal") return;
      if (payload.visible && payload.tabId) {
        const result = applyBrowserUseSidePaneVisibilityEvent(
          latestSidePaneMemoryRef.current.sidePaneState,
          { ...payload, tabId: payload.tabId },
          {
            workspaceKey: activeWorkspaceKeyRef.current,
            remoteSessionId: workspaceRemoteSessionId ?? undefined,
            ownerTaskId: sidePaneOwnerIdRef.current,
          },
        );
        if (result.didMatch && result.matchedTabId) {
          activeTabByOwnerRef.current.set(
            `${payload.workspaceKey}::${payload.sessionId}`,
            result.matchedTabId,
          );
        } else {
          // visibility and browser command With the number level, ignoring the late event only remember the development logs, avoiding the production of disks.
          logger.debug("[App] Ignoring the absence shell of browser-use visibility", {
            sessionId: payload.sessionId,
            tabId: payload.tabId,
            workspaceKey: payload.workspaceKey,
          });
        }
        commitSidePaneState(() => result.state);
        if (result.shouldReveal) revealSidePaneForCurrentOwner();
        return;
      }

      const active = getActiveSidePaneTab(latestSidePaneMemoryRef.current.sidePaneState);
      if (
        active?.type === "browser-use" &&
        active.workspaceKey === payload.workspaceKey &&
        (active.remoteSessionId ?? "") === (payload.remoteSessionId ?? "") &&
        active.sessionId === payload.sessionId &&
        active.browserId === payload.browserId &&
        active.browserGeneration === payload.browserGeneration &&
        (payload.tabId === undefined || active.tabId === payload.tabId)
      ) {
        setIsSidePaneCollapsed(true);
      }
    });
  }, [
    commitSidePaneState,
    isDesktop,
    platform,
    revealSidePaneForCurrentOwner,
    workspaceRemoteSessionId,
  ]);

  useEffect(() => {
    if (!isDesktop || !platform?.onBrowserViewCloseTab) return;
    return platform.onBrowserViewCloseTab((payload) => {
      const findTargetId = (state: WorkspaceSidePaneState | null) =>
        state?.tabs.find(
          (tab) =>
            (tab.type === "browser-use" && tab.tabId === payload.tabId) ||
            (tab.type === "browser" && tab.id === payload.tabId),
        )?.id ?? null;

      // Tab state updates must find target tabs across workspaces, not only in the currently active workspace.
      // Notification to be brought owner scope Then, here is the workspaceKey Routing to matching workspace of memory Directly removed.
      // Only use workspaceKey Go to the routing, no longer session Filter to: main It has been judged tab and closed, renderer The side shell
      // Whatever it belongs to task They should be shattered; tabId It is the only one in itself, there is no transition workspace The wrong removal.
      const targetWorkspaceKey = payload.workspaceKey;
      if (targetWorkspaceKey && targetWorkspaceKey !== activeSidePaneMemoryKeyRef.current) {
        const stored = readTaskSidePaneMemoryState(targetWorkspaceKey);
        const targetId = findTargetId(stored.sidePaneState);
        if (!targetId) return;
        const nextState = closeSidePaneTab(stored.sidePaneState, targetId);
        // The closed tab may have been a window temporary session's last: end the session.
        for (const partition of emptiedTemporaryWindowPartitions(stored.sidePaneState, new Set([targetId]))) {
          void handleEndTemporarySession(partition);
        }
        saveTaskSidePaneMemoryState(targetWorkspaceKey, {
          sidePaneState: nextState,
          isSidePaneCollapsed: nextState ? stored.isSidePaneCollapsed : true,
        });
        return;
      }

      let didClose = false;
      let emptiedTemporaryPartitions: string[] = [];
      const next = commitSidePaneState((current) => {
        const targetId = findTargetId(current);
        if (!targetId) return current;
        didClose = true;
        emptiedTemporaryPartitions = emptiedTemporaryWindowPartitions(current, new Set([targetId]));
        return closeSidePaneTabForParent(current, targetId, sidePaneOwnerIdRef.current);
      });
      for (const partition of emptiedTemporaryPartitions) void handleEndTemporarySession(partition);
      if (didClose) syncSidePaneCollapsedWithTabs(next);
    });
  }, [
    commitSidePaneState,
    handleEndTemporarySession,
    isDesktop,
    platform,
    syncSidePaneCollapsedWithTabs,
  ]);

  useEffect(() => {
    if (!isDesktop || !platform?.onBrowserViewSuspend) return;
    return platform.onBrowserViewSuspend((payload) => {
      commitSidePaneState((current) => {
        const target = current?.tabs.find(
          (tab) =>
            ((tab.type === "browser-use" && tab.tabId === payload.tabId) ||
              (tab.type === "browser" && tab.id === payload.tabId)) &&
            tab.workspaceKey === payload.workspaceKey &&
            (tab.remoteSessionId ?? "") === (payload.remoteSessionId ?? "") &&
            (tab.type === "browser-use"
              ? tab.sessionId === payload.sessionId
              : (tab.ownerTaskId ?? "unscoped") === payload.sessionId),
        );
        if (!target) return current;
        return applyBrowserTabResidencyEvent(current, payload);
      });
    });
  }, [commitSidePaneState, isDesktop, platform]);

  useEffect(() => {
    if (!isDesktop || !platform?.onBrowserViewRestore) return;
    return platform.onBrowserViewRestore((payload) => {
      commitSidePaneState((current) => applyBrowserTabResidencyEvent(current, payload));
    });
  }, [commitSidePaneState, isDesktop, platform]);

  const handleToggleGit = useCallback(() => {
    commitOpenedSidePaneState((current) => {
      if (isOfficeMode && !current?.tabs.some((tab) => tab.type === "git")) return current;
      const closingActiveGit = getActiveSidePaneTab(current)?.type === "git";
      const next = toggleGitSidePane(current);
      if (closingActiveGit) {
        syncSidePaneCollapsedWithTabs(next);
      } else {
        revealSidePaneForCurrentOwner();
      }
      const activeTab = getActiveSidePaneTab(next);
      logger.info(
        `[App] Change the right side panel mode=${activeTab?.type ?? "none"} workspace=${workspaceAbsPath} tabs=${next?.tabs.length ?? 0}`,
      );
      return next;
    });
  }, [
    isOfficeMode,
    commitOpenedSidePaneState,
    revealSidePaneForCurrentOwner,
    syncSidePaneCollapsedWithTabs,
    workspaceAbsPath,
  ]);

  // Work chat side pane (specs/bot-rooms.md, slice 1g): same toggle contract as Git.
  const handleToggleWorkChat = useCallback(() => {
    commitOpenedSidePaneState((current) => {
      const closingActive = getActiveSidePaneTab(current)?.type === "work-chat";
      const next = toggleWorkChatSidePane(current);
      if (closingActive) {
        syncSidePaneCollapsedWithTabs(next);
      } else {
        revealSidePaneForCurrentOwner();
      }
      return next;
    });
  }, [commitOpenedSidePaneState, revealSidePaneForCurrentOwner, syncSidePaneCollapsedWithTabs]);

  const handleOpenWorkChatPane = useCallback(() => {
    commitOpenedSidePaneState((current) => {
      const next = activateWorkChatSidePane(current);
      revealSidePaneForCurrentOwner();
      return next;
    });
  }, [commitOpenedSidePaneState, revealSidePaneForCurrentOwner]);

  const handleOpenGit = useCallback(() => {
    commitOpenedSidePaneState((current) => {
      if (isOfficeMode && !current?.tabs.some((tab) => tab.type === "git")) return current;
      const next = activateGitSidePane(current);
      // File change search only needs to be “confirmed” Git Open the panel, cannot be reused toggle.
      // If the present is already Git tab to the up, toggle It will turn it off, resulting in cutting to the file change range instead of not seeing the content.
      revealSidePaneForCurrentOwner();
      logger.info(
        `[App] Open the right side panel mode=git workspace=${workspaceAbsPath} tabs=${next.tabs.length}`,
      );
      return next;
    });
  }, [isOfficeMode, commitOpenedSidePaneState, revealSidePaneForCurrentOwner, workspaceAbsPath]);

  const handleOpenTreemapping = useCallback(
    (source?: TreemappingSidePaneTab["source"]) => {
      // Treemapping The function is currently required to be hidden from the side bar. retain the re-form to the message link compatible,
      // No longer created side pane tab, avoid header Or the old entrance is hidden around the menu.
      logger.debug(
        `[App] is hidden treemapping Side bar entrance workspace=${workspaceAbsPath} source=${source?.kind ?? "current"}`,
      );
    },
    [workspaceAbsPath],
  );

  const handleOpenWhiteboard = useCallback(() => {
    const board = useWhiteboardStore.getState().createBoard({
      defaultNamePrefix: defaultWhiteboardNamePrefix,
      workspaceIdentity,
      workspacePath: workspaceAbsPath,
    });
    revealSidePaneForCurrentOwner();
    commitOpenedSidePaneState((current) => {
      const next = openWhiteboardSidePane(current, {
        boardId: board.id,
        title: board.name,
      });
      logger.info(
        `[App] Open the right side panel mode=whiteboard workspace=${workspaceAbsPath} board=${board.id} tabs=${next.tabs.length}`,
      );
      return next;
    });
  }, [
    commitOpenedSidePaneState,
    defaultWhiteboardNamePrefix,
    revealSidePaneForCurrentOwner,
    workspaceAbsPath,
    workspaceIdentity,
  ]);

  const handleOpenDeveloperTools = useCallback(() => {
    revealSidePaneForCurrentOwner();
    commitOpenedSidePaneState((current) => {
      const next = activateDeveloperToolsSidePane(current);
      logger.info(
        `[App] Open the right side panel mode=developer-tools workspace=${workspaceAbsPath} tabs=${next.tabs.length}`,
      );
      return next;
    });
  }, [commitOpenedSidePaneState, revealSidePaneForCurrentOwner, workspaceAbsPath]);

  const handleOpenRunDebug = useCallback(() => {
    revealSidePaneForCurrentOwner();
    commitOpenedSidePaneState((current) => {
      const next = activateRunDebugSidePane(current);
      logger.info(
        `[App] Open the right side panel mode=run-debug workspace=${workspaceAbsPath} tabs=${next.tabs.length}`,
      );
      return next;
    });
  }, [commitOpenedSidePaneState, revealSidePaneForCurrentOwner, workspaceAbsPath]);

  const handleOpenFindInFiles = useCallback(() => {
    revealSidePaneForCurrentOwner();
    commitOpenedSidePaneState((current) => {
      const next = activateFindInFilesSidePane(current);
      logger.info(
        `[App] Open the right side panel mode=find-in-files workspace=${workspaceAbsPath} tabs=${next.tabs.length}`,
      );
      return next;
    });
  }, [commitOpenedSidePaneState, revealSidePaneForCurrentOwner, workspaceAbsPath]);

  const handleOpenNotes = useCallback(() => {
    revealSidePaneForCurrentOwner();
    commitOpenedSidePaneState((current) => {
      const next = activateNotesSidePane(current);
      logger.info(
        `[App] Open the right side panel mode=notes workspace=${workspaceAbsPath} tabs=${next.tabs.length}`,
      );
      return next;
    });
  }, [commitOpenedSidePaneState, revealSidePaneForCurrentOwner, workspaceAbsPath]);

  const handleOpenSpecs = useCallback(() => {
    revealSidePaneForCurrentOwner();
    commitOpenedSidePaneState((current) => {
      const next = activateSpecsSidePane(current);
      logger.info(
        `[App] Open the right side panel mode=specs workspace=${workspaceAbsPath} tabs=${next.tabs.length}`,
      );
      return next;
    });
  }, [commitOpenedSidePaneState, revealSidePaneForCurrentOwner, workspaceAbsPath]);

  const handleOpenTerminalTab = useCallback(() => {
    if (isOfficeMode) return;
    revealSidePaneForCurrentOwner();
    commitOpenedSidePaneState((current) => {
      const title = createTerminalSidePaneTitle(current, workspaceAbsPath);
      const next = openTerminalSidePane(current, {
        title,
        cwd: workspaceAbsPath,
        remoteSessionId: workspaceRemoteSessionId,
      });
      logger.info(
        `[App] The new right-side terminal tab=${title} workspace=${workspaceAbsPath} tabs=${next.tabs.length}`,
      );
      return next;
    });
  }, [
    isOfficeMode,
    commitOpenedSidePaneState,
    revealSidePaneForCurrentOwner,
    workspaceAbsPath,
    workspaceRemoteSessionId,
  ]);

  /**
   * A side-pane terminal in a given directory (Background tasks "Open in terminal"), or the Orvlet
   * TUI of a terminal handoff (specs/terminal-handoff.md) when `handoffId` is given.
   */
  const handleOpenTerminalAt = useCallback(
    (
      cwd: string,
      options?: {
        handoffId?: string;
        title?: string;
        region?: SidePaneRegion;
        /** A command line typed at the new shell's prompt, never executed (row 3197). */
        initialInput?: string;
      },
    ) => {
      if (isOfficeMode) return;
      // A request the bottom panel can serve (the workspace root, no handoff) honors the default
      // location. A prefilled command needs the side pane's initial-input path.
      if (
        !options?.initialInput &&
        resolveTerminalOpenTarget(defaultTerminalLocation, {
          cwd,
          workspacePath: workspaceAbsPath,
          handoffId: options?.handoffId,
          region: options?.region,
        }) === "bottom-panel"
      ) {
        setIsTerminalOpen(true);
        return;
      }
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => {
        const next = openTerminalSidePane(current, {
          title: options?.title ?? createTerminalSidePaneTitle(current, cwd),
          cwd,
          remoteSessionId: workspaceRemoteSessionId,
          ...(options?.handoffId ? { handoffId: options.handoffId } : {}),
          ...(options?.initialInput ? { initialInput: options.initialInput } : {}),
        });
        if (options?.region !== "lower") return next;
        // Workspace tasks open below the pane that started them (specs/workspace-tasks.md); the
        // stored layout preference for terminals is left alone.
        const known = new Set(current?.tabs.map((tab) => tab.id) ?? []);
        const opened = next.tabs.find((tab) => !known.has(tab.id));
        if (!opened) return next;
        const visibleTabIds = new Set(
          getVisibleSidePaneTabs(next.tabs, {
            workspaceKey: activeWorkspaceKeyRef.current,
            ownerTaskId: sidePaneOwnerIdRef.current,
          }).map((tab) => tab.id),
        );
        const moved = moveSidePaneTabToRegion(next, opened.id, "lower", { visibleTabIds });
        return moved.moved && moved.state ? moved.state : next;
      });
    },
    [
      isOfficeMode,
      commitOpenedSidePaneState,
      defaultTerminalLocation,
      revealSidePaneForCurrentOwner,
      workspaceAbsPath,
      workspaceRemoteSessionId,
    ],
  );

  // Row 3197: after a terminal's PTY accepted the welcome wizard's prefilled command, forget it
  // so a recreated shell cannot type it a second time.
  const handleTerminalInitialInputConsumed = useCallback(
    (tabId: string) => {
      commitOpenedSidePaneState((current) => clearTerminalInitialInput(current, tabId));
    },
    [commitOpenedSidePaneState],
  );

  const handleOpenModelTrajectory = useCallback(
    (params: { taskId: string; title?: string | null }) => {
      if (!params.taskId) {
        return;
      }
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => {
        const next = openModelTrajectorySidePane(current, params);
        logger.info(
          `[App] Open the right side panel mode=model-trajectory workspace=${workspaceAbsPath} taskId=${params.taskId} tabs=${next.tabs.length}`,
        );
        return next;
      });
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner, workspaceAbsPath],
  );

  const handleOpenBackgroundBash = useCallback(
    (request: OpenBackgroundBashSideTabRequest) => {
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => openBackgroundBashSidePane(current, request));
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );

  const handleOpenBackgroundTasks = useCallback(
    (request: OpenBackgroundTasksSideTabRequest & { region?: "lower" }) => {
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => {
        const next = openBackgroundTasksSidePane(current, request);
        if (request.region !== "lower") return next;
        const moved = moveSidePaneTabToRegion(next, next.activeTabId, "lower");
        return moved.moved ? moved.state : next;
      });
      if (request.region === "lower") {
        useSidePaneRegionLayoutStore.getState().setKindRegion("background-tasks", "lower");
      }
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );

  const handleOpenAgentOffice = useCallback(
    (request: OpenAgentOfficeSideTabRequest) => {
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => openAgentOfficeSidePane(current, request));
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );

  const handleBackgroundTasksBridgeRequest = useCallback(
    (request: BackgroundTasksOpenRequest) => {
      handleOpenBackgroundTasks({
        workspacePath: request.workspacePath,
        ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
        ...(request.remoteSessionId ? { remoteSessionId: request.remoteSessionId } : {}),
        rootSessionId: request.rootSessionId,
        ...(request.focusWorkId ? { focusWorkId: request.focusWorkId } : {}),
        ...(request.region ? { region: request.region } : {}),
      });
    },
    [handleOpenBackgroundTasks],
  );
  useBackgroundTasksOpenBridge(activeWorkspaceKey, handleBackgroundTasksBridgeRequest);

  // Layout suggestion (specs/background-tasks.md): background work started while the Browser is
  // shown and there is no lower region. Offered once, never applied without the click.
  useEffect(
    () =>
      useBackgroundWorkStartedStore.subscribe((state, previous) => {
        const signal = state.last;
        if (!signal || signal === previous.last) return;
        if (backgroundTasksRequestWorkspaceKey(signal) !== activeWorkspaceKeyRef.current) return;
        if (signal.rootSessionId !== sidePaneOwnerIdRef.current) return;
        const layout = useSidePaneRegionLayoutStore.getState();
        const memory = latestSidePaneMemoryRef.current;
        if (layout.suggestionOffered || memory.isSidePaneCollapsed || !memory.sidePaneState) return;
        const visible = getVisibleSidePaneTabs(memory.sidePaneState.tabs, {
          workspaceKey: activeWorkspaceKeyRef.current,
          ownerTaskId: sidePaneOwnerIdRef.current,
        });
        const view = resolveSidePaneRegionView(memory.sidePaneState, visible, {
          workspaceKey: activeWorkspaceKeyRef.current,
          ownerTaskId: sidePaneOwnerIdRef.current,
        });
        const shown = visible.find((tab) => tab.id === view.upperActiveTabId);
        const browserShown = shown?.type === "browser" || shown?.type === "browser-use";
        if (
          !browserShown ||
          view.isSplit ||
          visible.some((tab) => tab.type === "background-tasks")
        ) {
          return;
        }
        layout.markSuggestionOffered();
        toast(intl.formatMessage({ id: "backgroundTasks.suggestion.body" }), {
          durationMs: 10_000,
          actionLabel: intl.formatMessage({ id: "backgroundTasks.suggestion.action" }),
          onAction: () =>
            handleOpenBackgroundTasks({
              workspacePath: signal.workspacePath,
              ...(signal.workspaceIdentity ? { workspaceIdentity: signal.workspaceIdentity } : {}),
              ...(signal.remoteSessionId ? { remoteSessionId: signal.remoteSessionId } : {}),
              rootSessionId: signal.rootSessionId,
              region: "lower",
            }),
          dismissible: true,
          dismissLabel: intl.formatMessage({ id: "backgroundTasks.suggestion.dismiss" }),
          dedupeKey: "background-tasks-layout-suggestion",
        });
      }),
    [handleOpenBackgroundTasks, intl],
  );

  // Device screen pane (specs/device-tools.md): opened from the add menu, the device list and the
  // offer; the offer is shown once per device and task while the window is open.
  const offeredDeviceScreensRef = useRef(new Set<string>());
  const handleOpenDeviceScreen = useCallback(
    (request: DeviceScreenOpenRequest) => {
      revealSidePaneForCurrentOwner();
      const current = latestSidePaneMemoryRef.current.sidePaneState;
      const regionOverrides = deviceScreenReplacementRegionOverride(current, request);
      commitOpenedSidePaneState(
        (state) => openDeviceScreenSidePane(state, request),
        regionOverrides ? { regionOverrides } : undefined,
      );
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );
  useDeviceScreenOpenBridge(activeWorkspaceKey, handleOpenDeviceScreen);
  const handleCloseDeviceScreen = useCallback(
    (request: DeviceScreenCloseRequest) => {
      const normalizedId = request.platform === "ios" ? request.deviceId.toUpperCase() : request.deviceId;
      let closedAny = false;
      const next = commitSidePaneState((current) => {
        if (!current) return current;
        let updated = current;
        for (const tab of current.tabs) {
          if (tab.type !== "device-screen" || tab.platform !== request.platform || !tab.deviceId) continue;
          const tabIdNormalized = tab.platform === "ios" ? tab.deviceId.toUpperCase() : tab.deviceId;
          if (tabIdNormalized !== normalizedId) continue;
          if (request.rootSessionId && tab.ownerTaskId !== request.rootSessionId) continue;
          reportDeviceScreenTabClosed(platform, tab);
          updated = closeSidePaneTab(updated, tab.id) ?? updated;
          closedAny = true;
        }
        return updated;
      });
      if (closedAny) syncSidePaneCollapsedWithTabs(next);
    },
    [commitSidePaneState, platform, syncSidePaneCollapsedWithTabs],
  );
  useDeviceScreenCloseBridge(activeWorkspaceKey, handleCloseDeviceScreen);
  useEffect(() => {
    const tabs = (sidePaneState?.tabs ?? [])
      .filter((tab): tab is Extract<WorkspaceSidePaneTab, { type: "device-screen" }> =>
        tab.type === "device-screen" && (tab.platform === "ios" || tab.platform === "android") && Boolean(tab.deviceId),
      )
      .map((tab) => ({
        workspaceKey: tab.workspaceKey || activeWorkspaceKey,
        taskId: tab.ownerTaskId,
        platform: tab.platform as "ios" | "android",
        deviceId: tab.deviceId!,
        ...(tab.deviceName ? { name: tab.deviceName } : {}),
      }));
    publishOpenDeviceScreenTabs(activeWorkspaceKey, tabs);
  }, [activeWorkspaceKey, sidePaneState]);

  // Session info pane (specs/session-info-panel.md): opened from the Tools landing and the add menu.
  const handleOpenSessionInfo = useCallback(
    (request: SessionInfoOpenRequest) => {
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((state) =>
        openSessionInfoSidePane(state, {
          workspacePath: request.workspacePath,
          ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
          ...(request.remoteSessionId ? { remoteSessionId: request.remoteSessionId } : {}),
          rootSessionId: request.rootSessionId,
        }),
      );
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );
  useSessionInfoOpenBridge(activeWorkspaceKey, handleOpenSessionInfo);
  useEffect(
    () =>
      useDeviceScreenOfferStore.subscribe((state, previous) => {
        const signal = state.last;
        if (!signal || signal === previous.last) return;
        if (deviceScreenRequestWorkspaceKey(signal) !== activeWorkspaceKeyRef.current) return;
        if (signal.rootSessionId !== sidePaneOwnerIdRef.current) return;
        const tabId = deviceScreenSidePaneTabId(signal);
        const offerKey = `${signal.rootSessionId}\u0000${tabId}`;
        if (offeredDeviceScreensRef.current.has(offerKey)) return;
        offeredDeviceScreensRef.current.add(offerKey);
        if (latestSidePaneMemoryRef.current.sidePaneState?.tabs.some((tab) => tab.id === tabId))
          return;
        toast(intl.formatMessage({ id: "deviceScreen.offer.body" }, { name: signal.device.name }), {
          durationMs: 15_000,
          actionLabel: intl.formatMessage({ id: "deviceScreen.offer.action" }),
          onAction: () =>
            handleOpenDeviceScreen({
              workspacePath: signal.workspacePath,
              ...(signal.workspaceIdentity ? { workspaceIdentity: signal.workspaceIdentity } : {}),
              rootSessionId: signal.rootSessionId,
              device: signal.device,
              requestId: crypto.randomUUID(),
              createdAt: Date.now(),
            }),
          dismissible: true,
          dismissLabel: intl.formatMessage({ id: "deviceScreen.offer.dismiss" }),
          dedupeKey: `device-screen-offer:${tabId}`,
        });
      }),
    [handleOpenDeviceScreen, intl],
  );

  /** Move to top / Move to bottom and drag between the strips (specs/side-pane-layout.md). */
  const handleMoveSidePaneTab = useCallback(
    (tabId: string, region: SidePaneRegion, beforeTabId?: string | null) => {
      commitSidePaneState((current) => {
        const visibleTabIds = new Set(
          current
            ? getVisibleSidePaneTabs(current.tabs, {
                workspaceKey: activeWorkspaceKeyRef.current,
                ownerTaskId: sidePaneOwnerIdRef.current,
              }).map((tab) => tab.id)
            : [],
        );
        const result = moveSidePaneTabToRegion(current, tabId, region, {
          beforeTabId: beforeTabId ?? null,
          visibleTabIds,
          allowEmptyUpper: hasExplicitSidePaneSplit(current, {
            workspaceKey: activeWorkspaceKeyRef.current,
            ownerTaskId: sidePaneOwnerIdRef.current,
          }),
        });
        if (!result.moved) {
          logger.debug("[App] Side pane tab move refused", { reason: result.reason, region });
          return current;
        }
        if (region === "upper" || region === "lower") {
          useSidePaneRegionLayoutStore.getState().setKindRegion(result.kind, region);
        }
        return result.state;
      });
    },
    [commitSidePaneState],
  );

  // Layout presets capture and re-apply the shape of the side pane's groups (specs/layout-presets.md).
  const groupGeometryRequest = useSidePaneGroupGeometryBridge((state) => state.pending);
  useEffect(() => {
    useSidePaneGroupGeometryBridge
      .getState()
      .publishLive(
        liveGroupGeometry(sidePaneState, {
          workspaceKey: activeWorkspaceKey,
          ownerTaskId: sidePaneOwnerId,
        }),
      );
  }, [activeWorkspaceKey, sidePaneOwnerId, sidePaneState]);
  useEffect(() => {
    if (!groupGeometryRequest) return;
    commitSidePaneState((current) =>
      applySidePaneGroupGeometry(
        current,
        { workspaceKey: activeWorkspaceKeyRef.current, ownerTaskId: sidePaneOwnerIdRef.current },
        groupGeometryRequest.root,
      ),
    );
    useSidePaneGroupGeometryBridge.getState().consume(groupGeometryRequest.nonce);
  }, [commitSidePaneState, groupGeometryRequest]);

  const handleSplitSidePane = useCallback(
    (direction: "horizontal" | "vertical", anchor?: SidePaneRegion) => {
      const layout = useSidePaneRegionLayoutStore.getState();
      revealSidePaneForCurrentOwner();
      commitSidePaneState((current) =>
        openSidePaneSplit(
          current,
          {
            workspaceKey: activeWorkspaceKeyRef.current,
            ownerTaskId: sidePaneOwnerIdRef.current,
          },
          direction,
          anchor,
          layout.lowerRatio,
          layout.direction,
        ),
      );
      layout.setDirection(direction);
    },
    [commitSidePaneState, revealSidePaneForCurrentOwner],
  );

  const handleResizeSidePaneSplit = useCallback(
    (splitId: string, ratio: number) => {
      commitSidePaneState((current) =>
        resizeSidePaneSplit(
          current,
          {
            workspaceKey: activeWorkspaceKeyRef.current,
            ownerTaskId: sidePaneOwnerIdRef.current,
          },
          splitId,
          ratio,
        ),
      );
    },
    [commitSidePaneState],
  );

  const handleFocusSidePaneRegion = useCallback(
    (region: SidePaneRegion) => {
      commitSidePaneState((current) =>
        focusSidePaneRegion(
          current,
          {
            workspaceKey: activeWorkspaceKeyRef.current,
            ownerTaskId: sidePaneOwnerIdRef.current,
          },
          region,
        ),
      );
    },
    [commitSidePaneState],
  );

  const handleOpenSubagentSession = useCallback(
    (request: OpenScopedSubagentSideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      const rootSessionId = request.rootSessionId ?? request.parentSessionId;
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => {
        const next = openSubagentSessionSidePane(current, {
          workspaceKey,
          workspacePath: request.workspacePath,
          ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
          ...(request.remoteSessionId ? { remoteSessionId: request.remoteSessionId } : {}),
          rootSessionId,
          parentSessionId: request.parentSessionId,
          childSessionId: request.childSessionId,
          subagentType: request.subagentType,
          title: request.title,
        });
        lastActiveSubagentTabByRootRef.current.set(rootSessionId, next.activeTabId);
        logger.debug(
          `[App] Open the right side of the sub-smart body tab parent=${request.parentSessionId} child=${request.childSessionId} workspace=${workspaceKey}`,
        );
        return next;
      });
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );

  const handleOpenSubagentDirectory = useCallback(
    (request: OpenScopedSubagentDirectorySideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      const rootSessionId = request.rootSessionId ?? request.parentSessionId;
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => {
        const next = openSubagentDirectorySidePane(current, {
          workspaceKey,
          workspacePath: request.workspacePath,
          ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
          ...(request.remoteSessionId ? { remoteSessionId: request.remoteSessionId } : {}),
          rootSessionId,
          parentSessionId: request.parentSessionId,
        });
        lastActiveSubagentTabByRootRef.current.set(rootSessionId, next.activeTabId);
        return next;
      });
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );

  const handleSyncSubagentSessionTabs = useCallback(
    (request: import("@/lib/workspaceSidePane.js").SyncSubagentSessionTabsRequest) => {
      // Clean up failed tabs during branch retry rather than preserving them as recently closed.
      commitSidePaneState((current) => syncSubagentSessionSidePaneTabs(current, request));
    },
    [commitSidePaneState],
  );

  const handleOpenSelectionSideChat = useCallback(
    (request: OpenSelectionSideChatRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => {
        const staleTab = request.replacesChildSessionId
          ? current?.tabs.find(
              (tab) =>
                tab.type === "selection-side-chat" &&
                tab.workspaceKey === workspaceKey &&
                tab.parentSessionId === request.parentSessionId &&
                tab.childSessionId === request.replacesChildSessionId,
            )
          : undefined;
        const withoutStale = staleTab ? closeSidePaneTab(current, staleTab.id) : current;
        return openSelectionSideChatPane(withoutStale, {
          ...request,
          workspaceKey,
        });
      });
      logger.debug("[App] Open box snippet session", {
        childSessionId: request.childSessionId,
        parentSessionId: request.parentSessionId,
        workspaceKey,
      });
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );

  const handleOpenPlanDetail = useCallback(
    (request: OpenScopedPlanDetailSideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) =>
        openPlanDetailSidePane(current, {
          ...request,
          workspaceKey,
        }),
      );
      logger.debug("[App] Open the plan details on the right side tab", {
        parentSessionId: request.parentSessionId,
        toolCallId: request.toolCallId,
        workspaceKey,
      });
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );

  const handleOpenWorkflowRun = useCallback(
    (request: OpenScopedWorkflowRunSideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      // "The location replacement after Configuration is not once opened: the side bar that is collected remains collected.
      const replaceRunId = request.replaceRunId;
      if (replaceRunId === undefined) setIsSidePaneCollapsed(false);
      commitOpenedSidePaneState((current) =>
        replaceRunId === undefined
          ? openWorkflowRunSidePane(current, { ...request, workspaceKey })
          : replaceWorkflowRunSidePane(current, { ...request, workspaceKey, replaceRunId }),
      );
      logger.debug("[App] Open the workflow and run the details on the right side tab", {
        parentSessionId: request.parentSessionId,
        runId: request.runId,
        toolCallId: request.toolCallId,
        workspaceKey,
      });
    },
    [commitOpenedSidePaneState],
  );

  const handleOpenWorkflowRunDirectory = useCallback(
    (request: OpenScopedWorkflowRunDirectorySideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      setIsSidePaneCollapsed(false);
      commitOpenedSidePaneState((current) =>
        openWorkflowRunDirectorySidePane(current, {
          ...request,
          workspaceKey,
        }),
      );
      logger.debug("[App] Open the workflow running directory on the right side tab", {
        parentSessionId: request.parentSessionId,
        workspaceKey,
      });
    },
    [commitOpenedSidePaneState],
  );

  const handleOpenWorkflowActorSession = useCallback(
    (request: OpenScopedWorkflowActorSessionSideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      setIsSidePaneCollapsed(false);
      commitOpenedSidePaneState((current) =>
        openWorkflowActorSessionSidePane(current, {
          ...request,
          workspaceKey,
        }),
      );
      logger.debug("[App] Open the workflow actor Session Right tab", {
        actorSessionId: request.actorSessionId,
        parentSessionId: request.parentSessionId,
        runId: request.runId,
        workspaceKey,
      });
    },
    [commitOpenedSidePaneState],
  );

  const handleOpenWorkflowWorkspace = useCallback(
    (request: OpenScopedWorkflowWorkspaceSideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      setIsSidePaneCollapsed(false);
      commitOpenedSidePaneState((current) =>
        openWorkflowWorkspaceSidePane(current, {
          ...request,
          workspaceKey,
        }),
      );
      logger.debug("[App] Open Workspace Right tab", {
        parentSessionId: request.parentSessionId,
        phaseId: request.phaseId,
        runId: request.runId,
        workspaceKey,
      });
    },
    [commitOpenedSidePaneState],
  );

  /**
   * by URL Recycled browser tab (html The product is open).
   *
   * and `handleOpenBrowserUrl` There are three differences:
   * ① Reuse by URL rather than opening a new tab every time; ② when the tab
   * already exists, **still** send a navigation request — the webview stays
   * on the old side and `initialUrl` does not change, so navigation would
   * never run (UnifiedBrowserView's `lastAppliedInitialUrlRef` is keyed by
   * URL, so v2 would never appear); ③ ownership is assigned by the caller
   * and **activated by** the caller — this path is only triggered by a user
   * click on the artifact, not by the background `isCurrentOwner` case (see
   * the ownerTaskId note below).
   */
  const openFileUrlInBrowserSidePane = useCallback(
    (params: { url: string; ownerTaskId: string; workspaceKey: string }) => {
      const state = latestSidePaneMemoryRef.current.sidePaneState;
      const existing = findBrowserSidePaneTabByUrl(state, {
        initialUrl: params.url,
        ownerTaskId: params.ownerTaskId,
        workspaceKey: params.workspaceKey,
      });
      const targetTabId = existing?.id ?? `browser:${createUuid()}`;
      setBrowserNavigationRequest({ id: createUuid(), targetTabId, url: params.url });
      // With the artifact tab, only put the current collapsed state, not
      // preferences: ownership is written as params.ownerTaskId, while
      // revealSidePaneForCurrentOwner records the **current** owner — the two
      // are not the same on this path.
      setIsSidePaneCollapsed(false);
      commitOpenedSidePaneState((current) =>
        openOrActivateBrowserSidePaneByUrl(current, {
          initialUrl: params.url,
          tabId: targetTabId,
          // It is clearly frozen, not reliable stampSidePaneTabsOwnership The current owner: Products of the center chip
          // first handleSelectTaskInChat again handleOpenWorkflowArtifact, in the same synchronic
          // sidePaneOwnerIdRef Also parked on the previous session. browser tab The visibility is ownerTaskId shortened
          // (getVisibleSidePaneTabsByScope The default branch), made this wrong tab We can’t see it again after the shift.
          // Products tab Don’t be afraid of this hand, because it is parentSessionId to shorten.
          ownerTaskId: params.ownerTaskId,
          workspaceKey: params.workspaceKey,
        }),
      );
      return targetTabId;
    },
    [commitOpenedSidePaneState],
  );

  /**
   * The product is clicked**The only**The sentence office: html And open the embedded browser directly open the page, the rest open the product tab.
   *
   * The part that is missing is `sourcePath`: run The side tape has got (it has been matched) journal), The pills are deliberately not included
   * (The size, see `workflowRunArtifactSummarySchema`). Repeated at the absence journal.
   * On failure, an old CLI without this query has no source at all, so
   * everything falls back to the artifact tab — the click is never empty.
   */
  const handleOpenWorkflowArtifact = useCallback(
    (request: OpenScopedWorkflowArtifactSideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      const openArtifactTab = () => {
        setIsSidePaneCollapsed(false);
        commitOpenedSidePaneState((current) =>
          openWorkflowArtifactSidePane(current, {
            ...request,
            workspaceKey,
          }),
        );
        logger.debug("[App] Open the job abortion right tab", {
          artifactId: request.artifactId,
          parentSessionId: request.parentSessionId,
          runId: request.runId,
          workspaceKey,
        });
      };

      if (
        !shouldOpenWorkflowArtifactInBrowser({
          contentType: request.contentType,
          supportsEmbeddedBrowser,
          workspaceIdentity: request.workspaceIdentity,
          remoteSessionId: request.remoteSessionId,
        })
      ) {
        openArtifactTab();
        return;
      }

      const openInBrowser = (sourcePath: string) => {
        // Workspace relative sourcePath to compare workspacePath It is the real location; with the product card
        // "Open the browser in the same path ( WorkflowArtifactSidePane of localSourcePath).
        const url = toFileUrl(joinFilePath(request.workspacePath, sourcePath));
        const tabId = openFileUrlInBrowserSidePane({
          url,
          ownerTaskId: request.parentSessionId,
          workspaceKey,
        });
        logger.debug("[App] html Product to open the browser tab", {
          artifactId: request.artifactId,
          parentSessionId: request.parentSessionId,
          runId: request.runId,
          tabId,
          workspaceKey,
        });
      };

      const knownSourcePath = request.sourcePath?.trim();
      if (knownSourcePath) {
        openInBrowser(knownSourcePath);
        return;
      }

      void (async () => {
        try {
          // The judgment is local workspace (none workspaceIdentity / remoteSessionId),
          // Only bring here workspacePath.
          const result = await orvletAgentService.conversationWorkflowRunArtifactsV4({
            workspacePath: request.workspacePath,
            sessionId: request.parentSessionId,
            runId: request.runId,
          });
          const sourcePath = result.artifacts
            .find((artifact) => artifact.id === request.artifactId)
            ?.sourcePath?.trim();
          if (!sourcePath) {
            logger.debug("[App] html No workspace. Return the product tab", {
              artifactId: request.artifactId,
              runId: request.runId,
            });
            openArtifactTab();
            return;
          }
          openInBrowser(sourcePath);
        } catch (error) {
          logger.warn("[App] The product fails and returns the product tab", {
            artifactId: request.artifactId,
            error: error instanceof Error ? error.message : String(error),
            runId: request.runId,
          });
          openArtifactTab();
        }
      })();
    },
    [
      commitOpenedSidePaneState,
      openFileUrlInBrowserSidePane,
      supportsEmbeddedBrowser,
      orvletAgentService,
    ],
  );

  // Artifacts and MCP Apps open only on an explicit user action (specs/artifacts.md).
  const handleOpenArtifact = useCallback(
    (request: OpenArtifactRequest) => {
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => openArtifactSidePane(current, request));
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );

  const closeSelectionSideChatRuntime = useCallback(
    (tab: Extract<WorkspaceSidePaneTab, { type: "selection-side-chat" }>) => {
      clearSelectionSideChat(tab.childSessionId);
      clearConversationSelectionReferenceScope(tab.childSessionId, tab.workspaceKey);
      void orvletSessionService
        .closeSession({
          workspacePath: tab.workspacePath,
          ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
          sessionId: tab.childSessionId,
        })
        .catch((error) => {
          if (String(error).includes("sessionNotFound")) return;
          logger.warn("[App] Closing the box Select the side screen runtime failed", {
            childSessionId: tab.childSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    },
    [orvletSessionService],
  );

  // An archived or deleted session no longer needs the simulators it booted (row 1808).
  useEffect(
    () => subscribeSimulatorArchiveReports(platform, workspaceIdentity?.trim() || workspaceAbsPath, subscribeTaskLifecycle),
    [platform, workspaceAbsPath, workspaceIdentity],
  );

  useEffect(() => {
    const workspaceKey = workspaceIdentity?.trim() || workspaceAbsPath;
    return subscribeTaskLifecycle((event) => {
      if (event.workspaceKey !== workspaceKey) return;
      clearConversationSelectionReferenceScope(event.taskId, event.workspaceKey);
      const closingTabs =
        latestSidePaneMemoryRef.current.sidePaneState?.tabs.filter(
          (tab): tab is Extract<WorkspaceSidePaneTab, { type: "selection-side-chat" }> =>
            tab.type === "selection-side-chat" && tab.parentSessionId === event.taskId,
        ) ?? [];
      if (closingTabs.length === 0) return;

      for (const tab of closingTabs) closeSelectionSideChatRuntime(tab);
      const closingIds = new Set(closingTabs.map((tab) => tab.id));
      commitSidePaneState((current) => {
        if (!current) return current;
        let next: WorkspaceSidePaneState | null = current;
        for (const tabId of closingIds) {
          next = closeSidePaneTabForParent(next, tabId, activeTaskId);
        }
        syncSidePaneCollapsedWithTabs(next);
        return next;
      });
      logger.info("[App] Father’s task ends, clean up the box select the side screen session", {
        event: event.type,
        parentSessionId: event.taskId,
        workspaceKey,
      });
    });
  }, [
    activeTaskId,
    closeSelectionSideChatRuntime,
    commitSidePaneState,
    syncSidePaneCollapsedWithTabs,
    workspaceAbsPath,
    workspaceIdentity,
  ]);

  // Subscribes to model trajectory inspection requests.
  useModelTrajectoryOpenBridge(
    workspaceIdentity?.trim() || workspaceAbsPath,
    handleOpenModelTrajectory,
  );

  // Opens dev-server previews requested by the environment panel (specs/project-environments.md).
  useEnvironmentBrowserOpenBridge(
    workspaceIdentity?.trim() || workspaceAbsPath,
    handleOpenBrowserUrl,
  );

  const handleToggleTerminal = useCallback(() => {
    if (resolveTerminalShortcutTarget(defaultTerminalLocation) === "right-panel") {
      handleOpenTerminalTab();
      return;
    }
    setIsTerminalOpen((open) => {
      if (isOfficeMode && !open) return open;
      const nextOpen = !open;
      logger.info("[App] Change the bottom terminal panel", {
        open: nextOpen,
        workspace: workspaceAbsPath,
      });
      return nextOpen;
    });
  }, [defaultTerminalLocation, handleOpenTerminalTab, isOfficeMode, workspaceAbsPath]);

  const handleToggleSidebar = useCallback(() => {
    setIsSidebarVisible((visible) => !visible);
  }, []);

  const handleToggleSidePaneCollapse = useCallback(() => {
    const nextCollapsed = !latestSidePaneMemoryRef.current.isSidePaneCollapsed;
    if (!nextCollapsed) {
      commitSidePaneState((current) => selectBrowserUseSidePaneOnOpen(current, {
        workspaceKey: activeWorkspaceKeyRef.current,
        remoteSessionId: workspaceRemoteSessionId ?? undefined,
        ownerTaskId: sidePaneOwnerIdRef.current,
      }));
    }
    saveTaskSidePaneCollapsedPreference(
      activeSidePaneMemoryKeyRef.current,
      sidePaneOwnerIdRef.current,
      nextCollapsed,
    );
    latestSidePaneMemoryRef.current = {
      ...latestSidePaneMemoryRef.current,
      isSidePaneCollapsed: nextCollapsed,
    };
    setIsSidePaneCollapsed(nextCollapsed);
    logger.info("[App] Side pane visibility changed", {
      collapsed: nextCollapsed,
      tabs: latestSidePaneMemoryRef.current.sidePaneState?.tabs.length ?? 0,
    });
  }, [commitSidePaneState, workspaceRemoteSessionId]);

  const handleCloseCodeViewer = useCallback(() => {
    logger.info(`[App] Close the right side panel mode=code-viewer workspace=${workspaceAbsPath}`);
    commitSidePaneState((current) => {
      const next = closeCodeViewerSidePane(current);
      syncSidePaneCollapsedWithTabs(next);
      return next;
    });
  }, [commitSidePaneState, syncSidePaneCollapsedWithTabs, workspaceAbsPath]);

  const handleCloseGit = useCallback(() => {
    logger.info(`[App] Close the right side panel mode=git workspace=${workspaceAbsPath}`);
    commitSidePaneState((current) => {
      const next = closeGitSidePane(current);
      syncSidePaneCollapsedWithTabs(next);
      return next;
    });
  }, [commitSidePaneState, syncSidePaneCollapsedWithTabs, workspaceAbsPath]);

  const handleActivateSidePaneTab = useCallback(
    (tabId: string) => {
      const tab = latestSidePaneMemoryRef.current.sidePaneState?.tabs.find(
        (candidate) => candidate.id === tabId,
      );
      if (
        (tab?.type === "browser" || tab?.type === "browser-use") &&
        tab.residency === "suspended"
      ) {
        const logicalTabId = tab.type === "browser-use" ? tab.tabId : tab.id;
        // human tab of attach side use `tab.remoteSessionId ?? workspaceRemoteSessionId` The bottom is frozen owner,
        // Here must be the same source, otherwise the stock of the field is not frozen when created tab will scope Unfairness and unfairness can never be restored.
        // browser-use of attach The side does not have this layer of the bottom, followed by the reversal will cause reverse failure, thus distinguishing according to the type.
        const scopedRemoteSessionId =
          tab.type === "browser-use"
            ? tab.remoteSessionId
            : (tab.remoteSessionId ?? workspaceRemoteSessionId);
        void platform
          ?.browserViewEnsureResident?.({
            tabId: logicalTabId,
            workspaceKey: tab.workspaceKey ?? activeWorkspaceKeyRef.current,
            ...(scopedRemoteSessionId ? { remoteSessionId: scopedRemoteSessionId } : {}),
            sessionId: tab.type === "browser-use" ? tab.sessionId : (tab.ownerTaskId ?? "unscoped"),
          })
          .catch((error) => {
            logger.warn("[App] Activated suspended Browser tab failed", {
              error: error instanceof Error ? error.message : String(error),
              tabId: logicalTabId,
            });
          });
      }
      commitSidePaneState((current) => {
        const target = current?.tabs.find((candidate) => candidate.id === tabId);
        if (target?.type === "subagent-session" || target?.type === "subagent-directory") {
          lastActiveSubagentTabByRootRef.current.set(target.rootSessionId, target.id);
        }
        return focusSidePaneRegion(
          setActiveSidePaneTab(current, tabId),
          {
            workspaceKey: activeWorkspaceKeyRef.current,
            ownerTaskId: sidePaneOwnerIdRef.current,
          },
          getSidePaneTabRegion(current, tabId),
        );
      });
    },
    [commitSidePaneState, platform, workspaceRemoteSessionId],
  );

  // Row 2839: a `terminal://<id>` link in the chat opens and focuses that terminal's tab in this window.
  useEffect(() => {
    const onOpenTerminalLink = (event: Event) => {
      const terminalId = (event as CustomEvent<OpenTerminalLinkDetail>).detail?.terminalId;
      const entry = terminalId ? terminalInstanceRegistry.list().find((candidate) => candidate.terminalId === terminalId) : undefined;
      if (!entry) return;
      if (entry.surface === "side-pane") {
        setIsSidePaneCollapsed(false);
        handleActivateSidePaneTab(entry.sessionId);
      }
      requestAnimationFrame(() => entry.focus());
    };
    window.addEventListener(OPEN_TERMINAL_LINK_EVENT, onOpenTerminalLink);
    return () => window.removeEventListener(OPEN_TERMINAL_LINK_EVENT, onOpenTerminalLink);
  }, [handleActivateSidePaneTab]);

  const handleReorderSidePaneTab = useCallback(
    (activeTabId: string, overTabId: string) => {
      commitSidePaneState((current) => reorderSidePaneTab(current, activeTabId, overTabId));
    },
    [commitSidePaneState],
  );

  const closeBrowserTabWithAuthority = useCallback(
    async (tab: WorkspaceSidePaneTab): Promise<boolean> => {
      if (tab.type !== "browser" && tab.type !== "browser-use") return true;
      if (!platform?.browserViewCloseTab) {
        if (isDesktop) {
          logger.warn("[App] Browser close requires Main authority");
          return false;
        }
        return true;
      }
      const scopedRemoteSessionId =
        tab.type === "browser-use"
          ? tab.remoteSessionId
          : (tab.remoteSessionId ?? workspaceRemoteSessionId);
      try {
        await platform.browserViewCloseTab({
          tabId: tab.type === "browser-use" ? tab.tabId : tab.id,
          workspaceKey: tab.workspaceKey ?? activeWorkspaceKeyRef.current,
          ...(scopedRemoteSessionId ? { remoteSessionId: scopedRemoteSessionId } : {}),
          sessionId: tab.type === "browser-use" ? tab.sessionId : (tab.ownerTaskId ?? "unscoped"),
        });
        return true;
      } catch (error) {
        logger.warn("[App] Main could not close the browser tab", {
          error: error instanceof Error ? error.message : String(error),
          tabId: tab.type === "browser-use" ? tab.tabId : tab.id,
        });
        return false;
      }
    },
    [isDesktop, platform, workspaceRemoteSessionId],
  );

  /** Closing a terminal whose shell has a foreground program asks first, naming it; an idle shell or opted-out setting closes at once. */
  const confirmCloseTerminalTab = useCallback(
    async (tabId: string): Promise<boolean> => {
      const entry = sidePaneTerminalSessionRegistry.get(tabId);
      return await confirmCloseRunningTerminal({
        confirmEnabled: panelSettings?.confirmCloseRunningTerminal,
        getForegroundProcess: entry?.foregroundProcess,
        requestConfirmation,
      });
    },
    [requestConfirmation, panelSettings?.confirmCloseRunningTerminal],
  );

  const closeAdmittedSidePaneTabs = useCallback(
    (tabs: readonly WorkspaceSidePaneTab[]) => {
      if (tabs.length === 0) return;
      const workspaceKey = activeWorkspaceKeyRef.current;
      const browserUrls = readTaskSidePaneMemoryState(workspaceKey).browserUrls;
      const batchIds = new Set(tabs.map((tab) => tab.id));
      for (const admitted of tabs) {
        const admission = { workspaceKey, tab: admitted, invalidated: false };
        pendingClosesRef.current.add(admission);
        void (admitted.type === "terminal" ? confirmCloseTerminalTab(admitted.id) : closeBrowserTabWithAuthority(admitted))
          .then((authorized) => {
            if (!authorized) return;
            const isCurrentWorkspace =
              mountedRef.current && workspaceKey === activeWorkspaceKeyRef.current;
            const source = isCurrentWorkspace
              ? latestSidePaneMemoryRef.current.sidePaneState
              : readTaskSidePaneMemoryState(workspaceKey).sidePaneState;
            const candidate = source?.tabs.find((tab) => tab.id === admitted.id);
            if (!isAdmittedSidePaneTabCurrent(admitted, candidate)) return;
            // Main may already have removed a browser shell through its close event. Other resources
            // are released only while the exact admitted descriptor still owns that ID.
            if (admitted.type === "selection-side-chat") closeSelectionSideChatRuntime(admitted);
            // Closing an iOS Simulator pane detaches it: Main shuts down a simulator the app booted
            // 10 minutes later unless it is attached again (row 1808).
            reportDeviceScreenTabClosed(platform, admitted);
            if (admitted.type === "terminal") sidePaneTerminalSessionRegistry.release(admitted.id);
            // Closing this batch may have closed a window temporary session's last tab: the
            // session ends and Main discards its storage (specs/browser-use.md).
            for (const partition of emptiedTemporaryWindowPartitions(source, batchIds)) {
              void handleEndTemporarySession(partition);
            }
            const accepted = [admitted];
            if (mountedRef.current && !admission.invalidated) {
              updateClosedTabs(
                rememberClosedSidePaneTabs(
                  recentClosedTabsRef.current,
                  accepted,
                  workspaceKey,
                  browserUrls,
                  Date.now(),
                ),
              );
            }
            if (!mountedRef.current || workspaceKey !== activeWorkspaceKeyRef.current) {
              const stored = readTaskSidePaneMemoryState(workspaceKey);
              const next = removeClosedSidePaneTabs(stored.sidePaneState, accepted);
              saveTaskSidePaneMemoryState(workspaceKey, {
                sidePaneState: next,
                isSidePaneCollapsed: next ? stored.isSidePaneCollapsed : true,
              });
              return;
            }
            const next = commitSidePaneState((current) =>
              removeClosedSidePaneTabs(current, accepted),
            );
            // Use the current owner: the user may have switched tasks while Main closed the guest.
            if (
              resolveSidePaneScopeState(next, {
                workspaceKey,
                ownerTaskId: sidePaneOwnerIdRef.current,
              }).isSidePaneCollapsed
            )
              setIsSidePaneCollapsed(true);
          })
          .finally(() => pendingClosesRef.current.delete(admission));
      }
    },
    [
      closeBrowserTabWithAuthority,
      closeSelectionSideChatRuntime,
      commitSidePaneState,
      confirmCloseTerminalTab,
      handleEndTemporarySession,
      platform,
      updateClosedTabs,
    ],
  );
  closeAdmittedSidePaneTabsRef.current = closeAdmittedSidePaneTabs;

  const handleCloseSidePaneTab = useCallback(
    (tabId: string) => {
      const tab = latestSidePaneMemoryRef.current.sidePaneState?.tabs.find(
        (item) => item.id === tabId,
      );
      if (tab) closeAdmittedSidePaneTabs([tab]);
    },
    [closeAdmittedSidePaneTabs],
  );

  const visibleTabsAtClose = useCallback(
    () =>
      getVisibleSidePaneTabs(latestSidePaneMemoryRef.current.sidePaneState?.tabs ?? [], {
        workspaceKey: activeWorkspaceKeyRef.current,
        ownerTaskId: sidePaneOwnerIdRef.current,
      }),
    [],
  );

  /** Merge groups without closing resources or discarding the existing editor drafts. */
  const handleCloseSidePaneRegion = useCallback(
    (region: SidePaneRegion) => {
      const tabs = visibleTabsAtClose();
      const visible = new Set(tabs.map((tab) => tab.id));
      commitSidePaneState((current) => {
        const next = mergeSidePaneRegion(
          current,
          visible,
          {
            workspaceKey: activeWorkspaceKeyRef.current,
            ownerTaskId: sidePaneOwnerIdRef.current,
          },
          region,
        );
        const layout = useSidePaneRegionLayoutStore.getState();
        for (const tab of tabs) {
          if (getSidePaneTabRegion(current, tab.id) !== region) continue;
          const destination = getSidePaneTabRegion(next, tab.id);
          if (destination === "upper" || destination === "lower")
            layout.setKindRegion(tab.type, destination);
        }
        return next;
      });
    },
    [commitSidePaneState, visibleTabsAtClose],
  );

  const handleCloseSidePaneLowerRegion = useCallback(
    () => handleCloseSidePaneRegion("lower"),
    [handleCloseSidePaneRegion],
  );

  const handleKeepSidePaneTab = useCallback(
    (tabId: string) => {
      commitSidePaneState((current) => keepSidePanePreviewTab(current, tabId) ?? current);
    },
    [commitSidePaneState],
  );

  // A menu can outlive its owner or the visibility of an experimental tab.
  const bulkCloseTargets = useCallback(() => {
    if (
      !mountedRef.current ||
      activeWorkspaceKey !== activeWorkspaceKeyRef.current ||
      sidePaneOwnerId !== sidePaneOwnerIdRef.current ||
      (workspaceRemoteSessionId ?? null) !== workspaceRemoteSessionIdRef.current
    ) {
      return [];
    }
    const tabs = visibleTabsAtClose();
    return experimentalToolsRef.current
      ? tabs
      : tabs.filter((tab) => !isExperimentalWorkspaceTab(tab.type));
  }, [activeWorkspaceKey, sidePaneOwnerId, workspaceRemoteSessionId, visibleTabsAtClose]);

  const handleCloseOtherSidePaneTabs = useCallback(
    (tabId: string) => {
      const tabs = bulkCloseTargets();
      if (tabs.some((tab) => tab.id === tabId)) {
        closeAdmittedSidePaneTabs(tabs.filter((tab) => tab.id !== tabId));
      }
    },
    [closeAdmittedSidePaneTabs, bulkCloseTargets],
  );

  const handleCloseAllSidePaneTabs = useCallback(() => {
    closeAdmittedSidePaneTabs(bulkCloseTargets());
  }, [closeAdmittedSidePaneTabs, bulkCloseTargets]);

  const handleReopenClosedSidePaneTab = useCallback(
    (tabId: string) => {
      if (
        activeWorkspaceKey !== activeWorkspaceKeyRef.current ||
        sidePaneOwnerId !== sidePaneOwnerIdRef.current
      )
        return;
      const scope = {
        workspaceKey: activeWorkspaceKeyRef.current,
        ownerTaskId: sidePaneOwnerIdRef.current,
        isOfficeMode: isOfficeModeRef.current,
      };
      const item = recentClosedTabsRef.current.find(
        (entry) => entry.tab.id === tabId && canReopenSidePaneTab(entry, scope),
      );
      if (!item || !mountedRef.current) return;
      const restoredTab = prepareReopenedSidePaneTab(item, scope, () => `browser:${createUuid()}`);
      if (!restoredTab) return;
      updateClosedTabs(recentClosedTabsRef.current.filter((entry) => entry !== item));
      revealSidePaneForCurrentOwner();
      commitSidePaneState((current) => restoreSidePaneTab(current, restoredTab));
      if (restoredTab.type === "subagent-session" || restoredTab.type === "subagent-directory") {
        lastActiveSubagentTabByRootRef.current.set(restoredTab.rootSessionId, restoredTab.id);
      }
    },
    [
      activeWorkspaceKey,
      sidePaneOwnerId,
      commitSidePaneState,
      revealSidePaneForCurrentOwner,
      updateClosedTabs,
    ],
  );

  const handleBrowserNavigationRequestHandled = useCallback((requestId: string) => {
    setBrowserNavigationRequest((current) => (current?.id === requestId ? null : current));
  }, []);

  const handleBrowserPageMetadataChange = useCallback(
    (tabId: string, metadata: BrowserSidePaneMetadata) => {
      // Interaction is explained: Browser of title/favicon from webview The event must be tab id Write back .
      // more Browser tab When coexisting, if only one total metadata is stored, the post-loaded page will cover the other tab The title.
      commitSidePaneState((current) => updateBrowserSidePaneTab(current, tabId, metadata));
    },
    [commitSidePaneState],
  );

  const recentClosedSidePaneTabs = useMemo(
    () =>
      allRecentClosedSidePaneTabs.filter((item) =>
        canReopenSidePaneTab(item, {
          workspaceKey: activeWorkspaceKey,
          ownerTaskId: sidePaneOwnerId,
          isOfficeMode,
        }),
      ),
    [activeWorkspaceKey, sidePaneOwnerId, allRecentClosedSidePaneTabs, isOfficeMode],
  );

  return {
    // Office modes only hide new-built entrances; the filter panel state will allow the opened terminals and review to disappear when switching.
    isTerminalOpen,
    setIsTerminalOpen,
    sidePaneState,
    recentClosedSidePaneTabs,
    isSidePaneCollapsed,
    setIsSidePaneCollapsed,
    isSidebarVisible,
    browserNavigationRequest,
    setBrowserNavigationRequest,
    // Returns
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
    handleOpenModelTrajectory,
    handleOpenSubagentSession,
    handleOpenBackgroundBash,
    handleOpenBackgroundTasks,
    handleOpenAgentOffice,
    handleOpenTerminalAt,
    handleMoveSidePaneTab,
    handleSplitSidePane,
    handleResizeSidePaneSplit,
    handleFocusSidePaneRegion,
    handleCloseSidePaneRegion,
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
  };
}
