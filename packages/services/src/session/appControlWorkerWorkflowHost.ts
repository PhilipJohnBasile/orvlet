// Workflow commands delegate to the existing Host task service and own no mutable state.
import {
  canArchiveAppControlWorker,
  canCompleteAppControlWorker,
  type AppControlOperation,
  type AppControlTaskSummary,
  type AppControlWorkflowGate,
  type OrvletAppControlResponse,
  type OrvletTaskMeta,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import { pendingSummaryOf, scopeOf, type AppControlTaskService } from "./appControlHostContext.js";

export interface DirectWorker {
  meta: OrvletTaskMeta;
  pinned: boolean;
  archived: boolean;
}

export function summarize(
  meta: OrvletTaskMeta,
  flags: { pinned: boolean; archived: boolean },
  sessionId: string,
): AppControlTaskSummary {
  const pending = pendingSummaryOf(meta);
  return {
    taskId: meta.taskId,
    title: meta.title ?? "",
    pinned: flags.pinned,
    archived: flags.archived,
    ...(meta.status ? { status: String(meta.status) } : {}),
    ...(typeof meta.updatedAt === "number" ? { updatedAt: meta.updatedAt } : {}),
    current: meta.taskId === sessionId,
    ...(pending !== undefined ? { pending } : {}),
    ...(meta.tags && meta.tags.length > 0 ? { tags: meta.tags } : {}),
    ...(meta.workerWorkflow
      ? {
          workerWorkflow: meta.workerWorkflow,
          workerCanComplete:
            !flags.archived && !(meta.completedAt && meta.completedAt > 0) &&
            canCompleteAppControlWorker(meta.workerWorkflow, meta.status),
          workerCanArchive: !flags.archived && canArchiveAppControlWorker(
            meta.workerWorkflow,
            meta.completedAt,
            meta.status,
          ),
        }
      : { workerCanArchive: !flags.archived }),
  };
}


export function createWorkerWorkflowHost(options: {
  tasks: () => AppControlTaskService;
  collectDirectWorkers: (workspace: OrvletWorkspaceRef, sessionId: string) => Promise<DirectWorker[]>;
}) {
  async function handle(
    workspace: OrvletWorkspaceRef,
    sessionId: string,
    project: string,
    operation: Extract<AppControlOperation, { kind: "record_worker_gate" | "complete_worker" | "archive_worker" }>,
    requestId?: string,
  ): Promise<OrvletAppControlResponse> {
    const scope = scopeOf(workspace);
    const collectDirectWorkers = options.collectDirectWorkers;
    switch (operation.kind) {
      case "record_worker_gate": {
        if (!requestId?.trim()) return { ok: false, code: "failed", message: "A protocol request id is required to record a worker gate safely." };
        const worker = (await collectDirectWorkers(workspace, sessionId)).find(({ meta }) => meta.taskId === operation.taskId);
        if (!worker) return { ok: false, code: "not_found", message: `No direct worker ${operation.taskId} in ${project}.` };
        if (worker.archived) return { ok: false, code: "refused", message: `Worker ${operation.taskId} is archived and its gates cannot be changed.` };
        let meta: OrvletTaskMeta;
        try {
          meta = await options.tasks().recordAppControlWorkerGate({
            ...scope,
            taskId: worker.meta.taskId,
            expectedParentTaskId: sessionId,
            gate: operation.gate as AppControlWorkflowGate,
            result: operation.result,
            evidence: operation.evidence,
            requestId: requestId.trim(),
          });
        } catch (error) {
          return {
            ok: false,
            code: "refused",
            message: error instanceof Error ? error.message : "The worker gate could not be recorded.",
          };
        }
        return {
          ok: true,
          project,
          task: summarize(meta, { pinned: worker.pinned, archived: worker.archived }, sessionId),
          message: `Recorded ${operation.gate}=${operation.result} for direct worker ${meta.taskId}.`,
        };
      }
      case "complete_worker": {
        const worker = (await collectDirectWorkers(workspace, sessionId)).find(({ meta }) => meta.taskId === operation.taskId);
        if (!worker) return { ok: false, code: "not_found", message: `No direct worker ${operation.taskId} in ${project}.` };
        if (worker.archived) return { ok: false, code: "refused", message: `Worker ${operation.taskId} is archived.` };
        let meta: OrvletTaskMeta;
        try {
          meta = await options.tasks().completeAppControlWorker({
            ...scope,
            taskId: worker.meta.taskId,
            expectedParentTaskId: sessionId,
          });
        } catch (error) {
          return {
            ok: false,
            code: "refused",
            message: error instanceof Error ? error.message : "The worker could not be marked complete.",
          };
        }
        return {
          ok: true,
          project,
          task: summarize(meta, { pinned: worker.pinned, archived: worker.archived }, sessionId),
          message: `Marked direct worker ${meta.taskId} complete. Archiving remains a separate manual action.`,
        };
      }
      case "archive_worker": {
        const worker = (await collectDirectWorkers(workspace, sessionId)).find(({ meta }) => meta.taskId === operation.taskId);
        if (!worker) return { ok: false, code: "not_found", message: `No direct worker ${operation.taskId} in ${project}.` };
        if (worker.archived) {
          return {
            ok: true,
            project,
            task: summarize(worker.meta, { pinned: worker.pinned, archived: true }, sessionId),
            message: `Direct worker ${worker.meta.taskId} is already archived.`,
          };
        }
        // Archiving is a distinct approved task action; passing gates never triggers it.
        const meta = await options.tasks().archiveTask({ ...scope, taskId: worker.meta.taskId });
        return {
          ok: true,
          project,
          task: summarize(meta, { pinned: worker.pinned, archived: true }, sessionId),
          message: `Manually archived direct worker ${meta.taskId}.`,
        };
      }
    }
  }
  return { handle };
}
