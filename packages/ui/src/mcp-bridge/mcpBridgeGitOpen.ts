// The window's answer to `git.open` (`orvlet git`, specs/git-cli-open.md): a local project at the
// repository root or the command's folder opens the Git workbench view; a remote project never
// matches. Main has already addressed the request under the project's own path.
import { mcpBridgeError, mcpBridgeParamsSchemas, type McpBridgeError } from "@orvlet/shared";
import type { AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import { requestGitWorkbench, type GitWorkbenchView } from "@/git-graph/gitWorkbenchRequests.js";
import { findIdeContextProject } from "@/mcp-bridge/mcpBridgeProjection.js";

export function answerGitOpen(
  rawParams: unknown,
  projects: readonly AgentManagerProjectInput[],
): { ok: true; result: { opened: true } } | { ok: false; error: McpBridgeError } {
  const params = mcpBridgeParamsSchemas["git.open"].safeParse(rawParams);
  if (!params.success) return { ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") };
  if (!findIdeContextProject(projects, params.data.workspace) && !findIdeContextProject(projects, params.data.cwd)) {
    return { ok: false, error: mcpBridgeError("not_found", "Open this repository in Orvlet first.") };
  }
  const { view, commit, from, to, path } = params.data;
  // Only the five `git.open` views map here; the in-app tool panes (stashes, undo, …) are never
  // reachable from the bridge, so widening GitWorkbenchView does not widen what `orvlet git` opens.
  const target: GitWorkbenchView =
    view === "commit" && commit
      ? { kind: "commit", commit }
      : view === "compare" && from && to
        ? { kind: "compare", from, to }
        : view === "blame" && path
          ? { kind: "blame", path }
          : view === "conflicts"
            ? { kind: "conflicts" }
            : { kind: "history" };
  return requestGitWorkbench({ workspacePath: params.data.workspace, localHost: true, view: target })
    ? { ok: true, result: { opened: true } }
    : { ok: false, error: mcpBridgeError("unavailable", "This Orvlet window cannot open the Git workbench.") };
}
