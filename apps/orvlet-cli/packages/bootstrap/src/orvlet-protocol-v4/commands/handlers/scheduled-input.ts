// Fences a reserved scheduled input without starting or cancelling provider work.
import type { CommandEnvelope, CommandPayloadMap } from "@orvlet/shared/orvlet-protocol-v4";
import type { V4CommandCoreHost } from "../types.js";
import { requireRecord } from "../record-access.js";
async function fenceScheduledInput(host:V4CommandCoreHost,envelope:CommandEnvelope):Promise<undefined>{
  const op=(envelope.payload as CommandPayloadMap["fenceScheduledInput"]).operation;
  const record=requireRecord(host,envelope.sessionId);
  if(op.reservation.taskId!==record.app.sessionId || op.reservation.workspaceKey!==record.workspace.workspaceKey ||
    op.reservation.workspacePath!==record.workspace.workspacePath || op.reservation.workspaceIdentity!==(record.workspace.workspaceIdentity?.trim()||undefined))throw new Error("The scheduled rejection belongs to another task or project.");
  if(!host.rejectScheduledAdmission)throw new Error("The session owner cannot fence scheduled input.");
  await host.rejectScheduledAdmission(op);return undefined;
}
export const scheduledInputHandlers={fenceScheduledInput};
