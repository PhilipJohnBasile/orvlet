// A scheduled prompt's receipt is written under Core's reservation, before execution is queued.
import { isDeepStrictEqual } from "node:util";
import type { SessionId, SessionStorePort } from "@orvlet/contracts";
import type { CommandAck, CommandKey } from "@orvlet/shared/orvlet-protocol-v4";
import { scheduledAdmissionReceiptSchema, scheduledRunOperationSchema, type ScheduledRunOperation } from "@orvlet/shared/scheduled-delivery";
import { durableScheduledTaskReservation, SCHEDULED_TASK_RESERVATION_ENTRY } from "./scheduled-task-owner.js";
export const SCHEDULED_ADMISSION_ENTRY = "scheduled/prompt_admission";

async function appendDisposition(store: SessionStorePort | undefined, operation: ScheduledRunOperation, disposition:"accepted"|"rejected", assertCurrent:()=>void): Promise<void> {
  const op=scheduledRunOperationSchema.parse(operation), r=op.reservation;
  if (!store?.sessionEntries || !store.appendSessionEntryOnce) throw new Error("Durable scheduled admission storage is unavailable.");
  const sessionID=r.taskId as SessionId;
  const taskMarker=(await store.sessionEntries({sessionID,type:SCHEDULED_TASK_RESERVATION_ENTRY}))[0];
  const expected = durableScheduledTaskReservation(r);
  if (!taskMarker || !isDeepStrictEqual(durableScheduledTaskReservation(taskMarker.data),expected)) throw new Error("The scheduled task reservation is missing or different.");
  const existing=await lookupScheduledAdmission(store,{sessionId:r.taskId,commandId:op.promptCommandId});
  if (existing) throw new Error("The scheduled prompt was already admitted.");
  const now=Date.now();
  const session=await store.getSession(sessionID);
  if (!session) throw new Error("The scheduled task no longer exists.");
  const inserted=await store.appendSessionEntryOnce({entry:{id:`scheduled-admission:${r.taskId}:${op.promptCommandId}`,sessionID,
    type:SCHEDULED_ADMISSION_ENTRY,touchSession:false,time:{created:now,updated:now},data:{operation:op,disposition}},expectedDirectory:r.workspacePath,expectedWorkspaceKey:r.workspaceKey,expectedBranchGeneration:session.revert?.branchGeneration ?? 0}, {assertCurrent});
  if (!inserted) throw new Error("The scheduled prompt was already admitted.");
}
export async function persistScheduledAdmission(store:SessionStorePort|undefined,op:ScheduledRunOperation,assertCurrent:()=>void=()=>{}):Promise<void>{
  await appendDisposition(store,op,"accepted",assertCurrent);
}
/** An immutable rejection competes with acceptance on the same SQLite key. */
export async function persistScheduledRejection(store:SessionStorePort|undefined,op:ScheduledRunOperation,assertCurrent:()=>void=()=>{}):Promise<void>{
  try{await appendDisposition(store,op,"rejected",assertCurrent);}
  catch(error){if(!await lookupScheduledAdmission(store,{sessionId:op.reservation.taskId,commandId:op.promptCommandId}))throw error;}
}
export async function lookupScheduledAdmission(store: SessionStorePort | undefined,key: CommandKey): Promise<CommandAck|null> {
  if (!key.sessionId || !store?.sessionEntries) return null;
  const entry=(await store.sessionEntries({sessionID:key.sessionId as SessionId,type:SCHEDULED_ADMISSION_ENTRY}))
    .find(e=>e.id===`scheduled-admission:${key.sessionId}:${key.commandId}`);
  if (!entry) return null;
  const receipt=scheduledAdmissionReceiptSchema.parse(entry.data),op=receipt.operation;
  if (op.promptCommandId!==key.commandId || op.reservation.taskId!==key.sessionId) throw new Error("Invalid stored scheduled admission identity.");
  if(receipt.disposition==="rejected")return {commandId:key.commandId,status:"failed",reasonCode:"guard.scheduledRejected",revisionAtDecision:0};
  return {commandId:key.commandId,status:"accepted",reasonCode:"receipt.scheduledAccepted",revisionAtDecision:0,
    result:{type:"inputAccepted",delivery:"startNow",inputId:op.promptCommandId}};
}
