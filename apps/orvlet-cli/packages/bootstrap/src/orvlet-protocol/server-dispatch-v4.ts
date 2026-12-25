import {
  V4_METHODS,
  V4_NOTIFICATIONS,
  parseSessionsIndexTopic,
  parseWorkspaceConfigTopic,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { OrvletProtocolRequest } from "@orvlet/shared";
import { getTaskTokenUsage, getUsageStats } from "./server-operations.js";
import { ProtocolRequestError } from "./server-types.js";
import type { ProtocolDispatchOwner } from "./server-operation-contracts.js";

export async function dispatchV4ProtocolRequest(owner: ProtocolDispatchOwner, request: OrvletProtocolRequest) {
  switch (request.method) {
      // ── v4 conversation Crossing, with the old session/* to stay)──
      case V4_METHODS.connectionFlow: {
        owner.requireV4Gateway().setConnectionFlowState(request.params);
        return {};
      }
      case V4_METHODS.conversationSubscribe: {
        // the same subscribe Method of topic The previous Division:
        // sessions-index/* → List of subscriptions; workspace-config/* → Configurate the directory subscription; otherwise conversation.
        const gateway = owner.requireV4Gateway();
        const topic = (request.params as { topic?: unknown } | null)?.topic;
        let dispatch;
        if (typeof topic === "string" && parseSessionsIndexTopic(topic) !== null) {
          dispatch = await gateway.subscribeSessionsIndexReserved(request.params);
        } else if (typeof topic === "string" && parseWorkspaceConfigTopic(topic) !== null) {
          dispatch = await gateway.subscribeWorkspaceConfigReserved(request.params);
        } else {
          dispatch = await gateway.subscribeReserved(request.params);
        }
        if (dispatch.initialWires.length > 0) {
          owner.postResponseOutbox.set(request.id, {
            messages: dispatch.initialWires.map((wire) => ({
              method: V4_NOTIFICATIONS.conversationFrame,
              params: wire,
            })),
            commit: dispatch.commit,
          });
        }
        return { ack: dispatch.ack };
      }
      case V4_METHODS.conversationResync: {
        // same-sub recovery and subscribe Shared certainty post-response outbox; Public
        // response still strict ACK-only, physical recovery Only in ACK line After sending it.
        const dispatch = owner.requireV4Gateway().resyncReserved(request.params);
        if (dispatch.initialWires.length > 0) {
          owner.postResponseOutbox.set(request.id, {
            messages: dispatch.initialWires.map((wire) => ({
              method: V4_NOTIFICATIONS.conversationFrame,
              params: wire,
            })),
            commit: dispatch.commit,
          });
        }
        return { ack: dispatch.ack };
      }
      case V4_METHODS.conversationUnsubscribe: {
        // topic + subscriptionId + connectionId The only precise publisher; Forbidden to be naked
        // subId Yes conversation/sessions-index/workspace-config The network.
        owner.requireV4Gateway().unsubscribe(request.params);
        return {};
      }
      // ── The page query (Independent branches, easy to merge with the shift shift)──
      case V4_METHODS.conversationRowsRange:
        return await owner.requireV4Gateway().rowsRange(request.params);
      case V4_METHODS.conversationPlans:
        return await owner.requireV4Gateway().plans(request.params);
      case V4_METHODS.backgroundBashOutput:
        return await owner.requireV4Gateway().backgroundBashOutput(request.params);
      case V4_METHODS.conversationFileChanges:
        return await owner.requireV4Gateway().fileChanges(request.params);
      case V4_METHODS.conversationFileRewindPreview:
        return await owner.requireV4Gateway().fileRewindPreview(request.params);
      // Checkpoint tree (specs/checkpoints.md): read-only queries.
      case V4_METHODS.conversationCheckpoints:
        return await owner.requireV4Gateway().checkpoints(request.params);
      case V4_METHODS.conversationCheckpointRestorePreview:
        return await owner.requireV4Gateway().checkpointRestorePreview(request.params);
      case V4_METHODS.conversationCheckpointFileState:
        return await owner.requireV4Gateway().checkpointFileState(request.params);
      // workflow run Event log splits (read-only, stateless, time-consuming re-enhancement safe; new methods are naturally slanted secure).
      case V4_METHODS.conversationWorkflowRunEvents:
        return await owner.requireV4Gateway().workflowRunEvents(request.params);
      // dwf run Request after re-establishment (request after reactivation)
      case V4_METHODS.conversationWorkflowRuns:
        return await owner.requireV4Gateway().workflowRuns(request.params);
      case V4_METHODS.conversationRepairBoundary:
        return owner.requireV4Gateway().repairBoundary(request.params);
      case V4_METHODS.conversationRepairReceipts:
        return await owner.requireV4Gateway().repairReceipts(request.params);
      // dwf The three pages of the user’s face product. co-family: only reading, no status,
      // re-establishment of safety; ArtifactRead The authorized on the host port side, the gateway is only the school parameters and the blocks.
      case V4_METHODS.conversationWorkflowRunArtifacts:
        return await owner.requireV4Gateway().workflowRunArtifacts(request.params);
      case V4_METHODS.conversationWorkflowRunArtifactData:
        return await owner.requireV4Gateway().workflowRunArtifactData(request.params);
      case V4_METHODS.conversationWorkflowRunArtifactRead:
        return await owner.requireV4Gateway().workflowRunArtifactRead(request.params);
      // dwf workspace transcript Two of them read, family.
      case V4_METHODS.conversationWorkflowRunWorkspace:
        return await owner.requireV4Gateway().workflowRunWorkspace(request.params);
      case V4_METHODS.conversationWorkflowRunNodeResult:
        return await owner.requireV4Gateway().workflowRunNodeResult(request.params);
      // Additions can only be small RPC transaction, Prohibited full-data attachment/put The Single.
      case V4_METHODS.attachmentBegin:
        return await owner.requireV4Gateway().attachmentBegin(request.params);
      case V4_METHODS.attachmentChunk:
        return await owner.requireV4Gateway().attachmentChunk(request.params);
      case V4_METHODS.attachmentCommit:
        return await owner.requireV4Gateway().attachmentCommit(request.params);
      case V4_METHODS.attachmentAbort:
        await owner.requireV4Gateway().attachmentAbort(request.params);
        return {};
      case V4_METHODS.attachmentRead:
        return await owner.requireV4Gateway().attachmentRead(request.params);
      case V4_METHODS.conversationAttachmentRead:
        return await owner.requireV4Gateway().conversationAttachmentRead(request.params);
      case V4_METHODS.conversationAttachmentStat:
        return await owner.requireV4Gateway().conversationAttachmentStat(request.params);
      case V4_METHODS.attachmentPreviewSource:
        return await owner.requireV4Gateway().attachmentPreviewSource(request.params);
      // ── usage query (additive): with the old usage/stats, session/usage Access to the same data
      // The layer (usage store only to change v4 name of space — without v4Gateway (no session projection dependent)
      // Not old op The Old Bridge (Old Bridge) case Remove the old word (Old) host The version is compatible).──
      case V4_METHODS.usageStats:
        return await getUsageStats(owner.context, request.params);
      case V4_METHODS.conversationUsage:
        return await getTaskTokenUsage(owner.context, request.params);
      case V4_METHODS.command:
        return owner.requireV4Gateway().handleCommand(request.params);
      case V4_METHODS.commandsQuery:
        return owner.requireV4Gateway().queryCommands(request.params);
    default:
      throw new ProtocolRequestError(-32601, `Method not found: ${request.method}`);
  }
}
