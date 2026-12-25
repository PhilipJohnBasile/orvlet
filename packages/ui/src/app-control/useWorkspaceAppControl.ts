import { useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";
import { moveTaskToOpenWorkspace } from "@/app-control/taskWorkspaceMove.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { acquireWorkspaceConnection } from "@/v4/workspaceConnectionRegistry.js";
import { readTaskPendingContents } from "@/v4/taskPendingRead.js";
import { runTaskQueueControl } from "@/v4/taskQueueControl.js";
import { mcpBridgeTaskQueueResultSchema } from "@orvlet/shared/mcp-bridge";
// Binds the agent's app control commands (specs/app-control-tools.md) to the workspace App's own
// handlers and stores. Every change goes through an existing path: the panel hooks, task selection,
// the theme, font size and notification stores, the sidebar arrangement store and Split View's
// window commands.
import { useWorktreeProjectStore } from "@/git-action-menu/worktreeProjectStore.js";
import {
  appControlThemeToStoreTheme,
  storeThemeToAppControlTheme,
  type AppControlSettingKey,
  type AppControlSettings,
  type ShortcutCommandId,
} from "@orvlet/shared";
import { useEffect, useRef } from "react";
import { useDelegationWake } from "@/app-control/useDelegationWake.js";
import type { IOrvletTaskService } from "@orvlet/services";
import type { AppControlApplyResult, AppControlWindowHost } from "@/app-control/appControlCommands.js";
import { createAppControlPlatformActions } from "@/app-control/appControlPlatformActions.js";
import {
  addAppControlSurfaceListener,
  dispatchAppControlShortcut,
  requestAppControlSurface,
} from "@/app-control/appControlRequests.js";
import { useAppControlCommands } from "@/app-control/useAppControlCommands.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { readLastSelectedEditorId } from "@/lib/editorPreference.js";
import { getPathLeaf } from "@/lib/path.js";
import { useSidebarTaskArrangementStore } from "@/sidebar-tasks/taskArrangement.js";
import { useOrvletStore } from "@/store/StoreProvider.js";

const SPLIT_COMMANDS: Record<"right" | "down" | "close" | "focus_next" | "focus_previous", ShortcutCommandId> = {
  right: "splitNewSessionRight",
  down: "splitNewSessionBelow",
  close: "closeSplitPane",
  focus_next: "focusNextSplitPane",
  focus_previous: "focusPreviousSplitPane",
};

/** The project name to delegate under: the parent project's folder name when this workspace is a managed worktree. */
function delegateProjectName(workspacePath: string, fallback: string): string {
  const parent = useWorktreeProjectStore.getState().infoByPath[workspacePath]?.parentWorkspacePath;
  return parent ? (parent.split("/").filter(Boolean).pop() ?? fallback) : fallback;
}

export interface WorkspaceAppControlParams {
  taskService: Pick<IOrvletTaskService, "onDynamicWorkspaceEvent" | "completeAppControlCommand" | "sendPrompt" | "resumeTask"> | null | undefined;
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  activeTaskId: string | null | undefined;
  isDesktop: boolean;
  supportsEmbeddedBrowser: boolean;
  isSidebarVisible: boolean;
  readOnlyReason?: string;
  runVisible: (run: () => void) => void;
  selectTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
  openDiff: () => void;
  openTerminal: () => void;
  openBrowser: () => void;
  openCodeViewer: (source: CodeViewerSource) => void;
  openFeedbackReport: (draft: { title: string; body: string }) => void;
  installMcpPreset: (name: string) => Promise<AppControlApplyResult>;
  toggleSidebar: () => void;
}

export function useWorkspaceAppControl(params: WorkspaceAppControlParams): void {
  const theme = useOrvletStore((state) => state.theme);
  const setTheme = useOrvletStore((state) => state.setTheme);
  const uiFontSizePx = useOrvletStore((state) => state.uiFontSizePx);
  const setUiFontSizePx = useOrvletStore((state) => state.setUiFontSizePx);
  const notificationEnabled = useOrvletStore((state) => state.notificationEnabled);
  const setNotificationEnabled = useOrvletStore((state) => state.setNotificationEnabled);
  const notificationSoundEnabled = useOrvletStore((state) => state.notificationSoundEnabled);
  const setNotificationSoundEnabled = useOrvletStore((state) => state.setNotificationSoundEnabled);
  const workspaceKey = params.workspaceIdentity?.trim() || params.workspacePath;
  const platform = usePlatform();
  const projects = useAgentManagerProjects("No project");
  const resolution = useWorkspaceServicesResolution(params.workspacePath, params.workspaceRemoteSessionId, params.workspaceIdentity);
  const platformActions = createAppControlPlatformActions({
    platform,
    isRemoteWorkspace: Boolean(params.workspaceIdentity?.trim() || params.workspaceRemoteSessionId),
    preferredEditorId: () => readLastSelectedEditorId(),
  });

  const readSettings = (): AppControlSettings => ({
    theme: storeThemeToAppControlTheme(theme),
    font_size: uiFontSizePx,
    task_notifications: notificationEnabled,
    notification_sound: notificationSoundEnabled,
    sidebar_sort: useSidebarTaskArrangementStore.getState().sortMode,
  });

  const applySetting = (key: AppControlSettingKey, value: string | number | boolean): void => {
    switch (key) {
      case "theme":
        setTheme(appControlThemeToStoreTheme(value as "system" | "light" | "dim" | "dark"));
        return;
      case "font_size":
        setUiFontSizePx(Number(value));
        return;
      case "task_notifications":
        setNotificationEnabled(value === true);
        return;
      case "notification_sound":
        setNotificationSoundEnabled(value === true);
        return;
      case "sidebar_sort":
        useSidebarTaskArrangementStore.getState().setSortMode(value as "updated");
        return;
    }
  };

  const visible = (run: () => void) => params.runVisible(run);
  const queueControl = async (taskId: string, action: "list" | "drain", mode?: "send" | "discard"): Promise<AppControlApplyResult> => {
      if (!resolution.rpcReady) return { ok: false, message: "The task workspace is disconnected." };
      const connection = acquireWorkspaceConnection({ workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
        ...(resolution.remoteSessionId ? { remoteSessionId: resolution.remoteSessionId } : {}),
      }, resolution.services.orvletAgentService);
      connection.activateRemoteService();
      try {
        const outcome = await runTaskQueueControl({ layer: connection.layer, sendCommand: (command) => connection.transport.sendCommand(command) }, { taskId, action, ...(mode ? { mode } : {}) });
        return outcome.ok ? { ok: true, message: "Read the live composer queue.", taskQueue: mcpBridgeTaskQueueResultSchema.parse(outcome.result) }
          : { ok: false, message: outcome.error.message };
      } finally { connection.release(); }
    };
  const host: AppControlWindowHost = {
    moveTask: async (taskId, workspace) => {
      if (!resolution.rpcReady) return { ok: false, message: "The task workspace is disconnected." };
      const taskWorkspace = await moveTaskToOpenWorkspace(resolution.services.orvletTaskService,
        { workspacePath: params.workspacePath, workspaceIdentity: params.workspaceIdentity, remoteSessionId: resolution.remoteSessionId ?? undefined }, taskId, workspace, projects);
      return { ok: true, message: `Moved task ${taskId} to ${taskWorkspace.workspaceIdentity?.trim() || taskWorkspace.workspacePath}.`, taskWorkspace };
    },
    readTaskPending: async (taskId) => {
      if (!resolution.rpcReady) return { ok: false, message: "The task workspace is disconnected." };
      const connection = acquireWorkspaceConnection({ workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
        ...(resolution.remoteSessionId ? { remoteSessionId: resolution.remoteSessionId } : {}),
      }, resolution.services.orvletAgentService);
      connection.activateRemoteService();
      try { return { ok: true, message: "Read pending request contents.", taskPending: await readTaskPendingContents(connection.layer, taskId) }; }
      finally { connection.release(); }
    },
    readTaskQueue: (taskId) => queueControl(taskId, "list"),
    drainTaskQueue: (taskId, mode) => queueControl(taskId, "drain", mode),
    ...(params.readOnlyReason ? { readOnlyReason: params.readOnlyReason } : {}),
    selectTask: (taskId) =>
      visible(() => params.selectTask(params.workspacePath, taskId, params.workspaceIdentity)),
    openDiff: () => visible(params.openDiff),
    openTerminal: () => visible(params.openTerminal),
    openBrowser: () => {
      if (!params.supportsEmbeddedBrowser) return false;
      visible(params.openBrowser);
      return true;
    },
    openLatestPlan: () =>
      params.activeTaskId ? requestAppControlSurface({ kind: "plan", taskId: params.activeTaskId }) : false,
    openFileTree: () => requestAppControlSurface({ kind: "files", workspaceKey }),
    openFile: (path, line) =>
      visible(() =>
        params.openCodeViewer({
          type: "file",
          title: getPathLeaf(path),
          path,
          workspacePath: params.workspacePath,
          ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
          ...(params.workspaceRemoteSessionId ? { workspaceRemoteSessionId: params.workspaceRemoteSessionId } : {}),
          ...(line ? { line, lineRequestId: `${Date.now()}` } : {}),
        }),
      ),
    isSidebarVisible: () => params.isSidebarVisible,
    toggleSidebar: () => visible(params.toggleSidebar),
    setSidebarView: (view) => params.isSidebarVisible && requestAppControlSurface({ kind: "sidebar-view", view }),
    setSidebarNeedsAttention: (on) => useSidebarTaskArrangementStore.getState().setAttentionOnly(on),
    runSplit: (action) => {
      // Split View exists in the desktop main window only (specs/desktop-windows.md).
      if (!params.isDesktop) return false;
      dispatchAppControlShortcut(SPLIT_COMMANDS[action]);
      return true;
    },
    focusWindow: () => {
      if (typeof window !== "undefined") window.focus();
    },
    readSettings,
    applySetting,
    openInEditor: (path, editor) => platformActions.openInEditor(path, editor),
    revealPath: (path) => platformActions.revealPath(path),
    installMcpPreset: params.installMcpPreset,
    delegateTask: async (request) => {
      const act = platform.peerEnvironmentsAct;
      const query = platform.peerEnvironmentsQuery;
      if (!act || !query) return { ok: false, message: "Environments are not available in this window." };
      const wanted = request.environment.trim().toLowerCase();
      try {
        const placement = await query({ type: "placement" });
        const rows = placement.type === "placement" ? placement.rows.filter((row) => row.environmentId !== "local") : [];
        const match = rows.filter((row) => row.environmentId.toLowerCase() === wanted || row.name.trim().toLowerCase() === wanted);
        if (match.length !== 1) {
          return { ok: false, message: match.length === 0 ? `No linked environment is named "${request.environment}". Linked: ${rows.map((row) => row.name).join(", ") || "none"}.` : `More than one environment is named "${request.environment}"; use its id.` };
        }
        await act({
          type: "delegate",
          environmentId: match[0]!.environmentId,
          ...(request.projectId ? { projectId: request.projectId } : {}),
          // A worktree project names its parent project: the other machine knows the repository, not this worktree folder.
          ...(request.projectName ? { projectName: delegateProjectName(params.workspacePath, request.projectName) } : {}),
          prompt: request.prompt,
          parentTaskId: request.parentTaskId,
        });
        return { ok: true, message: `Started on ${match[0]!.name}. It runs there as an ordinary thread; this task is woken with the result when it ends.` };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/u, "") : "Could not start the task on that environment." };
      }
    },
    openFeedbackReport: params.openFeedbackReport,
  };

  // Settings -> Repository wiki citations (specs/repo-wiki.md, "Citation jump-to-line"): the
  // surface asks this workspace's App to show the cited file in the editor at the cited line,
  // through the same visible-command and code viewer path as the agent's open_file command.
  const latest = useRef(params);
  useEffect(() => {
    latest.current = params;
  });
  useEffect(
    () =>
      addAppControlSurfaceListener("open-file", (request) => {
        const current = latest.current;
        if (request.workspaceKey !== workspaceKey || current.readOnlyReason) return false;
        current.runVisible(() =>
          current.openCodeViewer({
            type: "file",
            title: getPathLeaf(request.path),
            path: request.path,
            openMode: "edit",
            workspacePath: current.workspacePath,
            ...(current.workspaceIdentity ? { workspaceIdentity: current.workspaceIdentity } : {}),
            ...(current.workspaceRemoteSessionId
              ? { workspaceRemoteSessionId: current.workspaceRemoteSessionId }
              : {}),
            ...(request.line ? { line: request.line, lineRequestId: `${request.line}:${Date.now()}` } : {}),
          }),
        );
        return true;
      }),
    [workspaceKey],
  );

  useDelegationWake({
    taskService: params.taskService,
    workspacePath: params.workspacePath,
    ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
    ...(params.workspaceRemoteSessionId ? { workspaceRemoteSessionId: params.workspaceRemoteSessionId } : {}),
  });

  useAppControlCommands({
    taskService: params.taskService,
    workspacePath: params.workspacePath,
    ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
    host,
  });
}
