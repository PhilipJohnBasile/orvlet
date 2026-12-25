// Durable operation phases live in AutomationRepo; the session owner holds immutable receipts.
import type { AutomationRepo } from "@orvlet/services/session/automationRepo";
import type { IOrvletTaskService } from "@orvlet/services/session/orvletTaskService";
import type { ScheduledAdmission } from "@orvlet/shared/scheduled-delivery";
export class ScheduledAdmissionUncertainError extends Error {
  constructor(readonly operationId: string, options?: ErrorOptions) {
    super("The scheduled operation must be reconciled with its original session owner before another run.",options);
    this.name="ScheduledAdmissionUncertainError";
  }
}
export async function deliverDurableCronPrompt(input: {
  repo: Pick<AutomationRepo,"reserveContextOperation"|"authorizeContextOperation"|"settleContextOperation"|"validateContextOperation"|"rejectUnsubmittedContextOperation">;
  service: Pick<IOrvletTaskService,"prepareScheduledTask"|"queryScheduledPrompt"|"admitScheduledPrompt"|"rejectScheduledPrompt">;
  reservation: Parameters<AutomationRepo["reserveContextOperation"]>[0];
  onTaskReady?: (task: {taskId:string;existing:boolean;expectedInputId:string;remoteSessionId?:string})=>void;
}):Promise<{taskId:string;existing:boolean}> {
  const saved=await input.repo.reserveContextOperation(input.reservation),op=saved.operation;
  const task={taskId:op.reservation.taskId,existing:!op.reservation.allowCreate};
  if(saved.phase==="rejected")throw new RejectedScheduledAdmission();
  const finish=async(disposition:ScheduledAdmission)=>{
    if(disposition==="unknown")throw new Error("The session owner returned no definitive scheduled receipt.");
    await input.repo.settleContextOperation(op.operationId,disposition);
    if(disposition==="rejected")throw new RejectedScheduledAdmission();
    return task;
  };
  try{
    let allowCreate=saved.phase==="reserved";
    if(allowCreate){
      try{await input.repo.validateContextOperation(op.operationId);}
      catch(error){
        if((error as {code?:string}).code!=="SCHEDULED_OPERATION_STALE")throw error;
        // Only the repository's reserved→rejected CAS proves no authorization can race this.
        if(await input.repo.rejectUnsubmittedContextOperation(op.operationId))throw new RejectedScheduledAdmission();
        allowCreate=false;
      }
    }
    await input.service.prepareScheduledTask(allowCreate?op:{...op,reservation:{...op.reservation,allowCreate:false}});
    input.onTaskReady?.({...task,expectedInputId:op.promptCommandId,remoteSessionId:op.reservation.remoteSessionId});
    const known=await input.service.queryScheduledPrompt(op);
    if(known!=="unknown")return await finish(known);
    if(saved.phase==="accepted")throw new Error("An accepted operation without its owner receipt cannot be replayed.");
    try{await input.repo.authorizeContextOperation(op.operationId);}
    catch{
      // A prior unknown query is not proof of rejection: another owner may have admitted since.
      // Fence against acceptance on the same owner-held SQLite key and use the winning fact.
      return await finish(await input.service.rejectScheduledPrompt(op));
    }
    return await finish(await input.service.admitScheduledPrompt(op));
  }catch(error){
    if(error instanceof RejectedScheduledAdmission)throw error;
    throw new ScheduledAdmissionUncertainError(op.operationId,{cause:error});
  }
}
class RejectedScheduledAdmission extends Error {
  constructor(){super("The scheduled prompt was rejected before admission. A later explicit run is required.");}
}
