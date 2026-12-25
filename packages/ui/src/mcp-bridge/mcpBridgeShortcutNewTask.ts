// The window's answer to `shortcuts.newTask` (specs/shortcuts-and-spotlight.md, "New task by Git remote"): select the
// open local project and prefill its new-task draft. The text is only a draft; nothing is sent (row 1854).
import { mcpBridgeError, mcpBridgeShortcutNewTaskParamsSchema, type McpBridgeError } from "@orvlet/shared";
import type { AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import { requestOpenProjectNewTask } from "@/lib/projectNewTaskEvents.js";
import { findMcpBridgeProject } from "@/mcp-bridge/mcpBridgeProjection.js";

export function answerShortcutNewTask(
  rawParams: unknown,
  projects: readonly AgentManagerProjectInput[],
): { ok: true; result: { opened: true } } | { ok: false; error: McpBridgeError } {
  const params = mcpBridgeShortcutNewTaskParamsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") };
  const project = findMcpBridgeProject(projects, params.data.workspace);
  // Only an open local project: a remote path is not a folder of this Mac, and nothing here opens a folder.
  if (!project || project.endpointKey || project.workspaceIdentity?.trim()) {
    return { ok: false, error: mcpBridgeError("not_found", "Open this project in Orvlet first.") };
  }
  requestOpenProjectNewTask({ workspacePath: project.workspacePath, ...(params.data.prompt ? { prompt: params.data.prompt } : {}) });
  return { ok: true, result: { opened: true } };
}
