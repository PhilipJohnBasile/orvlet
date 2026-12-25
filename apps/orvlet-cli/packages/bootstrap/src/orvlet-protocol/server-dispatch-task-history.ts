// Deleting a task's history (specs/task-history-deletion.md): the Host deleted tasks in the desktop
// and asks the agent process that owns their workspace to remove what it keeps of them. Each task
// is closed if open here, its session tree is deleted by the store's deletion admission (rows of
// every referencing table, freed pages zeroed, write-ahead log checkpointed), and its per-session
// files (tool outputs, attachments, model input/output records, profile snapshots) are removed,
// except the artifact files a surviving fork still links.
// A task another process holds open is refused and stays for the Host's retry.
import { wipeOrvletEngineSessionCaches } from "@orvlet/adapters/model";
import type { SessionId } from "@orvlet/contracts";
import {
  orvletTaskHistoryDeleteParamsSchema,
  orvletTaskHistoryDeleteResultSchema,
  orvletTaskHistoryMethods,
  type OrvletProtocolRequest,
  type OrvletTaskHistoryDeleteResult,
} from "@orvlet/shared";
import { deleteWithCheckpointRefs } from "./git-step-checkpoint-files.js";
import { requestCheckpointSweep } from "./git-checkpoint-sweep.js";
import { closeSession } from "./server-operations.js";
import type { ProtocolDispatchOwner } from "./server-operation-contracts.js";
import { parseParams, ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";
import { removeSessionFiles, resolveTemporarySessionStorageRoot } from "./temporary-sessions.js";

/** How long a deletion waits for the engine to drop the tasks' caches. */
const ENGINE_WIPE_BUDGET_MS = 2_000;

function reasonOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

export async function deleteTaskHistoryOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletTaskHistoryDeleteResult> {
  const params = parseParams(orvletTaskHistoryDeleteParamsSchema, rawParams);
  const store = context.deps.sessionStore;
  if (!store?.deleteOwnedSessionTree || !store.listSessionDeletionTree) {
    throw new ProtocolRequestError(-32_601, "This agent's session store cannot delete task history.");
  }
  const cliStorageRoot = resolveTemporarySessionStorageRoot(context.deps.env);
  const workspaceId = params.workspaceIdentity?.trim() || undefined;
  const result: OrvletTaskHistoryDeleteResult = { deletedTaskIds: [], deletedSessionIds: [], refused: [], walCleared: true };
  for (const taskId of [...new Set(params.taskIds)]) {
    try {
      // The deletion tree, not the whole session tree: a fork is its own task and is not deleted with
      // its parent, so an open fork stays open, even mid-turn (specs/task-history-deletion.md, "Forks").
      const tree = await store.listSessionDeletionTree(taskId as SessionId);
      const workspaceKey = workspaceId || params.workspacePath;
      for (const id of tree) {
        const open = context.sessions.get(id);
        if (open && (open.workspace.workspaceIdentity?.trim() || open.workspace.workspacePath) !== workspaceKey) {
          throw new Error("An open session belongs to another workspace.");
        }
      }
      for (const id of tree) {
        if (context.sessions.has(id)) await closeSession(context, { sessionId: id });
      }
      // The store can recover its pending tree even after the original rows have gone.
      const deleted = tree.length > 0 || store.finishSessionFileCleanup
        ? await deleteWithCheckpointRefs(store, taskId, () => store.deleteOwnedSessionTree!(taskId as SessionId, {
            ...(workspaceId ? { workspaceId } : {}),
            ...(store.finishSessionFileCleanup
              ? { fileCleanup: { storageRoot: cliStorageRoot, workspacePath: params.workspacePath, expectedSessionIds: tree } }
              : {}),
          }), tree)
        : undefined;
      if (!deleted?.sessionIds.length) {
        // Nothing of it is in this store (deleted earlier, or never persisted): only files may remain.
        // A retry after its rows went: files a fork links still stay.
        await removeSessionFiles(cliStorageRoot, [taskId], (await store.listLinkedArtifacts?.([taskId])) ?? { linkedArtifactsUnknown: true });
        requestCheckpointSweep();
        result.deletedTaskIds.push(taskId);
        continue;
      }
      await removeSessionFiles(cliStorageRoot, deleted.sessionIds, deleted);
      if (deleted.checkpointRefs.failed > 0) {
        result.checkpointRefsKept = (result.checkpointRefsKept ?? 0) + deleted.checkpointRefs.failed;
        context.logger?.warn("Some checkpoint refs could not be removed", {
          event: "orvlet_protocol.task_history.checkpoint_refs_kept",
          module: "bootstrap.orvlet_protocol",
          repositoryCount: deleted.checkpointRefs.failed,
        });
      }
      await wipeOrvletEngineSessionCaches(deleted.sessionIds, { timeoutMs: ENGINE_WIPE_BUDGET_MS }).catch(() => undefined);
      if (deleted.fileCleanupToken) {
        if (!store.finishSessionFileCleanup) throw new Error("Cannot acknowledge session file cleanup.");
        await store.finishSessionFileCleanup(taskId as SessionId, deleted.fileCleanupToken);
      }
      result.deletedTaskIds.push(taskId);
      result.deletedSessionIds.push(...deleted.sessionIds);
      if (!deleted.walCleared) result.walCleared = false;
    } catch (error) {
      result.refused.push({ taskId, reason: reasonOf(error) });
    }
  }
  context.logger?.info("Task history deleted", {
    event: "orvlet_protocol.task_history.deleted",
    module: "bootstrap.orvlet_protocol",
    taskCount: result.deletedTaskIds.length,
    sessionCount: result.deletedSessionIds.length,
    refusedCount: result.refused.length,
    walCleared: result.walCleared,
  });
  return orvletTaskHistoryDeleteResultSchema.parse(result);
}

export async function dispatchTaskHistoryProtocolRequest(owner: ProtocolDispatchOwner, request: OrvletProtocolRequest) {
  switch (request.method) {
    case orvletTaskHistoryMethods.delete:
      return await deleteTaskHistoryOp(owner.context, request.params);
    default:
      throw new ProtocolRequestError(-32601, `Method not found: ${request.method}`);
  }
}
