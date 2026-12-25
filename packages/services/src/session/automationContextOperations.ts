import { automationTriggerForcesAskMode } from "@orvlet/shared/automation-event-trigger";
// AutomationRepo's durable operation transitions. The repository remains the sole schedule owner.
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { scheduledOutputSchema, scheduledRunOperationSchema, type ScheduledRunOperation, type ScheduledOperationRecord } from "@orvlet/shared/scheduled-delivery";

type Schedule = {
  automation_id: string; context_instance_id: string | null; context_revision: string;
  workspace_key: string; workspace_path: string; workspace_identity: string | null;
  context_mode: string; target_task_id: string | null; context_task_id: string | null;
  context_task_token: string | null; context_operation_id: string | null;
  output_schema: string | null;
  event_trigger: string | null; agent_profile: string | null; execution_target: string | null; idle_conditions: string | null; extra_projects: string | null;
};
export function readScheduledOutputSchema(raw: string | null): ScheduledRunOperation["outputSchema"] {
  return raw === null ? undefined : scheduledOutputSchema.parse(JSON.parse(raw));
}

function schedule(db: DatabaseSync, id: string): Schedule | undefined {
  return db.prepare("SELECT * FROM automations WHERE automation_id=?").get(id) as Schedule | undefined;
}
export function readContextOperation(db: DatabaseSync, operationId: string): ScheduledOperationRecord | null {
  const row = db.prepare("SELECT phase,operation_json FROM automation_context_operations WHERE operation_id=?").get(operationId) as {phase: ScheduledOperationRecord["phase"]; operation_json: string} | undefined;
  return row ? { phase: row.phase, operation: scheduledRunOperationSchema.parse(JSON.parse(row.operation_json)) } : null;
}
function valid(db: DatabaseSync, op: ScheduledRunOperation): Schedule {
  const row = schedule(db, op.reservation.automationId);
  if (!row || row.context_instance_id !== op.reservation.instanceId || row.context_revision !== op.revision ||
      row.workspace_key !== op.reservation.workspaceKey || row.workspace_path !== op.reservation.workspacePath ||
      (row.workspace_identity?.trim() || undefined) !== op.reservation.workspaceIdentity ||
      (row.target_task_id && row.target_task_id !== op.reservation.taskId)) throw Object.assign(new Error("The scheduled operation no longer matches its schedule revision or project."),{code:"SCHEDULED_OPERATION_STALE"});
  const tombstone = db.prepare("SELECT 1 FROM tasks WHERE workspace_key=? AND task_id=? AND deleted=1").get(row.workspace_key, op.reservation.taskId);
  if (tombstone) throw Object.assign(new Error("The scheduled operation's task was deleted."),{code:"SCHEDULED_OPERATION_STALE"});
  return row;
}
export function reserveContextOperation(db: DatabaseSync, input: {
  automationId: string; operationId: string; revision: string; workspaceKey: string;
  remoteSessionId?: string; prompt: string; modelSelection: ScheduledRunOperation["modelSelection"]; mode?: ScheduledRunOperation["mode"];
}): ScheduledOperationRecord {
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = readContextOperation(db, input.operationId);
    if (existing) {
      const current=schedule(db,input.automationId);
      if (!current || current.context_instance_id!==existing.operation.reservation.instanceId) throw new Error("The scheduled operation belongs to a deleted or replaced schedule.");
      if (existing.operation.reservation.automationId !== input.automationId || existing.operation.reservation.workspaceKey !== input.workspaceKey || existing.operation.reservation.remoteSessionId !== input.remoteSessionId) throw new Error("The scheduled operation identity does not match its original project.");
      // Accepted/uncertain replay uses frozen input, never a newer editor/request payload.
      db.exec("COMMIT"); return existing;
    }
    const row = schedule(db, input.automationId);
    if (!row || row.workspace_key !== input.workspaceKey || row.context_revision !== input.revision) throw new Error("The schedule changed before operation reservation.");
    if (row.context_operation_id) throw new Error("A previous scheduled operation must be reconciled before another run.");
    if(!row.target_task_id && row.context_task_id){
      const unfinished=db.prepare(`SELECT 1 FROM automation_context_operations o
        LEFT JOIN automation_runs r ON r.run_id=o.operation_id
        WHERE o.automation_id=? AND o.instance_id=? AND o.phase='accepted'
        AND json_extract(o.operation_json,'$.reservation.taskId')=?
        AND (r.outcome IS NULL OR r.outcome='running') LIMIT 1`)
        .get(row.automation_id,row.context_instance_id,row.context_task_id);
      if(unfinished)throw new Error("The first scheduled run must finish before another run can reserve its task.");
    }
    const contextMode=row.context_mode ?? (row.target_task_id ? "one-continuing-task" : "new-task-every-run");
    if (!["one-continuing-task", "fresh-provider-session-every-run-in-one-task"].includes(contextMode) || automationTriggerForcesAskMode(row.event_trigger?JSON.parse(row.event_trigger).kind:undefined) || row.agent_profile || row.execution_target || row.idle_conditions || (row.extra_projects && JSON.parse(row.extra_projects).length)) throw new Error("This schedule does not support stable context operations.");
    const instanceId = row.context_instance_id ?? randomUUID();
    const taskId = row.target_task_id ?? row.context_task_id ?? `session_${randomUUID()}`;
    const token = row.context_task_token ?? randomUUID();
    const outputSchema = readScheduledOutputSchema(row.output_schema);
    const operation = scheduledRunOperationSchema.parse({
      operationId: input.operationId, revision: input.revision, promptCommandId: input.operationId,
      reservation: { automationId: input.automationId, instanceId, taskId, taskReservationId: token,
        workspaceKey: row.workspace_key, workspacePath: row.workspace_path,
        ...(row.workspace_identity?.trim() ? {workspaceIdentity: row.workspace_identity.trim()} : {}),
        ...(input.remoteSessionId ? {remoteSessionId: input.remoteSessionId} : {}), allowCreate: !row.target_task_id },
      prompt: input.prompt, modelSelection: input.modelSelection, mode: input.mode, contextMode,
      ...(outputSchema ? { outputSchema } : {}),
    });
    // The task tombstone fence runs before either database can create/admit anything.
    db.prepare("UPDATE automations SET context_instance_id=?,context_task_id=?,context_task_token=?,context_operation_id=? WHERE automation_id=?")
      .run(instanceId,taskId,token,input.operationId,input.automationId);
    valid(db, operation);
    db.prepare("INSERT INTO automation_context_operations(operation_id,automation_id,instance_id,phase,operation_json,updated_at) VALUES(?,?,?,?,?,?)").run(input.operationId,input.automationId,instanceId,"reserved",JSON.stringify(operation),Date.now());
    db.exec("COMMIT"); return { operation, phase: "reserved" };
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
export function authorizeContextOperation(db: DatabaseSync, operationId: string): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const saved = readContextOperation(db,operationId);
    if (!saved || saved.phase === "rejected" || saved.phase === "accepted") throw new Error("The scheduled operation is already settled or missing.");
    valid(db,saved.operation);
    db.prepare("UPDATE automation_context_operations SET phase='admitting',updated_at=? WHERE operation_id=?").run(Date.now(),operationId);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
/** Call only with a definitive owner receipt; transport failures leave the operation unresolved. */
export function settleContextOperation(db: DatabaseSync, operationId: string, disposition: "accepted" | "rejected"): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const saved = readContextOperation(db,operationId);
    if (!saved) throw new Error("The scheduled operation is missing.");
    if (disposition === "accepted" && saved.phase !== "admitting" && saved.phase !== "accepted") throw new Error("The scheduled operation has not reached admission authorization.");
    if (saved.phase === "accepted" && disposition !== "accepted") throw new Error("An admitted scheduled operation cannot be released as rejected.");
    const op = saved.operation;
    try { valid(db,op); } catch(error) {
      if ((error as {code?:string}).code!=="SCHEDULED_OPERATION_STALE") throw error;
      // Retain the terminal receipt without resurrecting a stale schedule.
    }
    // Admission preserves the provisional reservation; only terminal success binds it.
    db.prepare("UPDATE automation_context_operations SET phase=?,updated_at=? WHERE operation_id=?").run(disposition,Date.now(),operationId);
    if(disposition==="accepted"){
      const terminal=db.prepare("SELECT outcome FROM automation_runs WHERE run_id=?").get(operationId) as {outcome:string}|undefined;
      if(terminal?.outcome)settleFirstSuccessfulTask(db,operationId,terminal.outcome);
    }
    // Accepted work stays discoverable until once-only scheduler accounting commits.
    if (disposition === "rejected") db.prepare("UPDATE automations SET context_operation_id=NULL WHERE automation_id=? AND context_instance_id=? AND context_operation_id=?").run(op.reservation.automationId,op.reservation.instanceId,operationId);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
export function pendingContextOperation(db: DatabaseSync, automationId: string): ScheduledOperationRecord | null {
  const row = schedule(db,automationId);
  return row?.context_operation_id ? readContextOperation(db,row.context_operation_id) : null;
}

export function validateContextOperation(db: DatabaseSync, operationId: string): void {
  const saved=readContextOperation(db,operationId);
  if (!saved) throw new Error("The scheduled operation is missing.");
  valid(db,saved.operation);
}

/** Inside markDispatched's existing owner transaction: deduplicate the same admitted run. */
export function claimContextSettlement(db:DatabaseSync,operationId:string,automationId:string,now:number):boolean {
  const saved=readContextOperation(db,operationId);
  if(!saved || saved.phase!=="accepted" || saved.operation.reservation.automationId!==automationId) throw new Error("The scheduled admission is not accepted.");
  const changed=db.prepare("UPDATE automation_context_operations SET scheduler_settled_at=? WHERE operation_id=? AND scheduler_settled_at IS NULL").run(now,operationId);
  if(!changed.changes)return false;
  db.prepare("UPDATE automations SET context_operation_id=NULL WHERE automation_id=? AND context_instance_id=? AND context_operation_id=?")
    .run(automationId,saved.operation.reservation.instanceId,operationId);
  db.prepare("UPDATE automation_runs SET dispatch_status='dispatched',error=CASE WHEN outcome IS NOT NULL AND outcome<>'running' THEN error ELSE NULL END,session_id=COALESCE(session_id,?),updated_at=? WHERE run_id=?")
    .run(saved.operation.reservation.taskId,now,operationId);
  try{valid(db,saved.operation);}catch(error){
    if((error as {code?:string}).code!=="SCHEDULED_OPERATION_STALE")throw error;
    return false;
  }
  return true;
}

/** A reserved operation has no provider authorization. The phase CAS closes that race. */
export function rejectUnsubmittedContextOperation(db:DatabaseSync,operationId:string):boolean{
  db.exec("BEGIN IMMEDIATE");
  try{
    const saved=readContextOperation(db,operationId);
    if(!saved || saved.phase!=="reserved"){db.exec("COMMIT");return false;}
    db.prepare("UPDATE automation_context_operations SET phase='rejected',updated_at=? WHERE operation_id=? AND phase='reserved'").run(Date.now(),operationId);
    db.prepare("UPDATE automations SET context_operation_id=NULL WHERE automation_id=? AND context_instance_id=? AND context_operation_id=?")
      .run(saved.operation.reservation.automationId,saved.operation.reservation.instanceId,operationId);
    db.exec("COMMIT");return true;
  }catch(error){db.exec("ROLLBACK");throw error;}
}

/** Inside the existing terminal-outcome transaction; admission alone never binds a task. */
export function settleFirstSuccessfulTask(db:DatabaseSync,operationId:string,outcome:string):void {
  const saved=readContextOperation(db,operationId);
  if(!saved || saved.phase!=="accepted")return;
  const op=saved.operation;
  let row:Schedule;
  try{row=valid(db,op);}catch(error){
    if((error as {code?:string}).code!=="SCHEDULED_OPERATION_STALE")throw error;
    return;
  }
  if(row.target_task_id || row.context_task_id!==op.reservation.taskId ||
      row.context_task_token!==op.reservation.taskReservationId)return;
  if(outcome==="succeeded"){
    db.prepare("UPDATE automations SET target_task_id=? WHERE automation_id=? AND target_task_id IS NULL")
      .run(op.reservation.taskId,op.reservation.automationId);
  }else if(outcome==="failed" || outcome==="stopped"){
    // Preserve a shared provisional task until every other admitted/reserved run is known terminal.
    const active=db.prepare(`SELECT 1 FROM automation_context_operations o
      LEFT JOIN automation_runs r ON r.run_id=o.operation_id
      WHERE o.automation_id=? AND o.instance_id=? AND o.operation_id<>?
      AND json_extract(o.operation_json,'$.reservation.taskId')=?
      AND (o.phase IN ('reserved','admitting') OR
        (o.phase='accepted' AND (r.outcome IS NULL OR r.outcome='running'))) LIMIT 1`)
      .get(op.reservation.automationId,op.reservation.instanceId,operationId,op.reservation.taskId);
    if(!active)db.prepare("UPDATE automations SET context_task_id=NULL,context_task_token=NULL WHERE automation_id=? AND target_task_id IS NULL")
      .run(op.reservation.automationId);
  }
}
