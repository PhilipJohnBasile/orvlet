// Window-side handler for the 18-tool Agent PR, CI, Stack-Merge & Review-Guide MCP toolkit
// (specs/agent-pr-ci-mcp-tools.md). Routes every request to this window's Local Host `IGitService`
// and `IPullRequestWatchService` by workspace identity (`workspaceIdentity?.trim() || workspacePath`).
import { useEffect, useRef } from "react";
import {
  isMcpBridgePrCiMethod,
  mcpBridgeError,
  mcpBridgeParamsSchemas,
  type McpBridgeError,
  type McpBridgePrCiMethod,
  type McpBridgeWindowRequest,
} from "@orvlet/shared/mcp-bridge";
import { executePrCiMcpMethod } from "@orvlet/shared/pr-ci-mcp-executor";
import type { AgentManagerEntry, AgentManagerGroup, AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import { useOptionalBaseWorkspaceServices, useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { findMcpBridgeProject, isDelegatedSubagentTask } from "@/mcp-bridge/mcpBridgeProjection.js";

type Outcome = { ok: true; result: unknown } | { ok: false; error: McpBridgeError };

const HOST_READY_TIMEOUT_MS = 15_000;

export { isMcpBridgePrCiMethod };

function resolveProjectForPrCiRequest(
  params: { workspace?: string; taskId?: string },
  projects: readonly AgentManagerProjectInput[],
  entries: ReadonlyMap<string, AgentManagerEntry>,
): AgentManagerProjectInput | undefined {
  if (params.workspace) return findMcpBridgeProject(projects, params.workspace);
  if (params.taskId) {
    const entry = entries.get(params.taskId);
    if (entry) {
      const key = entry.workspaceIdentity?.trim() || entry.workspacePath;
      return findMcpBridgeProject(projects, key);
    }
  }
  return undefined;
}

function PrCiWorkspaceWorker({
  method,
  params,
  project,
  isSubagentTask,
  respond,
}: {
  method: McpBridgePrCiMethod;
  params: Record<string, unknown>;
  project: AgentManagerProjectInput;
  isSubagentTask: boolean;
  respond(outcome: Outcome): void;
}) {
  const resolution = useWorkspaceServicesResolution(
    project.workspacePath,
    project.endpointKey ?? null,
    project.workspaceIdentity ?? null,
  );
  const baseServices = useOptionalBaseWorkspaceServices();
  const latest = useRef({ respond });
  latest.current = { respond };
  const startedRef = useRef(false);

  useEffect(() => {
    if (!resolution.rpcReady) {
      const timer = setTimeout(
        () =>
          latest.current.respond({
            ok: false,
            error: mcpBridgeError("unavailable", "The project's Local Host is not connected."),
          }),
        HOST_READY_TIMEOUT_MS,
      );
      return () => clearTimeout(timer);
    }
    if (startedRef.current) return undefined;
    startedRef.current = true;
    if (project.endpointKey) {
      latest.current.respond({
        ok: false,
        error: mcpBridgeError("refused", "PR and CI MCP tools are available for local projects only."),
      });
      return undefined;
    }
    const taskId = typeof params.taskId === "string" ? params.taskId : undefined;
    void executePrCiMcpMethod(method, params, {
      workspacePath: project.workspacePath,
      ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
      ...(taskId ? { taskId } : {}),
      isSubagentTask,
      git: resolution.services.gitService,
      watch: baseServices?.pullRequestWatchService ?? null,
    })
      .then((outcome) => latest.current.respond(outcome))
      .catch((error: unknown) => {
        logger.warn("[mcp-bridge] pr/ci request failed", { method, error });
        latest.current.respond({
          ok: false,
          error: mcpBridgeError(
            "internal",
            error instanceof Error ? error.message : "Orvlet could not complete the pull request action.",
          ),
        });
      });
    return undefined;
  }, [baseServices?.pullRequestWatchService, isSubagentTask, method, params, project, resolution.rpcReady, resolution.services.gitService]);

  return null;
}

export function McpBridgePrCiRequest({
  request,
  projects,
  entries,
  groups,
  respond,
}: {
  request: McpBridgeWindowRequest;
  projects: readonly AgentManagerProjectInput[];
  entries: ReadonlyMap<string, AgentManagerEntry>;
  groups: readonly AgentManagerGroup[];
  respond(outcome: Outcome): void;
}) {
  const respondedRef = useRef(false);
  const method = request.method;
  const validMethod = isMcpBridgePrCiMethod(method);
  const parsed = validMethod ? mcpBridgeParamsSchemas[method].safeParse(request.params) : null;
  const scoped = parsed?.success ? (parsed.data as { workspace?: string; taskId?: string }) : null;
  const project = scoped ? resolveProjectForPrCiRequest(scoped, projects, entries) : undefined;

  useEffect(() => {
    if (respondedRef.current) return;
    if (!validMethod || !parsed?.success) {
      respondedRef.current = true;
      respond({ ok: false, error: mcpBridgeError("invalid_params", "Invalid pull request tool parameters.") });
      return;
    }
    if (!project) {
      respondedRef.current = true;
      respond({ ok: false, error: mcpBridgeError("not_found", "Open this project in Orvlet first.") });
    }
  }, [parsed, project, respond, validMethod]);

  if (!validMethod || !parsed?.success || !project) return null;
  return (
    <PrCiWorkspaceWorker
      method={method}
      params={parsed.data as Record<string, unknown>}
      project={project}
      isSubagentTask={isDelegatedSubagentTask(scoped?.taskId, groups)}
      respond={respond}
    />
  );
}
