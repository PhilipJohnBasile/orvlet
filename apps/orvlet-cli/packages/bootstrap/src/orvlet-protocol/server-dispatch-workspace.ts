import { CHANGE_REVIEW_METHOD } from "@orvlet/shared/change-review";
import { ROOM_TURN_APPROVAL_METHOD, ROOM_TURN_METHOD } from "@orvlet/shared/model-rooms";
import { reviewWorkspaceChanges } from "./change-review-operation.js";
import { runWorkspaceRoomTurn } from "./room-turn-operation.js";
import {
  orvletProtocolMethods,
  orvletWorkspaceHookTrustGrantParamsSchema,
  type OrvletProtocolRequest,
} from "@orvlet/shared";
import { refreshFolderTrustHookPolicy } from "../app/folder-trust-hook-policy.js";
import { generateWorkspaceText } from "./server-operations.js";
import { readWorkspacePresentation } from "./workspace-model-runtime.js";
import { updateInteractionPreferences } from "./interaction-preferences.js";
import { updateModelIoPreferences } from "./model-io-preferences.js";
import { updateCompactionPreferences } from "./compaction-preferences.js";
import { updateDynamicWorkflowPolicy } from "./dynamic-workflow-policy.js";
import { grantWorkspaceHookTrustForProtocol } from "./workspace-hook-trust.js";
import { ProtocolRequestError, type OrvletProtocolSessionRecord } from "./server-types.js";
import { handlePowerResumed, parsePowerResumedParams } from "./turn-interruption-host.js";
import type { ProtocolDispatchOwner } from "./server-operation-contracts.js";

export async function dispatchWorkspaceProtocolRequest(owner: ProtocolDispatchOwner, request: OrvletProtocolRequest) {
  switch (request.method) {
      case orvletProtocolMethods.workspaceReadPresentation:
        return await readWorkspacePresentation(owner.context, request.params);
      case orvletProtocolMethods.workspaceHookTrustGrant: {
        await refreshFolderTrustHookPolicy(owner.context.deps.workspaceHookPolicyProvider);
        const grantResult = await grantWorkspaceHookTrustForProtocol(request.params, {
          appVersion: owner.context.deps.version,
          policyProvider: owner.context.deps.workspaceHookPolicyProvider,
        });
        if (grantResult.accepted) {
          await notifyWorkspaceHookTrustGrantSessions({
            // dispatch The layer params is a weak type; grant Within is the same schema parse Go here, here
            // safeParse Just to remove workspaceKey To match, failure means to go over the notification (defense, normal must succeed).
            grantedWorkspaceKey: orvletWorkspaceHookTrustGrantParamsSchema.safeParse(request.params)
              .success
              ? orvletWorkspaceHookTrustGrantParamsSchema.parse(request.params).workspace
                  .workspaceKey
              : undefined,
            sessions: owner.context.sessions,
          });
        }
        return grantResult;
      }
      case orvletProtocolMethods.workspaceUpdateInteractionPreferences:
        return await updateInteractionPreferences(owner.context, request.params);
      case orvletProtocolMethods.workspaceUpdateModelIoPreferences:
        return await updateModelIoPreferences(owner.context, request.params);
      case orvletProtocolMethods.workspaceUpdateCompactionPreferences:
        return await updateCompactionPreferences(owner.context, request.params);
      case orvletProtocolMethods.workspaceUpdateDynamicWorkflowPolicy:
        return await updateDynamicWorkflowPolicy(owner.context, request.params);
      case orvletProtocolMethods.workspaceGenerateText:
        return await owner.withWorkspaceGenerateTextSignal(request, (signal) =>
          generateWorkspaceText(owner.context, request.params, signal),
        );
      case orvletProtocolMethods.workspaceCancelGenerateText:
        return owner.cancelWorkspaceGenerateText(request.params);
      // The Mac woke from sleep (specs/interrupted-turns.md).
      case orvletProtocolMethods.workspacePowerResumed:
        return handlePowerResumed(owner.context, parsePowerResumedParams(request.params));
      // Review changes (specs/change-review.md): cancelled through workspace/cancelGenerateText.
      // Rooms (specs/model-rooms.md): cancelled through workspace/cancelGenerateText.
      case ROOM_TURN_METHOD:
        return await owner.withWorkspaceGenerateTextSignal(request, (signal) =>
          runWorkspaceRoomTurn(owner.context, request.params, owner.roomTurnApprovals, signal),
        );
      case ROOM_TURN_APPROVAL_METHOD:
        return owner.roomTurnApprovals.answer(request.params);
      case CHANGE_REVIEW_METHOD:
        return await owner.withWorkspaceGenerateTextSignal(request, (signal) =>
          reviewWorkspaceChanges(owner.context, request.params, signal),
        );
    default:
      throw new ProtocolRequestError(-32601, `Method not found: ${request.method}`);
  }
}
/**
 * Trust store coordinator session memory mirror after fallback
 * (loaded only on creation); not automatically updated. Trusted hooks remain rejected, banner pendingCount
 * keeps the old value. After successful pretrust permission workspaceKey, notify all matching active sessions to refresh.
 * Exported independently as a pure measurement function (does not touch the network, produces no events), easy for tests to build the sessions Map directly.
 */
async function notifyWorkspaceHookTrustGrantSessions(input: {
  grantedWorkspaceKey?: string;
  sessions: Map<string, OrvletProtocolSessionRecord>;
}): Promise<void> {
  if (!input.grantedWorkspaceKey) return;
  await Promise.all(
    [...input.sessions.values()]
      .filter((record) => record.workspace.workspaceKey === input.grantedWorkspaceKey)
      .map((record) => record.app.reloadWorkspaceHookTrust()),
  );
}
