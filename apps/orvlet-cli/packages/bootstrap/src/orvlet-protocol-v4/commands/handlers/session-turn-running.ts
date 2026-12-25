import { isDeepStrictEqual } from "node:util";
import { scheduledSubmissionState } from "@orvlet/shared/scheduled-delivery";
import type { CommandPayloadMap } from "@orvlet/shared/orvlet-protocol-v4";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";

/** A turn (or a runtime-owned foreground execution) is running in this session (specs/queued-prompts.md). */
export function isSessionTurnRunning(record: V4SessionRecordView): boolean {
  return Boolean(record.activeAbortController) || Boolean(record.app.runtime?.getActiveForegroundExecutionId?.());
}

/** Fresh scheduled input cannot take over work or discard pending input. Core rechecks at admission. */
export function canStartFreshScheduledRun(host: V4CommandCoreHost, record: V4SessionRecordView, payload: CommandPayloadMap["sendText"]): boolean {
  return !record.app.externalAgent && Boolean(payload.automationId) && !payload.requestedDelivery &&
    !payload.sendNowMode && !payload.context_refs?.length && !isSessionTurnRunning(record) &&
    (host.getQueueLength?.(record.app.sessionId) ?? 0) === 0;
}

/** Identity is checked under CommandInbox before Core can reserve scheduled input. */
export function assertScheduledOperation(record: V4SessionRecordView, payload: CommandPayloadMap["sendText"], commandId: string): void {
  const op=payload.scheduledOperation;
  if (!op) return;
  const state=scheduledSubmissionState(op.mode);
  if (op.promptCommandId!==commandId || op.reservation.taskId!==record.app.sessionId ||
      op.reservation.workspaceKey!==record.workspace.workspaceKey || op.reservation.workspacePath!==record.workspace.workspacePath ||
      op.reservation.workspaceIdentity!==(record.workspace.workspaceIdentity?.trim() || undefined) ||
      payload.text!==op.prompt || payload.automationId!==op.reservation.automationId ||
      !isDeepStrictEqual(payload.modelSelection,op.modelSelection) || payload.mode!==(op.mode===undefined?undefined:state.mode) || payload.planEnabled!==(op.mode===undefined?undefined:state.planEnabled) ||
      payload.modelExecution || payload.repairOwner || payload.heldQueueDisposition || payload.expectedHeldQueueItemIds ||
      Boolean(payload.freshProviderSession)!==(op.contextMode==="fresh-provider-session-every-run-in-one-task") ||
      payload.requestedDelivery || payload.sendNowMode || payload.context_refs?.length || payload.attachments?.length) throw new Error("The scheduled input does not match its reserved operation.");
}
