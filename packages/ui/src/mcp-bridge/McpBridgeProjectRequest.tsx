// Answers `projects.*` and `theme.*` (specs/project-theme-cli.md): the window owns the project tabs,
// the display names and the appearance setting, so it makes the change with the same stores and
// settings call the app's own controls use. Nothing here touches a folder's files or task history.
import { useEffect, useRef } from "react";
import { mcpBridgeError, mcpBridgeParamsSchemas, type McpBridgeError, type McpBridgeWindowRequest } from "@orvlet/shared";
import { normalizeAppearancePreferences, stripThemeNotices } from "@orvlet/shared/appearance-preferences";
import {
  isLiveAgentManagerStatus,
  type AgentManagerGroup,
  type AgentManagerProjectInput,
} from "@/agent-manager/agentManagerModel.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useProjectDisplayNames } from "@/hooks/useProjectDisplayNames.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { applyAppearancePreferences, storeAppearancePreferences } from "@/lib/appearancePreferences.js";
import { invalidateTaskQueryCacheByScopes } from "@/store/taskQueryCacheStore.js";
import { requestOpenProjectNewTask } from "@/lib/projectNewTaskEvents.js";
import { releaseWorkspaceRuntimeAfterProjectRemoval } from "@/lib/workspaceRuntimeRelease.js";
import { logger } from "@/logger.js";
import { cloneProjectThroughWindow } from "@/mcp-bridge/mcpBridgeProjectClone.js";
import { answerTaskFolderBridgeRequest } from "@/mcp-bridge/mcpBridgeTaskFolders.js";
import { findMcpBridgeProject, workspaceKeyOf } from "@/mcp-bridge/mcpBridgeProjection.js";
import { themeAfterClear, themeAfterSet, themeRead, themeState } from "@/mcp-bridge/mcpBridgeThemeAnswers.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";

type Outcome = { ok: true; result: unknown } | { ok: false; error: McpBridgeError };

const failure = (code: Parameters<typeof mcpBridgeError>[0], message: string): Outcome => ({
  ok: false,
  error: mcpBridgeError(code, message),
});

export function isProjectBridgeMethod(method: string): boolean {
  return method.startsWith("projects.") || method.startsWith("taskFolders.") || method === "theme.read" || method === "theme.set" || method === "theme.clear";
}

export function McpBridgeProjectRequest({
  request,
  projects,
  groups,
  respond,
}: {
  request: McpBridgeWindowRequest;
  projects: readonly AgentManagerProjectInput[];
  groups: readonly AgentManagerGroup[];
  respond(outcome: Outcome): void;
}) {
  const tabs = useTabStoreApi();
  const { settings, update } = useSettings();
  const { names, setProjectDisplayName } = useProjectDisplayNames();
  const baseServices = useBaseWorkspaceServices();
  const latest = useRef({ projects, groups, settings, update, names, setProjectDisplayName, baseServices, respond });
  latest.current = { projects, groups, settings, update, names, setProjectDisplayName, baseServices, respond };
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    // Theme requests wait for the settings snapshot; project requests run at once.
    if (request.method.startsWith("theme.") && !latest.current.settings) return;
    started.current = true;
    void run(request, latest.current, tabs).then(
      (outcome) => latest.current.respond(outcome),
      (error: unknown) => {
        logger.warn("[mcp-bridge] project request failed", error);
        latest.current.respond(failure("internal", "Orvlet could not make that change."));
      },
    );
  }, [request, tabs, settings]);

  return null;
}

type Context = {
  projects: readonly AgentManagerProjectInput[];
  groups: readonly AgentManagerGroup[];
  settings: ReturnType<typeof useSettings>["settings"];
  update: ReturnType<typeof useSettings>["update"];
  setProjectDisplayName: ReturnType<typeof useProjectDisplayNames>["setProjectDisplayName"];
  baseServices: ReturnType<typeof useBaseWorkspaceServices>;
};

async function run(
  request: McpBridgeWindowRequest,
  context: Context,
  tabs: ReturnType<typeof useTabStoreApi>,
): Promise<Outcome> {
  const { projects } = context;
  switch (request.method) {
    case "projects.add": {
      const params = mcpBridgeParamsSchemas["projects.add"].safeParse(request.params);
      if (!params.success) return failure("invalid_params", "Invalid parameters.");
      const existing = projects.find((project) => !project.endpointKey && workspaceKeyOf(project) === params.data.path);
      if (existing) return { ok: true, result: { workspace: params.data.path, name: existing.label, added: false } };
      tabs.getState().ensureWorkspaceTab(params.data.path);
      const name = params.data.path.split("/").filter(Boolean).pop() ?? params.data.path;
      return { ok: true, result: { workspace: params.data.path, name, added: true } };
    }
    case "projects.clone": {
      const params = mcpBridgeParamsSchemas["projects.clone"].safeParse(request.params);
      if (!params.success) return failure("invalid_params", "Invalid parameters.");
      const outcome = await cloneProjectThroughWindow(params.data, {
        gitService: context.baseServices.gitService,
        addProject: (path) => void tabs.getState().ensureWorkspaceTab(path),
      });
      return outcome.ok ? { ok: true, result: outcome.result } : failure(outcome.code, outcome.message);
    }
    case "projects.rename": {
      const params = mcpBridgeParamsSchemas["projects.rename"].safeParse(request.params);
      if (!params.success) return failure("invalid_params", "Invalid parameters.");
      const project = findMcpBridgeProject(projects.filter((item) => !item.isNoProject), params.data.workspace);
      if (!project) return failure("not_found", "No open project has this id.");
      const folderLabel = project.workspacePath.split("/").filter(Boolean).pop() ?? project.workspacePath;
      await context.setProjectDisplayName(project, params.data.name, folderLabel);
      return { ok: true, result: { workspace: params.data.workspace, name: params.data.name || folderLabel } };
    }
    case "projects.remove": {
      const params = mcpBridgeParamsSchemas["projects.remove"].safeParse(request.params);
      if (!params.success) return failure("invalid_params", "Invalid parameters.");
      const project = findMcpBridgeProject(projects.filter((item) => !item.isNoProject), params.data.workspace);
      if (!project) return failure("not_found", "No open project has this id.");
      if (project.endpointKey) return failure("refused", "Remote projects are removed from the sidebar, not from the command line.");
      const running = context.groups.some((group) =>
        group.entries.some((entry) => workspaceKeyOf(entry) === params.data.workspace && isLiveAgentManagerStatus(entry.status)),
      );
      if (running) return failure("busy", "A task in this project is still running. Stop it, then remove the project.");
      const tab = tabs
        .getState()
        .tabs.filter(isWorkspaceTab)
        .find((candidate) => !candidate.remoteSessionId && workspaceKeyOf(candidate) === params.data.workspace);
      if (!tab) return failure("not_found", "No open project has this id.");
      tabs.getState().closeTab(tab.id);
      releaseWorkspaceRuntimeAfterProjectRemoval({ tab, orvletTaskService: context.baseServices.orvletTaskService });
      // Only the open-project entry and caches go: saved task history stays (the sidebar's own removal does the same).
      invalidateTaskQueryCacheByScopes([
        { workspacePath: tab.workspacePath, ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}) },
      ]);
      return { ok: true, result: { workspace: params.data.workspace, removed: true } };
    }
    case "projects.open": {
      const params = mcpBridgeParamsSchemas["projects.open"].safeParse(request.params);
      if (!params.success || !params.data.workspace) return failure("invalid_params", "Invalid parameters.");
      const project = findMcpBridgeProject(projects.filter((item) => !item.isNoProject), params.data.workspace);
      if (!project) return failure("not_found", "No open project has this id.");
      const options = {
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
        ...(project.endpointKey ? { remoteSessionId: project.endpointKey } : {}),
      };
      if (!tabs.getState().activateTabByPath(project.workspacePath, options))
        return failure("not_found", "No open project has this id.");
      if (params.data.newTask && !project.endpointKey && !project.workspaceIdentity?.trim())
        requestOpenProjectNewTask({ workspacePath: project.workspacePath });
      return { ok: true, result: { workspace: params.data.workspace, opened: true } };
    }
    case "theme.read":
      return { ok: true, result: themeRead(normalizeAppearancePreferences(context.settings?.appearancePreferences)) };
    case "theme.set":
    case "theme.clear": {
      let next;
      if (request.method === "theme.set") {
        const params = mcpBridgeParamsSchemas["theme.set"].safeParse(request.params);
        if (!params.success) return failure("invalid_params", "Invalid parameters.");
        next = themeAfterSet(context.settings?.appearancePreferences, params.data);
      } else next = themeAfterClear(context.settings?.appearancePreferences);
      const previous = normalizeAppearancePreferences(context.settings?.appearancePreferences);
      const stored = stripThemeNotices(next);
      storeAppearancePreferences(stored);
      applyAppearancePreferences(stored);
      try {
        await context.update({ appearancePreferences: stored });
      } catch (error) {
        // A failed write must not leave the install half-applied: put back what was saved.
        logger.warn("[mcp-bridge] theme save failed; rolled back", error);
        const restored = stripThemeNotices(previous);
        storeAppearancePreferences(restored);
        applyAppearancePreferences(restored);
        return failure("internal", "Orvlet could not save the theme setting. Nothing was changed.");
      }
      return { ok: true, result: themeState(stored) };
    }
    case "taskFolders.list":
    case "taskFolders.create":
    case "taskFolders.attach":
    case "taskFolders.restore":
    case "taskFolders.rewind":
      return await answerTaskFolderBridgeRequest(request, projects, context.baseServices);
    default:
      return failure("invalid_request", "Unsupported request.");
  }
}
