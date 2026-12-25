/* eslint-disable max-lines -- Root workspace action hook: it centralizes the entry points for planning projects, remote, and conversation; during the merge period, keep the action boundaries intact and split them by field later. */
import { findActiveSpace, pickNewTaskProjectInSpace, useSidebarSpacesStore } from "@/sidebar-tasks/spaces.js";
import { useCallback, useEffect, useState } from "react";
import {
  buildRemoteWorkspaceIdentity,
  isRemoteWorkspaceIdentity,
  stripRemoteTargetSecrets,
  type AppSettings,
  type IPlatformService,
  type RemoteTarget,
  type OrvletTaskClientMode,
  type WorkspacePurpose,
} from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import type { CreateTaskOptions, CreateTaskRequest } from "@/app-shell/types.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { isRendererReloadNavigation } from "@/lib/rendererNavigation.js";
import { parseWslUncWorkspacePath } from "@/lib/wslUncWorkspace.js";
import { logger } from "@/logger.js";
import { openFolderFromWorkspaceEntry } from "@/root/openWorkspaceFolderEntry.js";
import { useConversationWorkspaceActions } from "@/root/useConversationWorkspaceActions.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { temporaryChatWorkspaceKey, useTemporaryChatStore } from "@/store/temporaryChatStore.js";
import { confirmLeavingTemporaryChat } from "@/app-shell/temporaryChatLifecycle.js";
import { isWorkspaceReadOnly, isWorkspaceTab, type TabStore, type TabStoreState, type WorkspaceTabState } from "@/store/tabStore.js";
import type { RootProps } from "@/root/types.js";
import {
  hadPersistedPaneLayoutAtModuleLoad,
  INITIAL_PANE_LAYOUT,
  usePaneLayoutStore,
} from "@/v4/paneLayoutStore.js";
import { resolveWorkbenchNewTaskTarget } from "@/v4/workbenchNewTaskTarget.js";
import type { WorkbenchNewTaskTarget } from "@/v4/workbenchNewTaskTarget.js";
import { useWorkbenchGroupStore } from "@/v4/workbenchGroupStore.js";
import { persistV4ComposerDraft, V4_DRAFT_SCOPE_ROOT } from "@/v4/composer/composerDraftStore.js";
import { useDraftAgentProfileStore } from "@/store/draftAgentProfileStore.js";
import type { SuggestedTaskStartRequest } from "@/lib/suggestedTaskStart.js";

interface OpenRemoteConnectionPreference {
  preferredKind?: RemoteTarget["kind"];
  preferredWslDistro?: string;
  sshPrefill?: { host: string; username?: string; port?: number };
  autoSelectDirectory?: string;
}

/** new-task target: when identity is missing, it is uniformly null; read-only validation; focus/addTab consume it uniformly. */
interface NewTaskTargetResolution {
  workspacePath: string;
  workspaceIdentity: string | null;
  remoteSessionId?: string;
  remoteTarget?: RemoteTarget;
}

function isRemoteIdentity(identity: string | undefined): boolean {
  return Boolean(identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)));
}

/** Root's suggested-task bridge resolves only the explicit live owner session; paths never select a Host. */
export function resolveSuggestedTaskWorkspaceTarget(
  request: Pick<SuggestedTaskStartRequest, "workspacePath" | "workspaceIdentity" | "remoteSessionId">,
): NonNullable<CreateTaskOptions["targetWorkspace"]> | null {
  if (!request.workspacePath.trim()) return null;
  const workspaceIdentity = request.workspaceIdentity?.trim();
  const remoteSessionId = request.remoteSessionId?.trim();
  if (!remoteSessionId) {
    if (isRemoteIdentity(workspaceIdentity)) return null;
    return {
      workspacePath: request.workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    };
  }

  const session = useRemoteWorkspaceSessionStore.getState().sessionsById[remoteSessionId];
  if (!session?.target || !workspaceIdentity) return null;
  if (buildRemoteWorkspaceIdentity(request.workspacePath, session.target) !== workspaceIdentity) return null;
  return {
    workspacePath: request.workspacePath,
    workspaceIdentity,
    remoteSessionId,
    remoteTarget: stripRemoteTargetSecrets(session.target),
  };
}

/**
 * The workspace a confirmed `orvlet://ssh` link just opened (specs/orvlet-links.md, "SSH session
 * link"): the connection binds its session to the workspace identity before it activates the tab, so
 * look the exact Host up there and never route from the path. Without remoteSessionId/remoteTarget
 * `resolveNewTaskTargetFromRequest` refuses a remote target, and the link's prompt would never become
 * a draft. Fail-closed: a remote identity with no bound session stays path+identity and is refused.
 */
export function resolveActivatedRemoteWorkspaceTarget(
  workspacePath: string,
  workspaceIdentity: string,
): NonNullable<CreateTaskOptions["targetWorkspace"]> {
  const identity = workspaceIdentity.trim();
  if (!identity) return { workspacePath };
  const state = useRemoteWorkspaceSessionStore.getState();
  const remoteSessionId = state.sessionIdByWorkspaceIdentity[identity];
  const target = remoteSessionId ? state.sessionsById[remoteSessionId]?.target : undefined;
  if (!remoteSessionId || !target || buildRemoteWorkspaceIdentity(workspacePath, target) !== identity) {
    return { workspacePath, workspaceIdentity: identity };
  }
  return {
    workspacePath,
    workspaceIdentity: identity,
    remoteSessionId,
    remoteTarget: stripRemoteTargetSecrets(target),
  };
}

/** Root's event bridge accepts a suggested task only after resolving its explicit workspace route. */
export function startSuggestedTaskFromRoot(
  request: SuggestedTaskStartRequest,
  startNewTaskFromActiveWorkspace: (source: string, request?: CreateTaskRequest) => void,
): boolean {
  const targetWorkspace = resolveSuggestedTaskWorkspaceTarget(request);
  if (!targetWorkspace) return false;
  startNewTaskFromActiveWorkspace("suggested-task", {
    initialPrompt: request.prompt,
    // /handoff and an argument-less /fresh only prefill (specs/session-continuation-commands.md).
    submitInitialPrompt: request.submit !== false,
    targetWorkspace,
    ...(request.temporary === true ? { temporary: true } : {}),
    ...(request.modelSelection ? { modelSelection: request.modelSelection } : {}),
    ...(request.agentProfile ? { agentProfile: request.agentProfile } : {}),
  });
  return true;
}

/**
 * New task target resolution: when starting a saved workflow across projects, if the request includes targetWorkspace, use it directly without asking for the workbench focus again;
 * otherwise fall back to resolveWorkbenchNewTaskTarget. A missing identity yields null.
 */
export function resolveNewTaskTargetFromRequest(
  request: CreateTaskRequest | undefined,
  resolveFallback: () => WorkbenchNewTaskTarget | null,
): NewTaskTargetResolution | null {
  const targetWorkspace =
    typeof request === "string" || !request ? undefined : request.targetWorkspace;
  if (targetWorkspace) {
    const workspaceIdentity = targetWorkspace.workspaceIdentity?.trim() || null;
    const remoteSessionId = targetWorkspace.remoteSessionId?.trim();
    const hasRemoteRoute = Boolean(remoteSessionId || targetWorkspace.remoteTarget || isRemoteIdentity(workspaceIdentity ?? undefined));
    if (hasRemoteRoute) {
      if (!remoteSessionId || !targetWorkspace.remoteTarget || !workspaceIdentity) return null;
      const session = useRemoteWorkspaceSessionStore.getState().sessionsById[remoteSessionId];
      if (!session?.target) return null;
      if (
        buildRemoteWorkspaceIdentity(targetWorkspace.workspacePath, session.target) !== workspaceIdentity ||
        buildRemoteWorkspaceIdentity(targetWorkspace.workspacePath, targetWorkspace.remoteTarget) !== workspaceIdentity
      ) return null;
      return {
        workspacePath: targetWorkspace.workspacePath,
        workspaceIdentity,
        remoteSessionId,
        remoteTarget: stripRemoteTargetSecrets(session.target),
      };
    }
    return {
      workspacePath: targetWorkspace.workspacePath,
      workspaceIdentity,
    };
  }
  const fallback = resolveFallback();
  if (!fallback) {
    return null;
  }
  return {
    workspacePath: fallback.workspacePath,
    workspaceIdentity: fallback.workspaceIdentity ?? null,
  };
}

/** The sidebar project New task falls back to when the active workspace is No project. */
function sidebarProjectForNewTask(
  state: TabStoreState,
): { workspacePath: string; workspaceIdentity: string | null } | null {
  const projectTabs = state.tabs.filter(
    (tab): tab is WorkspaceTabState =>
      isWorkspaceTab(tab) && tab.workspacePurpose !== "conversation",
  );
  const remembered = projectTabs.find(
    (tab) =>
      tab.workspacePath === state.lastActiveProjectWorkspacePath &&
      (tab.workspaceIdentity ?? null) === state.lastActiveProjectWorkspaceIdentity,
  );
  // The active Space limits where New task may land (specs/sidebar-organization.md, "Spaces").
  const spacesState = useSidebarSpacesStore.getState();
  const project = pickNewTaskProjectInSpace(
    projectTabs,
    findActiveSpace({ spaces: spacesState.spaces, activeSpaceId: spacesState.activeSpaceId }),
    remembered,
  );
  return project
    ? { workspacePath: project.workspacePath, workspaceIdentity: project.workspaceIdentity ?? null }
    : null;
}

/** The purpose of the tab that owns the active workspace, for the New task fallback. */
function activeWorkspacePurposeOf(
  state: TabStoreState,
): WorkspacePurpose | undefined {
  const activePath = state.activeWorkspacePath;
  if (!activePath) return undefined;
  const activeIdentity = state.activeWorkspaceIdentity?.trim() || activePath;
  const tab = state.tabs.find(
    (candidate): candidate is WorkspaceTabState =>
      isWorkspaceTab(candidate) &&
      candidate.workspacePath === activePath &&
      (candidate.workspaceIdentity?.trim() || candidate.workspacePath) === activeIdentity,
  );
  // Spaces: a project the active Space does not show cannot be New task's target; treat it like No project so the
  // Space's own project is chosen (a task keeps its project; only where the NEW task starts changes).
  if (tab && tab.workspacePurpose !== "conversation") {
    const spacesState = useSidebarSpacesStore.getState();
    const space = findActiveSpace({ spaces: spacesState.spaces, activeSpaceId: spacesState.activeSpaceId });
    if (space && !space.projects.includes(activeIdentity)) return "conversation";
  }
  return tab?.workspacePurpose;
}

/** Apply the resolved target to the same tab-store operations used by Root. */
export function focusNewTaskTarget(
  target: NewTaskTargetResolution,
  focusWorkspace: TabStoreState["activateTabByPath"],
  addTab: TabStoreState["addTab"],
): void {
  const focusOptions = {
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
  };
  const tabOptions = {
    ...focusOptions,
    ...(target.remoteTarget ? { remoteTarget: stripRemoteTargetSecrets(target.remoteTarget) } : {}),
  };
  if (!focusWorkspace(target.workspacePath, Object.keys(focusOptions).length ? focusOptions : undefined)) {
    addTab(target.workspacePath, Object.keys(tabOptions).length ? tabOptions : undefined);
  }
}

export function useRootWorkspaceActions({
  intl,
  platform,
  services,
  tabStoreApi,
  addTab,
  activeWorkspacePath,
  activeWorkspaceIdentity,
  supportsSettings,
  allowOpenWorkspace,
  preferDirectoryBrowser,
  openDirectoryBrowser,
  onOpenRemoteConnection,
  workbenchGroupClientMode = "desktop-continuous",
}: {
  intl: ReturnType<typeof import("@/i18n/IntlProvider.js").useOrvletIntl>["intl"];
  platform: IPlatformService;
  services: IServiceAccessor;
  tabStoreApi: TabStore;
  addTab: TabStoreState["addTab"];
  activeWorkspacePath: string | null;
  activeWorkspaceIdentity: string | null;
  supportsSettings: boolean;
  allowOpenWorkspace: NonNullable<RootProps["allowOpenWorkspace"]>;
  preferDirectoryBrowser: boolean;
  openDirectoryBrowser?: () => void;
  refreshProviderState: () => Promise<void>;
  updateAppSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onOpenRemoteConnection?: (preference?: OpenRemoteConnectionPreference) => void;
  workbenchGroupClientMode?: OrvletTaskClientMode;
}) {
  const [workspaceActionError, setWorkspaceActionError] = useState<string | null>(null);
  const requestConfirmation = useConfirmDialog();
  const {
    handleSelectConversationWorkspace,
    handleResolveConversationWorkspace,
    handleEnsureConversationWorkspace,
    handleCreateConversationTask,
  } = useConversationWorkspaceActions({
    services,
    addTab,
    setWorkspaceActionError,
  });

  useEffect(() => {
    useWorkbenchGroupStore.getState().configureClientMode(workbenchGroupClientMode);
    if (workbenchGroupClientMode === "desktop-continuous" && !isRendererReloadNavigation()) {
      // group/pane is renderer-local persisted UI state. When the app cold-starts, if it directly
      // activates them, even when activeTaskId=null it still restores the history session, which conflicts with the intent of the draft.
      // The recovery qualification should be retained across renderer reloads so that output can continue after the update.
      const workbenchState = useWorkbenchGroupStore.getState();
      const activeGroup = workbenchState.activeGroupId
        ? workbenchState.groups[workbenchState.activeGroupId]
        : null;
      const activeGroupWasRestored = Boolean(
        activeGroup &&
        [activeGroup.primaryBinding, ...Object.values(activeGroup.panes)].some(
          (binding) => binding.restoredUnvalidated,
        ),
      );
      if (activeGroupWasRestored) {
        workbenchState.deactivateActiveGroup();
      }
      if (hadPersistedPaneLayoutAtModuleLoad()) {
        usePaneLayoutStore.getState().resetToPrimaryPane();
      }
    }
  }, [workbenchGroupClientMode]);

  const startDraftInWorkspace = useCallback(
    (workspacePath: string, workspaceIdentity?: string) => {
      if (workbenchGroupClientMode === "desktop-continuous") {
        useWorkbenchGroupStore.getState().deactivateActiveGroup();
        usePaneLayoutStore.getState().resetToPrimaryPane();
      }
      useOrvletSessionStore.getState().startDraft(workspacePath, undefined, workspaceIdentity);
    },
    [workbenchGroupClientMode],
  );

  const startNewTaskNow = useCallback(
    (source: string, request?: CreateTaskRequest) => {
      const state = tabStoreApi.getState();
      const {
        activeWorkspacePath: currentActiveWorkspacePath,
        activeWorkspaceIdentity: currentActiveWorkspaceIdentity,
        activateTabByPath: focusWorkspace,
      } = state;
      const workbenchGroupState = useWorkbenchGroupStore.getState();
      const activeGroup =
        workbenchGroupClientMode === "desktop-continuous" && workbenchGroupState.activeGroupId
          ? (workbenchGroupState.groups[workbenchGroupState.activeGroupId] ?? null)
          : null;
      // When a project starts a saved workflow, a new task must belong to the workflow's project, not the active project.
      // When the request explicitly includes targetWorkspace, use it,
      // Otherwise fall back to workbench focus resolution; without a target, behavior is byte-for-byte consistent with the old version.
      const newTaskTarget = resolveNewTaskTargetFromRequest(request, () =>
        resolveWorkbenchNewTaskTarget({
          activeWorkspacePath: currentActiveWorkspacePath,
          activeWorkspaceIdentity: currentActiveWorkspaceIdentity,
          activeWorkspacePurpose: activeWorkspacePurposeOf(state),
          sidebarProject: sidebarProjectForNewTask(state),
          activeGroup,
          // Although remote is not shown in paneLayout, the renderer may still be the desktop
          // focused secondary; the new task must be located in a visible shell workspace and must not be consumed by a hidden pane.
          paneLayout:
            workbenchGroupClientMode === "desktop-continuous"
              ? usePaneLayoutStore.getState()
              : INITIAL_PANE_LAYOUT,
        }),
      );

      if (
        typeof request === "object" &&
        request.expectedWorkspaceKey &&
        request.expectedWorkspaceKey !==
          (newTaskTarget?.workspaceIdentity?.trim() || newTaskTarget?.workspacePath)
      ) {
        return;
      }
      if (!newTaskTarget) {
        logger.error(`[Root] ${source} failed: no active workspace`);
        setWorkspaceActionError(intl.formatMessage({ id: "workspace.noActiveForNewTask" }));
        return;
      }

      // Only the disable button cannot cover the desktop menu and shortcuts; the start time fails workspace
      // It is necessary to check again at the action boundary to avoid the historical read-only page being tangible to send drafts back.
      if (
        isWorkspaceReadOnly(
          state,
          newTaskTarget.workspacePath,
          newTaskTarget.workspaceIdentity ?? undefined,
        )
      ) {
        return;
      }

      focusNewTaskTarget(newTaskTarget, focusWorkspace, addTab);

      setWorkspaceActionError(null);
      const provider = typeof request === "string" ? request : request?.provider;
      const groupedDraftPlacement =
        typeof request === "string" ? undefined : request?.groupedDraftPlacement;
      const rawInitialPrompt = typeof request === "string" ? undefined : request?.initialPrompt;
      // Skill mention The end space decides that the light mark falls in chip After; Directly trim Save it again
      // It will be structured mention The editing interval can be broken down. here only use trim The non-governmental draft preserves the original text of the caller.
      const initialPrompt = rawInitialPrompt?.trim() ? rawInitialPrompt : undefined;
      const initialPromptMention =
        typeof request === "string" ? undefined : request?.initialPromptMention;
      logger.info(`[Root] ${source}:`, newTaskTarget.workspacePath, provider ?? "default-provider");
      // Cmd/Ctrl+N Creating a new unit panel Not in the present, not in the present workbench
      // group / paneLayout Continue to break one draft; The goal workspace take focused pane.
      useWorkbenchGroupStore.getState().deactivateActiveGroup();
      usePaneLayoutStore.getState().resetToPrimaryPane();
      useOrvletSessionStore
        .getState()
        .startDraft(
          newTaskTarget.workspacePath,
          provider,
          newTaskTarget.workspaceIdentity ?? undefined,
          {
            groupedDraftPlacement,
            createSource: typeof request === "string" ? undefined : request?.createSource,
          },
        );
      // Temporary chat (specs/temporary-chat.md): mark exactly this draft; any other new draft clears it.
      const temporaryWorkspaceKey = temporaryChatWorkspaceKey(
        newTaskTarget.workspacePath,
        newTaskTarget.workspaceIdentity,
      );
      if (typeof request === "object" && request.temporary === true) {
        const draftFocusVersion = useOrvletSessionStore
          .getState()
          .getWorkspaceState(newTaskTarget.workspacePath, newTaskTarget.workspaceIdentity ?? undefined)
          .draftFocusVersion;
        useTemporaryChatStore.getState().markTemporaryDraft(temporaryWorkspaceKey, draftFocusVersion);
      } else {
        useTemporaryChatStore.getState().clearTemporaryDraft(temporaryWorkspaceKey);
      }
      const draftModelSelection = typeof request === "object" ? request.modelSelection : undefined;
      const draftAgentProfile = typeof request === "object" ? request.agentProfile : undefined;
      if (draftAgentProfile) {
        // Read by createSession for this draft (specs/agent-profiles.md); the retry dialog chose it.
        useDraftAgentProfileStore
          .getState()
          .choose(newTaskTarget.workspaceIdentity?.trim() || newTaskTarget.workspacePath, draftAgentProfile);
      }
      if (initialPrompt) {
        // insert request By the first composer It will be empty after consumption; if afterwards pane/config
        // Change remount, New composer It will be empty __draft__ Recover and cover pre-fill. first write the draft facts source,
        // Request for immediate entry: Current composer immediately seen, followed remount Restore the same text.
        persistV4ComposerDraft(
          newTaskTarget.workspacePath,
          newTaskTarget.workspaceIdentity ?? undefined,
          V4_DRAFT_SCOPE_ROOT,
          {
            text: initialPrompt,
            ...(initialPromptMention ? { mention: initialPromptMention } : {}),
            ...(draftModelSelection ? { modelSelection: draftModelSelection } : {}),
          },
        );
        useOrvletSessionStore
          .getState()
          .requestComposerTextInsert(
            newTaskTarget.workspacePath,
            initialPrompt,
            newTaskTarget.workspaceIdentity ?? undefined,
            initialPromptMention,
            undefined,
            typeof request === "object" && request.submitInitialPrompt ? { submit: true } : undefined,
          );
      }
    },
    [addTab, intl, tabStoreApi, workbenchGroupClientMode],
  );

  // Leaving an open temporary chat for a new task asks first (specs/temporary-chat.md).
  const startNewTaskFromActiveWorkspace = useCallback(
    (source: string, request?: CreateTaskRequest) => {
      const { activeWorkspacePath, activeWorkspaceIdentity } = tabStoreApi.getState();
      if (!activeWorkspacePath) {
        startNewTaskNow(source, request);
        return;
      }
      confirmLeavingTemporaryChat(
        intl,
        {
          workspacePath: activeWorkspacePath,
          ...(activeWorkspaceIdentity ? { workspaceIdentity: activeWorkspaceIdentity } : {}),
        },
        () => startNewTaskNow(source, request),
      );
    },
    [intl, startNewTaskNow, tabStoreApi],
  );

  const handleSelectProject = useCallback(
    async (path: string, options?: { focusExistingWindow?: boolean }) => {
      logger.info("[Root] handleSelectProject called with path:", path);
      try {
        const wslUncWorkspace = parseWslUncWorkspacePath(path);
        if (wslUncWorkspace && onOpenRemoteConnection) {
          const shouldOpenWslConnection = await requestConfirmation({
            title: intl.formatMessage({ id: "workspace.wslUncPrompt.title" }),
            description: intl.formatMessage(
              { id: "workspace.wslUncPrompt.description" },
              {
                path,
              },
            ),
            confirmLabel: intl.formatMessage({ id: "workspace.wslUncPrompt.openWsl" }),
            cancelLabel: intl.formatMessage({ id: "workspace.wslUncPrompt.continuePath" }),
          });
          if (shouldOpenWslConnection) {
            logger.info("[Root] Users choose to pass WSL Remote connection open UNC workspace", {
              distro: wslUncWorkspace.distro,
              path,
            });
            onOpenRemoteConnection({
              preferredKind: "wsl",
              preferredWslDistro: wslUncWorkspace.distro,
            });
            return;
          }
        }

        // A folder delivered from outside focuses the main window that already has it; a folder
        // explicitly chosen inside this window opens here too (specs/desktop-windows.md), so the
        // activation check is skipped and this window's tab sync registers the workspace instead.
        if (options?.focusExistingWindow !== false) {
          const result = await platform.activateOrSetWorkspace(path);
          if (result.activated) {
            logger.info("[Root] The directory has been opened in other windows and the window has been activated tab, Repeat to open");
            return;
          }
        }

        // Added tab (If this window is open, activate it
        addTab(path);
        // opened workspace is workspace-only Intent, not “Continue last session”.
        // Even if the fate exists tab, It must also be cleaned workspace of activeTaskId And back to Single pane The draft.
        startDraftInWorkspace(path);
        setWorkspaceActionError(null);

        // Update the latest project list
        if (supportsSettings) {
          // The remote window host Not provided settingService, It will be updated here before recentProjects,
          // causes SSH The scene has not existed again after the project has been opened setting channel.
          // Only local windows maintain the latest project, remote windows only open the current workspace.
          logger.info("[Root] calling settingService.get()...");
          const settings = await services.settingService.get();
          const updated = [
            path,
            ...settings.recentProjects.filter((projectPath) => projectPath !== path),
          ].slice(0, 10);
          await services.settingService.update({ recentProjects: updated });
          // Dock/Jump List The system’s recent document entrance has been downline, here only remains within the application recentProjects,
          // Avoid the system’s latest items and item selection page list repeated maintenance, resulting in two input content flows.
          logger.info("[Root] settingService.update() done");
        }
      } catch (err) {
        logger.error("[Root] handleSelectProject error:", err);
      }
    },
    [
      addTab,
      intl,
      onOpenRemoteConnection,
      platform,
      requestConfirmation,
      services.settingService,
      startDraftInWorkspace,
      supportsSettings,
    ],
  );

  const handleOpenWorkspace = useCallback(() => {
    if (!allowOpenWorkspace) {
      // In web remote mode, only workspaces opened on the desktop host are accessible.
      // Ignore requests to open other workspaces when not supported.
      logger.info("[Root] Opening other workspace is not supported in current mode, requests are ignored");
      return;
    }
    setWorkspaceActionError(null);

    if (preferDirectoryBrowser) {
      void openFolderFromWorkspaceEntry({
        preferDirectoryBrowser,
        openDirectoryBrowser,
        selectDirectory: () => platform.selectDirectory(),
        onSelectProject: (path) => {
          void handleSelectProject(path, { focusExistingWindow: false });
        },
      });
      return;
    }

    // Open Workspace directly launches native directory selection when supported,
    // rather than navigating through intermediate landing views.
    if (!supportsSettings) {
      void handleEnsureConversationWorkspace().catch((error) => {
        logger.error("[Root] Creating conversation workspace failed", { error });
      });
      return;
    }

    void openFolderFromWorkspaceEntry({
      selectDirectory: () => platform.selectDirectory(),
      onSelectProject: (path) => {
        void handleSelectProject(path, { focusExistingWindow: false });
      },
    });
  }, [
    allowOpenWorkspace,
    handleEnsureConversationWorkspace,
    handleSelectProject,
    openDirectoryBrowser,
    platform,
    preferDirectoryBrowser,
    supportsSettings,
  ]);

  const handleOpenFolderFromWorkspaceMenu = useCallback(() => {
    if (!allowOpenWorkspace) {
      logger.info("[Root] Current mode does not support opening the folder from the empty menu, has ignored the request");
      return;
    }

    // The empty workspace The menu Open folder Reuse root to open workspace actions.
    // Therefore, the same input function is called here, only Root in selectDirectory With the project to select reboot injection.
    if (preferDirectoryBrowser) {
      void openFolderFromWorkspaceEntry({
        preferDirectoryBrowser,
        openDirectoryBrowser,
        selectDirectory: () => platform.selectDirectory(),
        onSelectProject: (path) => {
          void handleSelectProject(path, { focusExistingWindow: false });
        },
      });
      return;
    }

    if (!supportsSettings) {
      void handleEnsureConversationWorkspace().catch((error) => {
        logger.error("[Root] Create dialogue from the empty menu workspace failed", { error });
      });
      return;
    }

    void openFolderFromWorkspaceEntry({
      selectDirectory: () => platform.selectDirectory(),
      onSelectProject: (path) => {
        void handleSelectProject(path, { focusExistingWindow: false });
      },
    });
  }, [
    allowOpenWorkspace,
    handleEnsureConversationWorkspace,
    handleSelectProject,
    openDirectoryBrowser,
    platform,
    preferDirectoryBrowser,
    supportsSettings,
  ]);

  const handleCreateScratchWorkspace = useCallback(
    async (name: string) => {
      if (!allowOpenWorkspace) {
        logger.info("[Root] The current mode does not support the creation of workspace from an empty menu, the request is ignored");
        return null;
      }

      const result = await services.fileService.createScratchWorkspace({ name });
      await handleSelectProject(result.path);
      return result.path;
    },
    [allowOpenWorkspace, handleSelectProject, services.fileService],
  );

  const handleCreateTask = useCallback(
    (request?: CreateTaskRequest) => {
      startNewTaskFromActiveWorkspace("sidebar new task", request);
    },
    [startNewTaskFromActiveWorkspace],
  );

  const handleBackFromSettings = useCallback(() => {
    if (!activeWorkspacePath) {
      return;
    }

    // Set page back recently workspace It cannot only be path to activate.
    // The same path may be different remote identities, lost activeWorkspaceIdentity Will cut the remote workspace to path-only The bar.
    tabStoreApi
      .getState()
      .activateTabByPath(
        activeWorkspacePath,
        activeWorkspaceIdentity ? { workspaceIdentity: activeWorkspaceIdentity } : undefined,
      );
  }, [activeWorkspaceIdentity, activeWorkspacePath, tabStoreApi]);

  return {
    workspaceActionError,
    setWorkspaceActionError,
    startDraftInWorkspace,
    startNewTaskFromActiveWorkspace,
    handleSelectProject,
    handleSelectConversationWorkspace,
    handleResolveConversationWorkspace,
    handleEnsureConversationWorkspace,
    handleCreateConversationTask,
    handleOpenWorkspace,
    handleOpenFolderFromWorkspaceMenu,
    handleCreateScratchWorkspace,
    handleCreateTask,
    handleBackFromSettings,
  };
}
