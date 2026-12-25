// Reconciles saved ordinary worker receipts through the existing session and CommandInbox owners.
import { createOrvletAgentConnectionScope } from "./orvletAgentConnectionScope.js";
import { randomUUID } from "node:crypto";
import type { OrvletTaskMeta, OrvletWorkspaceRef, TraceId } from "@orvlet/shared";
import type { IOrvletTaskService } from "../session/orvletTaskService.js";
import type { IOrvletAgentService } from "./orvletAgent.js";
import { createHostCommandEnvelope } from "./orvletV4HostCommand.js";

export function createWorkerTaskDelivery(options: {
  agent: IOrvletAgentService;
  tasks: () => IOrvletTaskService;
  delivered(meta: OrvletTaskMeta): Promise<void>;
  failed(error: unknown): void;
}) {
  const inFlight = new Map<string, Promise<void>>();
  const invalidated = new Set<string>();
  let closed = false;
  const route = (meta: { workspacePath: string; workspaceIdentity?: string }) => ({
    workspacePath: meta.workspacePath, ...(meta.workspaceIdentity ? { workspaceIdentity: meta.workspaceIdentity } : {}),
  });
  async function captureParentBranch(workspace: OrvletWorkspaceRef, parentTaskId: string, requestId: string): Promise<number> {
    const ack = await options.agent.sendConversationCommandV4({ ...route(workspace),
      envelope: createHostCommandEnvelope({ type: "workerParentBranch", sessionId: parentTaskId,
        commandId: `worker-parent:${requestId}`, payload: {} }) });
    if (ack.status !== "accepted" || ack.result?.type !== "workerParentBranch") throw new Error("The invoking parent's branch could not be confirmed.");
    return ack.result.branchGeneration;
  }
  async function reconcile(meta: OrvletTaskMeta, recover: boolean): Promise<void> {
    const receipt = meta.workerStartReceipt;
    const assignment = receipt?.assignment;
    if (closed || !receipt || !assignment || assignment.completionDelivered || !meta.parentTaskId) return;
    const scope = route(meta);
    if (recover) {
      // Rehydrate this exact saved session. Native provider session references stay with that owner.
      await options.tasks().resumeTask({ ...scope, taskId: meta.taskId });
      if (closed) return;
      const receiptScope = createOrvletAgentConnectionScope(options.agent, {
        connectionId: `worker-receipt-${randomUUID()}`, clientMode: "desktop-continuous", role: "trusted-host-relay",
      });
      try {
        await receiptScope.service.subscribeConversationV4({ ...scope, sessionId: meta.taskId, visibility: "background" });
        const queried = await receiptScope.service.queryConversationCommandsV4({ ...scope,
          commands: [{ sessionId: meta.taskId, commandId: receipt.traceId }] });
        const admission = queried.results[0]?.result;
        if (!admission || admission === "unknown") {
          await options.tasks().sendPrompt({ ...scope, taskId: meta.taskId, traceId: receipt.traceId as TraceId,
            content: assignment.prompt, clientMode: "desktop-continuous" });
        }
        if (closed) return;
        const recovered = await receiptScope.service.sendConversationCommandV4({ ...scope,
          envelope: createHostCommandEnvelope({ type: "recoverWorkerAssignment", sessionId: meta.taskId,
            payload: { parentSessionId: meta.parentTaskId, assignmentCommandId: receipt.traceId, parentBranchGeneration: assignment.parentBranchGeneration } }) });
        if (recovered.status !== "accepted") throw new Error(`Worker recovery was not admitted: ${recovered.status}`);
      } finally { await receiptScope.dispose(); }
      if (closed) return;
    }
    // Each observation is fresh; the runtime's durable input ID, not a cached 'pending' ACK, deduplicates delivery.
    const completion = await options.agent.sendConversationCommandV4({ ...scope,
      envelope: createHostCommandEnvelope({ type: "deliverWorkerCompletion", sessionId: meta.parentTaskId,
        commandId: `worker-observe:${randomUUID()}`, payload: { childSessionId: meta.taskId,
          assignmentCommandId: receipt.traceId, parentBranchGeneration: assignment.parentBranchGeneration } }) });
    if (completion.status === "accepted" && completion.result?.type === "deliverWorkerCompletion" && completion.result.disposition !== "pending") {
      await options.delivered(meta);
    }
  }
  function observe(meta: OrvletTaskMeta, recover = false): void {
    if (closed || !meta.workerStartReceipt?.assignment || meta.workerStartReceipt.assignment.completionDelivered) return;
    const key = `${meta.workspaceIdentity?.trim() || meta.workspacePath}\0${meta.taskId}`;
    if (inFlight.has(key)) {
      if (!recover) invalidated.add(key);
      return;
    }
    const work = reconcile(meta, recover).catch(options.failed).finally(() => {
      inFlight.delete(key);
      if (invalidated.delete(key) && !closed) observe(meta);
    });
    inFlight.set(key, work);
  }
  return { captureParentBranch, observe, close: () => { closed = true; }, settled: () => Promise.all([...inFlight.values()]) };
}
