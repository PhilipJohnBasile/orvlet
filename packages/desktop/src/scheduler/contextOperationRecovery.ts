// Read-only projection of AutomationRepo's outstanding operation, before misfire/overlap decisions.
import type { AutomationRepo } from "@orvlet/services/session/automationRepo";
import { parseAutomationRunId } from "@orvlet/shared/automation-types";
import type { SchedulerToMainMessage } from "./schedulerProtocol.js";
export async function readContextRecovery(repo:Pick<AutomationRepo,"pendingContextOperation"|"getRun">,automationId:string) {
  const saved=await repo.pendingContextOperation(automationId);
  if(!saved)return null;
  const op=saved.operation,run=await repo.getRun(op.operationId);
  const trigger=run?.trigger ?? parseAutomationRunId(op.operationId)?.trigger ?? "schedule";
  const request:SchedulerToMainMessage={type:"cron-dispatch-request",automationId,runId:op.operationId,
    prompt:op.prompt,modelSelection:op.modelSelection,mode:op.mode,
    workspacePath:op.reservation.workspacePath,workspaceIdentity:op.reservation.workspaceIdentity};
  return {request,trigger,workspaceKey:op.reservation.workspaceKey};
}
