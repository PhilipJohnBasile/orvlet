import type { IOrvletTaskService } from "@orvlet/services";
import {
  assertTaskMoveRoutes,
  taskWorkspaceMoveParamsSchema,
  taskWorkspaceMoveResultSchema,
  type TaskWorkspaceMoveParams,
} from "@orvlet/shared/task-workspace-move";
import type { AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";

/** Resolve only an exact already-open project, carrying the window's actual endpoint lease. */
export async function moveTaskToOpenWorkspace(
  service: Pick<IOrvletTaskService, "moveTaskWorkspace">,
  source: TaskWorkspaceMoveParams["source"],
  taskId: string,
  workspace: string,
  projects: readonly AgentManagerProjectInput[],
  admittedSourceWorkspace?: string,
  recoveryIdentity?: TaskWorkspaceMoveParams["recoveryIdentity"],
) {
  if (admittedSourceWorkspace !== undefined && admittedSourceWorkspace !== (source.workspaceIdentity?.trim() || source.workspacePath)) throw new Error("The source workspace changed after approval; request the move again.");
  const project = projects.find(
    (item) => (item.workspaceIdentity?.trim() || item.workspacePath) === workspace,
  );
  if (!project)
    throw new Error("Open the exact destination workspace in this window before moving the task.");
  const params = taskWorkspaceMoveParamsSchema.parse({
    taskId,
    source,
    ...(recoveryIdentity ? { recoveryIdentity } : {}),
    destination: {
      workspacePath: project.workspacePath,
      ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
      ...(project.endpointKey ? { remoteSessionId: project.endpointKey } : {}),
    },
  });
  assertTaskMoveRoutes(params);
  const moved = await service.moveTaskWorkspace(params);
  return taskWorkspaceMoveResultSchema.parse({
    taskId: moved.taskId,
    workspacePath: moved.workspacePath,
    ...(moved.workspaceIdentity ? { workspaceIdentity: moved.workspaceIdentity } : {}),
  });
}
