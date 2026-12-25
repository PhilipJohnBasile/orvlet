import { repairSourceObservationSchema, type RepairHistoryResult } from "@orvlet/shared";
import type { IGitService } from "#src/git/git.js";
import type { IOrvletAgentService } from "#src/orvlet-agent/orvletAgent.js";
import { assertV4CommandAckOk, createHostCommandEnvelope } from "#src/orvlet-agent/orvletV4HostCommand.js";
import type { TaskLoopReceiptPort, TaskLoopTaskRef } from "./taskLoopPorts.js";

export interface TaskLoopReceiptServices {
  agent: Pick<IOrvletAgentService, "sendConversationCommandV4" | "conversationRepairReceiptsV4" | "conversationRepairBoundaryV4">;
  git?: Pick<IGitService, "refresh" | "getLocalBranches">;
}
const target = (ref: TaskLoopTaskRef) => ({ workspacePath: ref.workspacePath,
  ...(ref.workspaceIdentity?.trim() ? { workspaceIdentity: ref.workspaceIdentity.trim() } : {}) });

export function createTaskLoopReceiptPort(options: TaskLoopReceiptServices): TaskLoopReceiptPort {
  return {
    readBoundary: (ref) => options.agent.conversationRepairBoundaryV4({ ...target(ref), sessionId: ref.taskId }),
    async observeSource(ref) {
      const observedAt = Date.now();
      const unavailable = ["Git observations do not fingerprint the complete source tree or dirty file bytes."];
      if (!options.git) return repairSourceObservationSchema.parse({ observedAt, revision: null, dirty: null,
        changes: [], changesTruncated: false, unavailable: [...unavailable, "The Git observation service is unavailable."], sourceDigest: null });
      // Existing public producers only: no new shell/Git runner or invented byte binding.
      const [status, branches] = await Promise.allSettled([
        options.git.refresh({ workspacePath: ref.workspacePath }),
        options.git.getLocalBranches({ workspacePath: ref.workspacePath }),
      ]);
      const revision = branches.status === "fulfilled" ? branches.value.branches.find((branch) => branch.isCurrent)?.commitHash ?? null : null;
      const dirty = status.status === "fulfilled" && status.value.summary.isRepository ? status.value.summary.isDirty : null;
      if (revision === null) unavailable.push("The current branch revision is unavailable (including a detached HEAD).");
      if (dirty === null) unavailable.push("Repository dirty status is unavailable.");
      if (status.status === "rejected") unavailable.push("Staged changes are unavailable.", "Unstaged changes are unavailable.");
      const changes = status.status === "fulfilled"
        ? (["staged", "unstaged"] as const).flatMap((source) =>
            status.value[`${source}Changes`].map((change) => ({
              path: change.workspaceRelativePath, status: change.kind, source,
            })))
        : [];
      return repairSourceObservationSchema.parse({ observedAt, revision, dirty, changes: changes.slice(0, 1000),
        changesTruncated: changes.length > 1000, unavailable, sourceDigest: null });
    },
    async append(ref, receipt, assertCurrent) {
      assertCurrent();
      // Each explicit append reaches the immutable store predicate. Reusing receipt.id as a
      // command ID could hide conflicting facts behind CommandInbox's cached final ACK.
      const envelope = createHostCommandEnvelope({ type: "appendRepairReceipt", sessionId: ref.taskId,
        baseLogEpoch: receipt.owner.logEpoch, payload: { receipt } });
      const ack = await options.agent.sendConversationCommandV4({ ...target(ref), envelope,
        clientMode: "desktop-continuous",
      });
      assertCurrent();
      assertV4CommandAckOk("appendRepairReceipt", ack, "The repair history could not be saved.");
      if (ack.commandId !== envelope.commandId || ack.result?.type !== "repairReceiptAppended" || ack.result.receiptId !== receipt.id) {
        throw new Error("The runtime did not confirm the repair receipt's completed store write.");
      }
    },
  };
}
export async function readTaskLoopRepairHistory(agent: TaskLoopReceiptServices["agent"], ref: TaskLoopTaskRef): Promise<RepairHistoryResult> {
  return agent.conversationRepairReceiptsV4({ ...target(ref), sessionId: ref.taskId });
}
