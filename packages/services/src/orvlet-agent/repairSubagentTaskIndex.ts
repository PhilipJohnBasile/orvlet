import { resolveWorkspaceKey, ORVLET_AGENT_PROVIDER } from "@orvlet/shared";
import type { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import type { IOrvletAgentService, OrvletAgentWorkspaceTarget } from "#src/orvlet-agent/orvletAgent.js";

const IDENTITY_QUERY_BATCH_SIZE = 64;

/** The old version has restored the cold child Write in the main list; cleanse only authorized identity confirmed derivative index, not delete Agent to transfer. */
export async function repairSubagentTaskIndex(params: {
  target: OrvletAgentWorkspaceTarget;
  visibleSessionIds: ReadonlySet<string>;
  agentService: Pick<IOrvletAgentService, "listSessions">;
  taskIndexRepo: Pick<TaskIndexRepo, "listTaskMetas" | "updateTaskState">;
  isCurrent: () => boolean;
  onRemoved: () => void;
}): Promise<void> {
  const { target, taskIndexRepo, agentService, isCurrent } = params;
  const rows = await taskIndexRepo.listTaskMetas({ ...target, provider: ORVLET_AGENT_PROVIDER });
  const ids = rows
    .filter((row) => !params.visibleSessionIds.has(row.taskId))
    .map((row) => row.taskId);
  for (let offset = 0; offset < ids.length; offset += IDENTITY_QUERY_BATCH_SIZE) {
    if (!isCurrent()) return;
    const batch = ids.slice(offset, offset + IDENTITY_QUERY_BATCH_SIZE);
    const sessions = await agentService.listSessions({
      ...target,
      sessionIds: batch,
      includeArchived: true,
      runtimePolicy: "existing-only",
    });
    // previous Agent Direct failure when parameters are not supported; missing records, cross-identity results and failed subscriptions cannot be supposed to be deleted.
    for (const session of sessions) {
      if (!isCurrent()) return;
      if (
        session.sessionKind !== "subagent_child" ||
        !batch.includes(session.sessionId) ||
        resolveWorkspaceKey(session.workspace) !== resolveWorkspaceKey(target)
      )
        continue;
      await taskIndexRepo.updateTaskState({
        ...target,
        taskId: session.sessionId,
        patch: { deleted: true },
      });
      if (isCurrent()) params.onRemoved();
    }
  }
}
