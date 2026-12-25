import { AsyncGateRegistry } from "../orvlet-protocol-v4/command-inbox-gates.js";
// Durable task creation belongs to the session owner. Activation always uses its cold-resume path.
import { isDeepStrictEqual } from "node:util";
import { createTraceId, SESSION_ENTRY_MODEL_SELECTION, type SessionId, type SessionStorePort, type WorkspaceId } from "@orvlet/contracts";
import { scheduledTaskReservationSchema, type ScheduledTaskReservation } from "@orvlet/shared/scheduled-delivery";
import type { ModelSelection, OrvletSessionMode, OrvletWorkspaceRef } from "@orvlet/shared";
import { projectIdFromDirectory } from "../app/paths.js";

export const SCHEDULED_TASK_RESERVATION_ENTRY = "scheduled/task_reservation";
// The current operation owns routing; task identity survives a logical connection replacement.
export function durableScheduledTaskReservation(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { remoteSessionId: _route, allowCreate: _creation, ...identity } = value as Record<string, unknown>;
  return identity;
}

/** Atomic session + reservation marker; a collision can only resume the original exact task. */
export async function ensureScheduledTaskRecord(input: {
  store: SessionStorePort; reservation: ScheduledTaskReservation; workspace: OrvletWorkspaceRef;
  model: ModelSelection; mode?: OrvletSessionMode; version: string;
}): Promise<void> {
  const {store,workspace,model,mode,version} = input;
  const reservation = scheduledTaskReservationSchema.parse(input.reservation);
  if (reservation.workspaceKey !== workspace.workspaceKey || reservation.workspacePath !== workspace.workspacePath ||
      reservation.workspaceIdentity !== (workspace.workspaceIdentity?.trim() || undefined)) throw new Error("The reserved task belongs to another project.");
  const sessionID = reservation.taskId as SessionId;
  const entryData = durableScheduledTaskReservation(reservation);
  const marker = () => store.sessionEntries?.({sessionID,type:SCHEDULED_TASK_RESERVATION_ENTRY});
  const session = await store.getSession(sessionID);
  if (!session) {
    if (!reservation.allowCreate) throw new Error("The bound scheduled task no longer exists.");
    if (!store.createSessionWithEntries) throw new Error("Atomic scheduled task reservation storage is unavailable.");
    const now = Date.now();
    try {
      await store.createSessionWithEntries({
        session: { id:sessionID,projectID:projectIdFromDirectory(workspace.workspacePath),
          workspaceID: workspace.workspaceIdentity as WorkspaceId | undefined,
          traceID:createTraceId(),origin:"app",taskType:"interactive",slug:reservation.taskId,
          directory:workspace.workspacePath,path:workspace.workspacePath,title:"Scheduled task",version,
          ...(mode ? {permission:{mode}} : {}) },
        entries: [
          {id:`scheduled-task:${sessionID}`,sessionID,type:SCHEDULED_TASK_RESERVATION_ENTRY,touchSession:false,time:{created:now,updated:now},data:entryData},
          {id:`${sessionID}:runtime:model_selection`,sessionID,type:SESSION_ENTRY_MODEL_SELECTION,touchSession:false,time:{created:now,updated:now},data:model},
        ],
      });
    } catch (error) {
      // Another connection may have won the same atomic create. Only its exact marker can win.
      const entry = (await marker())?.[0];
      if (!entry || !isDeepStrictEqual(durableScheduledTaskReservation(entry.data), entryData)) throw error;
    }
  }
  const saved = await store.getSession(sessionID);
  if (!saved || (saved.path ?? saved.directory) !== workspace.workspacePath ||
      (saved.workspaceID?.trim() || undefined) !== reservation.workspaceIdentity) throw new Error("The scheduled task's stored project does not match its reservation.");
  let entry = (await marker())?.[0];
  // An explicitly pre-bound legacy task may be adopted; it is never recreated or reconfigured here.
  if (!entry && !reservation.allowCreate && store.appendSessionEntryOnce) {
    const now=Date.now();
    await store.appendSessionEntryOnce({entry:{id:`scheduled-task:${sessionID}`,sessionID,type:SCHEDULED_TASK_RESERVATION_ENTRY,touchSession:false,time:{created:now,updated:now},data:entryData},expectedDirectory:workspace.workspacePath,expectedWorkspaceKey:workspace.workspaceKey,expectedBranchGeneration:saved.revert?.branchGeneration ?? 0},{assertCurrent:()=>{}});
    entry=(await marker())?.[0];
  }
  if (!entry || !isDeepStrictEqual(durableScheduledTaskReservation(entry.data), entryData)) throw new Error("The scheduled task is owned by another reservation.");
}

// Serializes activation through this owner; durable session/entry uniqueness remains in SQLite.
const ownerGates=new WeakMap<object,AsyncGateRegistry>();
export async function withScheduledTaskOwner<T>(owner: object, taskId: string, run:()=>Promise<T>):Promise<T> {
  let gates=ownerGates.get(owner); if (!gates) {gates=new AsyncGateRegistry();ownerGates.set(owner,gates);}
  const release=await gates.acquire(taskId);try{return await run();}finally{release();}
}
