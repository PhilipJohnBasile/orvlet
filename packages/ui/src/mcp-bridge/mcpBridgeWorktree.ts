// `worktrees.create` for `orvlet thread start --worktree` (specs/thread-cli.md, row 3029): the window
// creates one managed worktree through the same Git service the app uses, so branch naming, folder
// trust and cleanup settings apply. Split from ActiveMcpBridge for its size limit.
import { mcpBridgeError, mcpBridgeParamsSchemas, type McpBridgeError, type McpBridgeWindowRequest } from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import type { AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import { findIdeContextProject } from "@/mcp-bridge/mcpBridgeProjection.js";
import { logger } from "@/logger.js";

type Done = (outcome: { ok: true; result: unknown } | { ok: false; error: McpBridgeError }) => void;

export function createWorktreeForBridge({
  request,
  projects,
  services,
  claim,
  done,
}: {
  request: McpBridgeWindowRequest;
  projects: readonly AgentManagerProjectInput[];
  services: IServiceAccessor | null;
  /** Marks the request answered before the asynchronous Git work so a re-render cannot repeat it. */
  claim(): void;
  done: Done;
}): void {
  const params = mcpBridgeParamsSchemas["worktrees.create"].safeParse(request.params);
  const project = params.success ? findIdeContextProject(projects, params.data.workspace) : undefined;
  if (!params.success) {
    done({ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") });
    return;
  }
  if (!project || !services?.gitService) {
    done({ ok: false, error: mcpBridgeError("not_found", "Open this local project in Orvlet first.") });
    return;
  }
  claim();
  void services.gitService
    .createWorktree({
      workspacePath: project.workspacePath,
      ...(params.data.title ? { title: params.data.title } : {}),
      ...(params.data.baseRef ? { baseRef: params.data.baseRef } : {}),
      createdBy: "user",
    })
    .then((result) => done({ ok: true, result: { path: result.worktreePath, branch: result.branch } }))
    .catch((error: unknown) => {
      logger.warn("[mcp-bridge] worktree creation failed", { error });
      done({
        ok: false,
        error: mcpBridgeError(
          "unavailable",
          error instanceof Error ? error.message : "The worktree could not be created.",
        ),
      });
    });
}
