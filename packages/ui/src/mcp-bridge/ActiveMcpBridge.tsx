// The window-side answers of the MCP bridge (specs/mcp-server-mode.md), split from McpBridgeHost.tsx
// for file size: answers Main's requests from what this window holds.
import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  mcpBridgeError,
  mcpBridgeParamsSchemas,
  mcpBridgeShortcutMatchOriginParamsSchema,
  mcpBridgeWindowTaskOpenParamsSchema,
  type IdeContext,
  type McpBridgeError,
  type McpBridgeWindowRequest,
} from "@orvlet/shared";
import type { AgentManagerEntry } from "@/agent-manager/agentManagerModel.js";
import {
  useAgentManagerData,
  useAgentManagerProjects,
} from "@/agent-manager/useAgentManagerData.js";
import { useProviderSettingsView } from "@/hooks/useProviderSettingsView.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { resolveProviderSettingsFormProviders } from "@/lib/providerSettingsFormProjection.js";
import { logger } from "@/logger.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import {
  createMcpBridgeKnowledgeSearch,
  getMcpBridgeKnowledgeSearch,
  registerMcpBridgeKnowledgeSearch,
} from "@/mcp-bridge/mcpBridgeKnowledge.js";
import {
  answerMcpBridgeTaskRows,
  buildMcpBridgeModels,
  buildMcpBridgeTasks,
  buildMcpBridgeWorkspaces,
  findIdeContextProject,
  findMcpBridgeProject,
} from "@/mcp-bridge/mcpBridgeProjection.js";
import { McpBridgeTaskRequest } from "@/mcp-bridge/McpBridgeTaskRequest.js";
import { McpBridgeTaskOpen } from "@/mcp-bridge/McpBridgeTaskOpen.js";
import { McpBridgeOriginMatch } from "@/mcp-bridge/McpBridgeOriginMatch.js";
import { answerShortcutNewTask } from "@/mcp-bridge/mcpBridgeShortcutNewTask.js";
import { isControlMethod, McpBridgeControlRequest } from "@/mcp-bridge/McpBridgeTaskControl.js";
import { McpBridgeReadReceipt } from "@/mcp-bridge/McpBridgeReadReceipt.js";
import { McpBridgeUsage } from "@/mcp-bridge/McpBridgeUsage.js";
import { answerGitOpen } from "@/mcp-bridge/mcpBridgeGitOpen.js";
import { createWorktreeForBridge } from "@/mcp-bridge/mcpBridgeWorktree.js";
import { isProjectBridgeMethod, McpBridgeProjectRequest } from "@/mcp-bridge/McpBridgeProjectRequest.js";
import { isIssueBridgeWindowMethod, McpBridgeIssueRequest } from "@/mcp-bridge/McpBridgeIssueRequest.js";
import { isMcpBridgePrCiMethod, McpBridgePrCiRequest } from "@/mcp-bridge/McpBridgePrCiRequest.js";
import { isOrchestratorBridgeWindowMethod, McpBridgeOrchestratorRequest } from "@/mcp-bridge/McpBridgeOrchestratorRequest.js";
import { isDeviceBridgeWindowMethod, McpBridgeDeviceRequest } from "@/mcp-bridge/McpBridgeDeviceRequest.js";
import { isMcpBridgeThemeMethod } from "@orvlet/shared/mcp-bridge";
import { McpBridgeThemeRequest } from "@/mcp-bridge/McpBridgeThemeRequest.js";
import { renderBridgeSecretRequest } from "@/mcp-bridge/McpBridgeSecretRequest.js";
import {
  applyIdeContextClear,
  applyIdeContextPublish,
} from "@/mcp-bridge/ideContextStore.js";
import type { RemoteFormat } from "@/remote-control/remoteControlProjection.js";


const SNAPSHOT_TIMEOUT_MS = 15_000;

export type Respond = (
  outcome: { ok: true; result: unknown } | { ok: false; error: McpBridgeError },
) => void;

export function ActiveMcpBridge({
  requests,
  onDone,
  bridgeActive,
}: {
  requests: readonly McpBridgeWindowRequest[];
  onDone: (request: McpBridgeWindowRequest, outcome: Parameters<Respond>[0]) => void;
  /** False while only Shortcuts requests are being answered (the MCP bridge is off). */
  bridgeActive: boolean;
}) {
  const { intl } = useOrvletIntl();
  const format = useMemo<RemoteFormat>(
    () => (descriptor, values) => intl.formatMessage(descriptor, values),
    [intl],
  );
  const projects = useAgentManagerProjects(
    intl.formatMessage({ id: "workspaceSidebar.conversationsSection" }),
  );
  const { groups } = useAgentManagerData(projects);
  const untitled = intl.formatMessage({ id: "agentManager.untitled" });
  const providerSettings = useProviderSettingsView();
  const entries = useMemo(() => {
    const byTask = new Map<string, AgentManagerEntry>();
    for (const group of groups)
      for (const entry of group.entries)
        if (!byTask.has(entry.taskId)) byTask.set(entry.taskId, entry);
    return byTask;
  }, [groups]);
  const answered = useRef(new Set<string>());
  // A start or message that carries IDE context only matches a local project or task (specs/ide-companion.md).
  const startProject = useCallback(
    (params: { workspace: string; context?: IdeContext }) =>
      params.context
        ? findIdeContextProject(projects, params.workspace)
        : findMcpBridgeProject(projects, params.workspace),
    [projects],
  );
  const sendEntry = useCallback(
    (params: { taskId: string; context?: IdeContext }) => {
      const entry = entries.get(params.taskId);
      return entry && params.context && entry.remoteSessionId ? undefined : entry;
    },
    [entries],
  );

  // Knowledge collections answer `knowledge.search` while the bridge is active: global ones plus
  // those of this window's projects on the local Host (specs/mcp-server-mode.md, "Bridge methods").
  // Always the Local Host's service: an active remote tab must never answer with its host's data.
  const knowledgeService = useOptionalBaseWorkspaceServices()?.knowledgeService ?? null;
  const baseServices = useOptionalBaseWorkspaceServices();
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  useEffect(() => {
    if (!knowledgeService || !bridgeActive) return undefined;
    return registerMcpBridgeKnowledgeSearch(
      createMcpBridgeKnowledgeSearch(knowledgeService, () => projectsRef.current),
    );
  }, [bridgeActive, knowledgeService]);

  // Requests answered from what the window already holds.
  useEffect(() => {
    for (const request of requests) {
      if (answered.current.has(request.requestId)) continue;
      const done = (outcome: Parameters<Respond>[0]) => {
        answered.current.add(request.requestId);
        onDone(request, outcome);
      };
      switch (request.method) {
        case "capabilities":
          done({ ok: true, result: { knowledgeSearch: getMcpBridgeKnowledgeSearch() !== null } });
          break;
        case "workspaces.list":
          done({ ok: true, result: { workspaces: buildMcpBridgeWorkspaces(projects) } });
          break;
        case "tasks.list":
        case "tasks.search":
          // Row 3176: what this window lists; search matches title, project or worktree branch.
          done(answerMcpBridgeTaskRows(request, groups, untitled));
          break;
        case "models.list": {
          if (providerSettings.state.status !== "ready") {
            done({
              ok: false,
              error: mcpBridgeError("unavailable", "The model settings are still loading."),
            });
            break;
          }
          const providers = resolveProviderSettingsFormProviders({
            view: providerSettings.state.view,
          });
          done({ ok: true, result: { models: buildMcpBridgeModels(providers) } });
          break;
        }
        case "usage.read": {
          // McpBridgeUsage below reads the snapshot and, for a named task, its agent's rate limits.
          const params = mcpBridgeParamsSchemas["usage.read"].safeParse(request.params);
          if (!params.success)
            done({ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") });
          else if (params.data.taskId && !entries.has(params.data.taskId))
            done({
              ok: false,
              error: mcpBridgeError("not_found", "No open Orvlet window has this task."),
            });
          break;
        }
        case "knowledge.search": {
          const search = getMcpBridgeKnowledgeSearch();
          const params = mcpBridgeParamsSchemas["knowledge.search"].safeParse(request.params);
          if (!search || !params.success) {
            done({
              ok: false,
              error: mcpBridgeError(
                "unavailable",
                "Knowledge search is not available in this Orvlet.",
              ),
            });
            break;
          }
          answered.current.add(request.requestId);
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), SNAPSHOT_TIMEOUT_MS);
          void search(params.data.query, params.data.limit, controller.signal)
            .then((results) =>
              onDone(request, {
                ok: true,
                result: { results: results.slice(0, params.data.limit) },
              }),
            )
            .catch((error: unknown) => {
              logger.warn("[mcp-bridge] knowledge search failed", { error });
              onDone(request, {
                ok: false,
                error: mcpBridgeError("unavailable", "Knowledge search failed."),
              });
            })
            .finally(() => clearTimeout(timer));
          break;
        }
        case "tasks.read": {
          const params = mcpBridgeParamsSchemas["tasks.read"].safeParse(request.params);
          if (!params.success)
            done({ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") });
          else if (!entries.has(params.data.taskId))
            done({
              ok: false,
              error: mcpBridgeError("not_found", "No open Orvlet window has this task."),
            });
          break;
        }
        case "tasks.readReceipt":
        case "tasks.setReadReceipt": {
          // The worker below asks the task's own Host; here only the request and the task are checked.
          const params = mcpBridgeParamsSchemas[request.method].safeParse(request.params);
          if (!params.success)
            done({ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") });
          else if (!entries.has(params.data.taskId))
            done({
              ok: false,
              error: mcpBridgeError("not_found", "No open Orvlet window has this task."),
            });
          break;
        }
        case "tasks.diff": {
          const params = mcpBridgeParamsSchemas["tasks.diff"].safeParse(request.params);
          if (!params.success)
            done({ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") });
          else if (
            !findIdeContextProject(projects, params.data.workspace) ||
            !buildMcpBridgeTasks(groups, untitled, params.data.workspace).some(
              (task) => task.taskId === params.data.taskId && !task.remote,
            )
          )
            done({ ok: false, error: mcpBridgeError("not_found", "No local task has a diff in this project.") });
          break;
        }
        case "worktrees.create":
          createWorktreeForBridge({
            request,
            projects,
            services: baseServices,
            claim: () => answered.current.add(request.requestId),
            done: (outcome) => onDone(request, outcome),
          });
          break;
        case "tasks.start": {
          const params = mcpBridgeParamsSchemas["tasks.start"].safeParse(request.params);
          if (!params.success)
            done({ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") });
          else if (!startProject(params.data))
            done({
              ok: false,
              error: mcpBridgeError("not_found", "Open this project in Orvlet first."),
            });
          break;
        }
        case "tasks.send": {
          const params = mcpBridgeParamsSchemas["tasks.send"].safeParse(request.params);
          if (!params.success)
            done({ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") });
          else if (!sendEntry(params.data))
            done({
              ok: false,
              error: mcpBridgeError("not_found", "No open Orvlet window has this task."),
            });
          break;
        }
        case "tasks.open": {
          // Main opens the task in the window that answers (specs/ide-companion.md).
          const params = mcpBridgeWindowTaskOpenParamsSchema.safeParse(request.params);
          if (!params.success)
            done({ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") });
          else if (params.data.workspace !== undefined) {
            if (!findMcpBridgeProject(projects, params.data.workspace))
              done({
                ok: false,
                error: mcpBridgeError("not_found", "Open this workspace in Orvlet first."),
              });
          } else if (!entries.has(params.data.taskId))
            done({
              ok: false,
              error: mcpBridgeError("not_found", "No open Orvlet window has this task."),
            });
          else done({ ok: true, result: { opened: true } });
          break;
        }
        case "shortcuts.matchOrigin": {
          // Answered by McpBridgeOriginMatch below (it reads each project's remotes).
          if (!mcpBridgeShortcutMatchOriginParamsSchema.safeParse(request.params).success)
            done({ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") });
          break;
        }
        case "shortcuts.newTask": done(answerShortcutNewTask(request.params, projects)); break;
        case "context.publish": {
          const params = mcpBridgeParamsSchemas["context.publish"].safeParse(request.params);
          if (!params.success)
            done({ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") });
          else if (!findIdeContextProject(projects, params.data.workspace))
            done({
              ok: false,
              error: mcpBridgeError("not_found", "Open this folder as a project in Orvlet first."),
            });
          else {
            applyIdeContextPublish(params.data);
            done({ ok: true, result: { delivered: true } });
          }
          break;
        }
        case "git.open": done(answerGitOpen(request.params, projects)); break;
        case "context.clear": {
          const params = mcpBridgeParamsSchemas["context.clear"].safeParse(request.params);
          if (!params.success)
            done({ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") });
          else done({ ok: true, result: { cleared: applyIdeContextClear(params.data) } });
          break;
        }
      }
    }
  }, [
    baseServices,
    entries,
    groups,
    onDone,
    projects,
    providerSettings.state,
    requests,
    sendEntry,
    startProject,
    untitled,
  ]);

  return (
    <>
      {requests.map((request) => {
        if (answered.current.has(request.requestId)) return null;
        const respond: Respond = (outcome) => {
          if (answered.current.has(request.requestId)) return;
          answered.current.add(request.requestId);
          onDone(request, outcome);
        };
        if (isMcpBridgeThemeMethod(request.method)) {
          return <McpBridgeThemeRequest key={request.requestId} request={request} respond={respond} />;
        }
        // Project registry and theme changes (specs/project-theme-cli.md); the component answers once it has changed them.
        if (isProjectBridgeMethod(request.method)) {
          return <McpBridgeProjectRequest key={request.requestId} request={request} projects={projects} groups={groups} respond={respond} />;
        }
        if (isIssueBridgeWindowMethod(request.method)) {
          return <McpBridgeIssueRequest key={request.requestId} request={request} projects={projects} entries={entries} respond={respond} />;
        }
        if (isMcpBridgePrCiMethod(request.method)) {
          return <McpBridgePrCiRequest key={request.requestId} request={request} projects={projects} entries={entries} groups={groups} respond={respond} />;
        }
        if (isOrchestratorBridgeWindowMethod(request.method)) {
          return <McpBridgeOrchestratorRequest key={request.requestId} request={request} entries={entries} respond={respond} />;
        }
        if (isDeviceBridgeWindowMethod(request.method)) {
          return <McpBridgeDeviceRequest key={request.requestId} request={request} projects={projects} entries={entries} respond={respond} />;
        }
        if (request.method === "shortcuts.matchOrigin") {
          const params = mcpBridgeShortcutMatchOriginParamsSchema.safeParse(request.params);
          return params.success ? (
            <McpBridgeOriginMatch key={request.requestId} origin={params.data.origin} projects={projects} respond={respond} />
          ) : null;
        }
        if (request.method === "tasks.open") {
          const params = mcpBridgeWindowTaskOpenParamsSchema.safeParse(request.params);
          const project = params.success && params.data.workspace !== undefined ? findMcpBridgeProject(projects, params.data.workspace) : undefined;
          return params.success && project ? (
            <McpBridgeTaskOpen key={request.requestId} taskId={params.data.taskId} {...(params.data.artifact ? { artifact: params.data.artifact } : {})} project={project} expiresAt={request.expiresAt} respond={respond} />
          ) : null;
        }
        if (request.method === "usage.read") {
          const params = mcpBridgeParamsSchemas["usage.read"].safeParse(request.params);
          if (!params.success) return null;
          const entry = params.data.taskId ? entries.get(params.data.taskId) : undefined;
          if (params.data.taskId && !entry) return null;
          return <McpBridgeUsage key={request.requestId} range={params.data.range} {...(entry ? { entry } : {})} respond={respond} />;
        }
        // `request_secret` (row 3127, specs/agent-secret-requests.md): the masked private card; the
        // answer is stored through this window's own Host and only the reference/path/note responds.
        if (request.method === "secrets.request") return renderBridgeSecretRequest(request, projects, respond);
        if (isControlMethod(request.method)) return <McpBridgeControlRequest key={request.requestId} request={request} entries={entries} projects={projects} taskEntries={groups.flatMap((group) => group.entries)} respond={respond} />;
        if (request.method === "tasks.readReceipt" || request.method === "tasks.setReadReceipt") {
          const params = mcpBridgeParamsSchemas[request.method].safeParse(request.params);
          const entry = params.success ? entries.get(params.data.taskId) : undefined;
          return entry ? <McpBridgeReadReceipt key={request.requestId} request={request} entry={entry} respond={respond} /> : null;
        }
        if (request.method === "tasks.read" || request.method === "tasks.diff" || request.method === "tasks.send" || request.method === "tasks.start") {
          return (
            <McpBridgeTaskRequest key={request.requestId} request={request} entries={entries} groups={groups} projects={projects} untitled={untitled} format={format} startProject={startProject} sendEntry={sendEntry} respond={respond} />
          );
        }
        return null;
      })}
    </>
  );
}

