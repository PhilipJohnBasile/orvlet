import { ATTENTION_SWITCHER_NOTIFICATION_TASK_ID } from "@/lib/attentionSwitcher.js";
import { useAttentionSwitcherStore } from "@/lib/attentionSwitcherStore.js";
import { onOpenTaskFromNotificationRequest } from "@/notification-center/notificationOpenRequest.js";
import { useEffect, useRef } from "react";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import type { IPlatformService } from "@orvlet/shared";
import { isWorkspaceTab, type TabStoreState, type WindowTabState } from "@/store/tabStore.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { logger } from "@/logger.js";
import { matchesPrimaryShortcut } from "@/lib/keyboardShortcuts.js";
import { isShortcutRecordingActive } from "@/shortcuts/bindings.js";
import { isRendererReloadNavigation } from "@/lib/rendererNavigation.js";
import { shouldPublishCompleteWorkspaceSnapshot } from "@/root/rootPlatformWorkspaceSync.js";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";
import { listWindowControllerTaskListRegistries } from "@/v4/windowControllerTaskListRegistry.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";
import { listLiveSessionsIndexes, observeAllSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";
import { resolveTaskNotificationTarget } from "@/root/taskNotificationTarget.js";
import { subscribeWorkspaceOpenRequests } from "@/lib/workspaceOpenRequests.js";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import {
  isTemporaryDraft,
  temporaryChatWorkspaceKey,
  useTemporaryChatStore,
} from "@/store/temporaryChatStore.js";
import {
  resolveRepresentedLocalPath,
  useFocusedLocalFile,
} from "@/root/representedFilename.js";

/** How long a notification click waits for the sessions index that lists its task. */
const TASK_NOTIFICATION_TARGET_WAIT_MS = 10_000;

export function useRootPlatformEffects({
  initialWorkspaceAbsPath,
  initialWorkspaceIdentity,
  initialWorkspacePurpose,
  initialTaskId,
  canBootstrapInitialWorkspace = true,
  addTab,
  setIsBootstrappingInitialWorkspace,
  platform,
  activateTabByPath,
  startDraftInWorkspace,
  startNewTaskFromActiveWorkspace,
  openWorkspace,
  openWorkspacePath,
  setWorkspaceActionError,
  allowOpenWorkspace = true,
  isDesktop,
  locale,
  tabs,
  activeWorkspacePath,
  activeWorkspaceIdentity,
  totalUnreadTaskCount,
  hasCompletedFullTabRestore = true,
}: {
  initialWorkspaceAbsPath?: string;
  initialWorkspaceIdentity?: string;
  initialWorkspacePurpose?: import("@orvlet/shared").WorkspacePurpose;
  initialTaskId?: string;
  canBootstrapInitialWorkspace?: boolean;
  addTab: (
    workspacePath: string,
    options?: {
      workspaceIdentity?: string;
      workspacePurpose?: import("@orvlet/shared").WorkspacePurpose;
    },
  ) => void;
  setIsBootstrappingInitialWorkspace: (value: boolean) => void;
  platform: IPlatformService;
  activateTabByPath: (workspacePath: string, options?: { workspaceIdentity?: string }) => boolean;
  startDraftInWorkspace: (workspacePath: string, workspaceIdentity?: string) => void;
  startNewTaskFromActiveWorkspace: (source: string) => void;
  openWorkspace: () => void;
  openWorkspacePath: (workspacePath: string) => void;
  setWorkspaceActionError: (message: string | null) => void;
  allowOpenWorkspace?: boolean;
  isDesktop?: boolean;
  locale: ReturnType<typeof import("@/i18n/IntlProvider.js").useOrvletIntl>["locale"];
  tabs: WindowTabState[];
  activeWorkspacePath?: string | null;
  activeWorkspaceIdentity?: string | null;
  reconnectingRemoteWorkspaceKeys?: string[];
  remoteWorkspaceErrorByWorkspaceKey?: Record<string, string>;
  totalUnreadTaskCount: number;
  hasCompletedFullTabRestore?: boolean;
}) {
  const didBootstrapInitialWorkspaceRef = useRef(false);

  useEffect(() => {
    // Restore the history/initial workspace before the first screen finishes bootstrapping.
    if (!canBootstrapInitialWorkspace || didBootstrapInitialWorkspaceRef.current) {
      return;
    }

    didBootstrapInitialWorkspaceRef.current = true;
    if (initialWorkspaceAbsPath) {
      addTab(
        initialWorkspaceAbsPath,
        initialWorkspaceIdentity || initialWorkspacePurpose
          ? {
              ...(initialWorkspaceIdentity ? { workspaceIdentity: initialWorkspaceIdentity } : {}),
              ...(initialWorkspacePurpose ? { workspacePurpose: initialWorkspacePurpose } : {}),
            }
          : undefined,
      );
      if (initialTaskId) {
        useOrvletSessionStore
          .getState()
          .setActiveTaskId(initialWorkspaceAbsPath, initialTaskId, initialWorkspaceIdentity);
      } else if (!isRendererReloadNavigation()) {
        // Main injects the initial workspace: show only workspace entrances; no visible taskId
        // App cold starts must enter the draft; do not allow renderer-local last-session/group/pane
        // Retrieve the history session; when the same renderer reloads, retain the current session's eligibility to continue.
        startDraftInWorkspace(initialWorkspaceAbsPath, initialWorkspaceIdentity);
      }
    }
    // Dock the project passed recently via initialWorkspaceAbsPath directly to the workspace.
    // If still waiting for the first screen, the default empty tab window will flash and open the workspace middle page once on a rewrite,
    // Complete the target workspace again; visually it looks like "opening the wrong page and jumping again".
    // This includes injecting the initial workspace into the startup protection period, etc.; the tab is ready to render the official content again.
    setIsBootstrappingInitialWorkspace(false);
  }, [
    addTab,
    canBootstrapInitialWorkspace,
    initialTaskId,
    initialWorkspaceAbsPath,
    initialWorkspaceIdentity,
    initialWorkspacePurpose,
    setIsBootstrappingInitialWorkspace,
    startDraftInWorkspace,
  ]);

  useEffect(() => {
    const disposeFocusTab = platform.onFocusTab((path: string) => {
      logger.info("[Root] onFocusTab:", path);
      if (activateTabByPath(path)) {
        // System workspace focus is workspace-only navigation; Mission Notification.
        // With an explicit taskId path, the last selected session of this workspace cannot be restored here.
        startDraftInWorkspace(path);
      }
    });
    const disposeNewTab = platform.onNewTab(() => {
      logger.info("[Root] onNewTab");
      setWorkspaceActionError(null);
      // The new tab used to open the workspace middle page, so the startup/Quick key could enter the middle page.
      // The new tab now maps semantically to the "Open Workspace" action, triggered by Root Select or by defaulting the directory workspace at the bottom.
      openWorkspace();
    });
    const disposeNewTask = platform.onNewTask(() => {
      startNewTaskFromActiveWorkspace("onNewTask");
    });
    const disposeOpenWorkspace = platform.onOpenWorkspace(() => {
      logger.info("[Root] onOpenWorkspace");
      openWorkspace();
    });
    // Subscribe only after the initial tab restore: the preload holds earlier requests, and a folder opened
    // before the restore would otherwise be replaced by the restored tabs.
    const disposeOpenWorkspacePath =
      platform.onOpenWorkspacePath && canBootstrapInitialWorkspace
      ? platform.onOpenWorkspacePath((path: string) => {
          if (!allowOpenWorkspace) {
            logger.info("[Root] The current model does not support the passing deep link Open the folder, have ignored the request");
            return;
          }

          logger.info("[Root] onOpenWorkspacePath:", path);
          // System Services deep link opens the "Open folder" word above the input box.
          // handleSelectProject is reused here; instead of using the path as a chat attachment, it can remain tabbed to Weight.
          // Activating via the window and recentProjects updates these existing manual folder-opening behaviors.
          openWorkspacePath(path);
        })
      : () => {};
    const handleNotificationTaskOpen = (taskId: string) => {
      // The batched "N tasks need your attention" notification opens the attention switcher.
      if (taskId === ATTENTION_SWITCHER_NOTIFICATION_TASK_ID) {
        useAttentionSwitcherStore.getState().setOpen(true);
        return;
      }
      logger.info("[Root] onTaskNotificationClick:", taskId);
      // Over all workspace Find it taskId which belongs workspace, Then activate the correspondence tab and change tasks
      const workspaces = useOrvletSessionStore.getState().workspaces;
      for (const [workspacePath, workspaceState] of Object.entries(workspaces)) {
        const taskMeta = workspaceState.taskListCache?.find((task) => task.taskId === taskId);
        const hasTask = workspaceState.activeTaskId === taskId || Boolean(taskMeta);
        if (hasTask) {
          const targetWorkspacePath = taskMeta?.workspacePath ?? workspacePath;
          const targetWorkspaceIdentity = taskMeta?.workspaceIdentity;
          // Notification will be from the whole workspace store Reviews task.
          // Remote tasks must be used task meta by itself workspaceIdentity Activate and select, otherwise it will fall path-only The bar.
          activateTabByPath(
            targetWorkspacePath,
            targetWorkspaceIdentity ? { workspaceIdentity: targetWorkspaceIdentity } : undefined,
          );
          useOrvletSessionStore
            .getState()
            .setActiveTaskId(targetWorkspacePath, taskId, targetWorkspaceIdentity);
          // Let the workspace shell finish the navigation (leave Settings, Automations or the
          // plugin store) so the waiting permission panel is on screen and takes focus.
          requestOpenTaskForApproval({
            taskId,
            workspacePath: targetWorkspacePath,
            ...(targetWorkspaceIdentity ? { workspaceIdentity: targetWorkspaceIdentity } : {}),
          });
          return;
        }
      }
      // The sidebar's tasks come from the sessions indexes this window subscribes to; the legacy
      // workspace task lists above are often empty, so the indexes decide the task's project.
      const resolveTarget = () =>
        resolveTaskNotificationTarget(taskId, {
          indexes: listLiveSessionsIndexes(),
          cachedTasks: Object.values(useTaskQueryCacheStore.getState().taskMetaByEntityKey),
          controllerTask: (id) => {
            for (const registry of listWindowControllerTaskListRegistries()) {
              const address = registry.findTaskAddress(id);
              if (address) return address;
            }
            return undefined;
          },
        });
      const target = resolveTarget();
      if (target) {
        requestOpenTaskForApproval(target);
        return;
      }
      // A window that just opened (a Handoff continue with no window) has not subscribed its
      // sessions indexes yet: wait for them briefly instead of dropping the click.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stopObserving = observeAllSessionsIndexes(() => {
        const late = resolveTarget();
        if (!late) return;
        stopObserving();
        if (timer) clearTimeout(timer);
        requestOpenTaskForApproval(late);
      });
      timer = setTimeout(() => {
        stopObserving();
        logger.warn("[Root] onTaskNotificationClick: task not found in any workspace:", taskId);
      }, TASK_NOTIFICATION_TARGET_WAIT_MS);
    };
    const disposeNotificationClick = platform.onTaskNotificationClick(handleNotificationTaskOpen);
    // The notification center opens entries through the same path (specs/notification-center.md).
    const disposeNotificationCenterOpen = onOpenTaskFromNotificationRequest(handleNotificationTaskOpen);
    return () => {
      disposeNotificationCenterOpen();
      disposeFocusTab();
      disposeNewTab();
      disposeNewTask();
      disposeOpenWorkspace();
      disposeOpenWorkspacePath();
      disposeNotificationClick();
    };
  }, [activeWorkspaceIdentity, activeWorkspacePath, canBootstrapInitialWorkspace, platform, tabs]);

  // Clone repository and Find repositories open their result like Open folder
  // (specs/repository-clone-and-discovery.md).
  useEffect(
    () =>
      subscribeWorkspaceOpenRequests((path) => {
        if (!allowOpenWorkspace) return;
        openWorkspacePath(path);
      }),
    [allowOpenWorkspace, openWorkspacePath],
  );

  useEffect(() => {
    if (!isDesktop || !shouldPublishCompleteWorkspaceSnapshot(hasCompletedFullTabRestore)) {
      return;
    }

    const paths = tabs
      .filter(isWorkspaceTab)
      // At remote startup, the workspace will now "cut off" the position tab to recover.
      // These tab no remoteSessionId, But the essence remains a remote session, which cannot be synchronized as a costly route to the main process window list.
      // Here it is changed to a full remote identity field filter to avoid synchronizing the remote route errors to the local window labels.
      .filter((tab) => !tab.remoteSessionId && !tab.workspaceIdentity && !tab.remoteTarget)
      .map((tab) => tab.workspacePath);
    platform.syncWindowTabs(paths);
  }, [hasCompletedFullTabRestore, isDesktop, platform, tabs]);

  useEffect(() => {
    if (isDesktop) {
      return;
    }

    function handleWindowKeydown(event: KeyboardEvent) {
      // The recording keyboard is exclusive to the recorder.This monitor listen before recording the monitoring registration (with capture The stage,
      // Not short time recording Cmd/Ctrl+N, O Preview will actually trigger new construction tasks/Open workspace.
      if (isShortcutRecordingActive()) {
        return;
      }
      const isNewTaskShortcut = matchesPrimaryShortcut(event, "n");
      const isOpenWorkspaceShortcut = matchesPrimaryShortcut(event, "o");

      if (!isNewTaskShortcut && !isOpenWorkspaceShortcut) {
        return;
      }

      // In web mode without host application menus, use best-effort keyboard shortcuts for Ctrl/Cmd+N and Ctrl/Cmd+O.
      event.preventDefault();
      if (isOpenWorkspaceShortcut) {
        openWorkspace();
        return;
      }

      startNewTaskFromActiveWorkspace("web CmdOrCtrl+N");
    }

    window.addEventListener("keydown", handleWindowKeydown, true);
    return () => {
      window.removeEventListener("keydown", handleWindowKeydown, true);
    };
  }, [isDesktop, openWorkspace, startNewTaskFromActiveWorkspace]);

  useEffect(() => {
    if (!isDesktop) {
      return;
    }

    let disposed = false;

    // Before the original menu document main Death in the process renderer Change locale It will only update React Title bar menu.
    // The result is that two languages will appear at the same time on the desktop end Help In the feedback/The export logs cannot follow the current language exchange.
    // Here is the present locale Initiative to synchronize main, Make the original menu and title bar menu restored from the same language state.
    platform.setApplicationLocale(locale).catch((error) => {
      if (disposed) {
        return;
      }
      logger.error("[Root] Sync Application Menu Language Failure", { locale, error });
    });

    return () => {
      disposed = true;
    };
  }, [isDesktop, locale, platform]);

  const keepAwakeEnabled = useOptionalSettingsSnapshot()?.keepAwakeWhileRunning === true;
  useEffect(() => {
    if (!platform.setKeepAwake) return;
    let lastActive: boolean | null = null;
    const syncKeepAwake = (): void => {
      const hasRunning =
        keepAwakeEnabled &&
        listLiveSessionsIndexes().some((scope) =>
          scope.sessions.some(
            (session) =>
              session.phase === "prewarming" ||
              session.phase === "running" ||
              session.hasBackgroundWork === true,
          ),
        );
      if (hasRunning === lastActive) return;
      lastActive = hasRunning;
      platform.setKeepAwake?.(hasRunning);
    };
    syncKeepAwake();
    const dispose = observeAllSessionsIndexes(syncKeepAwake);
    return () => {
      dispose();
      if (lastActive) platform.setKeepAwake?.(false);
    };
  }, [keepAwakeEnabled, platform]);

  useEffect(() => {
    // Dock badge One of the statistics is that “the back is not open until it is completed.” task The number.
    // The Red Point and permission tag They remain each other UI In terms of language, avoid mixing the platform logo into the broad alarm number.
    platform.syncWindowUnreadCount(totalUnreadTaskCount);
  }, [platform, totalUnreadTaskCount]);

  const activeTabId = useTabStore((state: TabStoreState) => state.activeTabId);
  const activeTabCandidate = useTabStore((state: TabStoreState) =>
    state.tabs.find((tab: WindowTabState) => tab.id === state.activeTabId),
  );
  const activeTab =
    activeTabCandidate && isWorkspaceTab(activeTabCandidate) ? activeTabCandidate : undefined;
  const lastSyncedSessionIdRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!isDesktop) return;
    const workspacePath = activeTab?.workspacePath;
    const workspaceIdentity = activeTab?.workspaceIdentity;
    const syncActiveSession = (): void => {
      const nextSessionId = workspacePath
        ? (useOrvletSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
            .activeTaskId ?? null)
        : null;
      if (nextSessionId === lastSyncedSessionIdRef.current) return;
      lastSyncedSessionIdRef.current = nextSessionId;
      platform.syncActiveTaskSession(nextSessionId);
    };
    syncActiveSession();
    return useOrvletSessionStore.subscribe(syncActiveSession);
  }, [activeTab, activeTabId, isDesktop, platform]);

  // macOS local document proxy (MAC-04, specs/desktop-windows.md): sync the focused local file
  // or local project root without altering the status-first window title.
  const focusedLocalFile = useFocusedLocalFile();
  const lastRepresentedFilenameRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!isDesktop || !platform.setRepresentedFilename || isTaskWindow()) return;
    const syncRepresentedFilename = (): void => {
      let isTemporaryContext = false;
      if (activeTab) {
        const wsState = useOrvletSessionStore
          .getState()
          .getWorkspaceState(activeTab.workspacePath, activeTab.workspaceIdentity);
        const tempState = useTemporaryChatStore.getState();
        const wsKey = temporaryChatWorkspaceKey(activeTab.workspacePath, activeTab.workspaceIdentity);
        isTemporaryContext = wsState.activeTaskId
          ? Boolean(tempState.sessions[wsState.activeTaskId])
          : isTemporaryDraft(tempState.draftVersionByWorkspaceKey, wsKey, wsState.draftFocusVersion);
      }
      const nextPath = resolveRepresentedLocalPath({
        activeTab: activeTabCandidate,
        isTemporaryContext,
        focusedLocalFile,
      });
      if (nextPath === lastRepresentedFilenameRef.current) return;
      lastRepresentedFilenameRef.current = nextPath;
      void platform.setRepresentedFilename?.(nextPath)?.catch(() => undefined);
    };
    syncRepresentedFilename();
    const unsubSession = useOrvletSessionStore.subscribe(syncRepresentedFilename);
    const unsubTemporary = useTemporaryChatStore.subscribe(syncRepresentedFilename);
    return () => {
      unsubSession();
      unsubTemporary();
    };
  }, [activeTab, activeTabCandidate, focusedLocalFile, isDesktop, platform]);

  useEffect(() => {
    if (!isDesktop || !platform.setRepresentedFilename || isTaskWindow()) return;
    return () => {
      if (lastRepresentedFilenameRef.current !== null && lastRepresentedFilenameRef.current !== undefined) {
        lastRepresentedFilenameRef.current = null;
        void platform.setRepresentedFilename?.(null)?.catch(() => undefined);
      }
    };
  }, [isDesktop, platform]);
}
