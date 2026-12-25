// Answers the `taskFolders.*` bridge methods (specs/multi-folder-projects.md, "CLI and MCP command
// contracts"): the window resolves the open project and asks the Host that owns it, through the same
// validated task-folder access the Git pane uses. Main already asked the user for an agent's write.
import { mcpBridgeError, mcpBridgeParamsSchemas, type McpBridgeError, type McpBridgeWindowRequest } from "@orvlet/shared";
import { parseRemoteWorkspaceIdentity } from "@orvlet/shared/remote-workspace-identity";
import type { IServiceAccessor } from "@orvlet/services";
import type { TaskFolderManifest } from "@orvlet/shared/task-folders";
import type { AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import { findMcpBridgeProject } from "@/mcp-bridge/mcpBridgeProjection.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";

type Outcome = { ok: true; result: unknown } | { ok: false; error: McpBridgeError };
const failure = (code: Parameters<typeof mcpBridgeError>[0], message: string): Outcome => ({ ok: false, error: mcpBridgeError(code, message) });

const summary = (manifest: TaskFolderManifest) => ({
  taskId: manifest.taskId,
  branch: manifest.branch,
  rootPath: manifest.rootPath,
  repositories: manifest.repositories.map((member) => ({ name: member.name, repositoryPath: member.repositoryPath, worktreePath: member.worktreePath })),
});

export async function answerTaskFolderBridgeRequest(
  request: McpBridgeWindowRequest,
  projects: readonly AgentManagerProjectInput[],
  baseServices: IServiceAccessor,
): Promise<Outcome> {
  const method = request.method as "taskFolders.list" | "taskFolders.create" | "taskFolders.attach" | "taskFolders.restore" | "taskFolders.rewind";
  if (request.expiresAt !== undefined && request.expiresAt <= Date.now()) return failure("unavailable", "This task-folder request expired.");
  const params = mcpBridgeParamsSchemas[method].safeParse(request.params);
  if (!params.success) return failure("invalid_params", "Invalid parameters.");
  const project = findMcpBridgeProject(projects.filter((item) => !item.isNoProject), params.data.workspace);
  if (!project) return failure("not_found", "No open project has this id.");
  // A remote project is answered by its remote Host; never by the local Host for a matching path.
  const identity = project.workspaceIdentity?.trim();
  const remote = identity ? parseRemoteWorkspaceIdentity(identity) : null;
  const sessions = useRemoteWorkspaceSessionStore.getState();
  if (project.endpointKey || (identity && identity !== project.workspacePath)) {
    if (!project.endpointKey || !identity || remote?.workspacePath !== project.workspacePath ||
      sessions.sessionIdByWorkspaceIdentity[identity] !== project.endpointKey) {
      return failure("unavailable", "Reconnect this remote project before using its task folders.");
    }
  }
  const services = project.endpointKey ? sessions.sessionsById[project.endpointKey]?.services : baseServices;
  const system = services?.systemService;
  if (!system?.getTaskFolders || !system.createTaskFolder) return failure("unavailable", "The Host of this project does not offer task folders.");
  const target = { workspacePath: project.workspacePath, ...(project.workspaceIdentity?.trim() ? { workspaceIdentity: project.workspaceIdentity.trim() } : {}) };
  if (method === "taskFolders.list") {
    const { discover } = mcpBridgeParamsSchemas["taskFolders.list"].parse(params.data);
    const view = await system.getTaskFolders(target);
    if (view.projectKey !== params.data.workspace) return failure("unavailable", "The project changed while reading its task folders.");
    const file = discover?.codeWorkspaceFile;
    if (file && view.suggestionErrors.some((item) => item.file === file)) {
      return failure("invalid_params", "The Host could not parse this workspace file.");
    }
    return {
      ok: true,
      result: {
        workspace: params.data.workspace,
        projectKey: view.projectKey,
        trackedFolders: view.choices.map((choice) => choice.path),
        trackedRepositories: view.trackedRepositories.map((repo) => ({ path: repo.path, name: repo.name })),
        taskFolders: view.taskFolders.map((entry) => summary(entry.manifest)),
        ...(discover ? { discovery: {
          repositories: view.discovered,
          suggestions: file ? view.suggestions.filter((item) => item.sourceWorkspaceFile === file) : [],
        } } : {}),
      },
    };
  }
  const { workspace, ...withApproval } = params.data;
  const { viaAgent: _viaAgent, ...fields } = withApproval as typeof withApproval & { viaAgent?: boolean };
  try {
    if (method === "taskFolders.create") {
      const manifest = await system.createTaskFolder({ ...target, ...(fields as Omit<typeof fields, "taskId"> & { taskId: string; branch: string }) });
      return { ok: true, result: { workspace, taskFolder: summary(manifest), ...(manifest.layout ? { layout: manifest.layout.message } : {}) } };
    }
    if (method === "taskFolders.attach") {
      if (!system.attachTaskFolderRepository) return failure("unavailable", "The Host of this project does not offer task folders.");
      const manifest = await system.attachTaskFolderRepository({ ...target, ...(fields as { taskId: string; repositoryPath: string }) });
      return { ok: true, result: { workspace, taskFolder: summary(manifest) } };
    }
    if (method === "taskFolders.rewind") {
      if (!system.rewindTaskFolder) return failure("unavailable", "The Host of this project does not offer task folders.");
      return { ok: true, result: { workspace, rewind: await system.rewindTaskFolder({ ...target, ...(fields as { taskId: string }) }) } };
    }
    if (!system.restoreTaskFolder) return failure("unavailable", "The Host of this project does not offer task folders.");
    const taskId = (fields as { taskId: string }).taskId;
    const restored = await system.restoreTaskFolder({ ...target, taskId });
    return { ok: true, result: { workspace, taskFolder: summary(restored.manifest) } };
  } catch (error) {
    return failure("invalid_params", (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, ""));
  }
}
