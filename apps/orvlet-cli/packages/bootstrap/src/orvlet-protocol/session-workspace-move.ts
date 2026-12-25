import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { assertTaskMoveRoutes, taskWorkspaceMoveParamsSchema } from "@orvlet/shared/task-workspace-move";
import { removeSessionDriverLease } from "../app/session-driver-lease.js";
import { projectIdFromDirectory } from "../app/paths.js";
import { handleTerminalHandoff, sessionDriverLeaseOptionsFor } from "./session-terminal-handoff.js";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";

/** Driver exclusion fences loads and CommandInbox admission before the old runtime is released. */
export async function moveSessionWorkspace(context: OrvletProtocolAgentServerContext, raw: unknown) {
  const params = taskWorkspaceMoveParamsSchema.parse(raw);
  assertTaskMoveRoutes(params);
  const store = context.deps.sessionStore;
  const options = sessionDriverLeaseOptionsFor(context);
  if (!store?.moveSessionWorkspace || !options) throw new Error("This runtime cannot move saved tasks.");
  if (!isAbsolute(params.destination.workspacePath) || !(await stat(params.destination.workspacePath)).isDirectory()) throw new Error("The destination workspace folder is unavailable.");
  const record = context.sessions.get(params.taskId);
  if (record?.temporary) throw new Error("A temporary task cannot move.");
  const lease = await handleTerminalHandoff(context, { op: "grant", sessionId: params.taskId });
  if (!("token" in lease)) throw new Error("The task driver exclusion lease was not granted.");
  try {
    await store.moveSessionWorkspace({ ...params, projectId: projectIdFromDirectory(params.destination.workspacePath) });
    await context.v4Gateway?.removeSessionFromWorkspaceIndex(params.taskId, params.source.workspaceIdentity?.trim() || params.source.workspacePath);
    return { taskId: params.taskId, workspacePath: params.destination.workspacePath,
      ...(params.destination.workspaceIdentity ? { workspaceIdentity: params.destination.workspaceIdentity } : {}) };
  } finally {
    await removeSessionDriverLease(options, params.taskId, lease.token);
  }
}
