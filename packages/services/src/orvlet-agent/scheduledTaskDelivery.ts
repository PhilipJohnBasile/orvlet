import { randomUUID } from "node:crypto";
import { createOrvletAgentConnectionScope } from "./orvletAgentConnectionScope.js";
// Uses the existing session owner and CommandInbox. No prompt fallback or implicit new task ID.
import { scheduledSubmissionState, type ScheduledRunOperation, type ScheduledAdmission } from "@orvlet/shared/scheduled-delivery";
import { type OrvletSessionMode, type OrvletSessionStateSnapshot } from "@orvlet/shared";
import type { IOrvletAgentService } from "./orvletAgent.js";
import { createHostCommandEnvelope } from "./orvletV4HostCommand.js";
import type { IOrvletTaskService } from "../session/orvletTaskService.js";
import type { CommandAck } from "@orvlet/shared/orvlet-protocol-v4";
function disposition(ack: CommandAck | "unknown" | undefined): ScheduledAdmission {
  if (!ack || ack === "unknown") return "unknown";
  if (ack.reasonCode === "receipt.scheduledAccepted") return "accepted";
  if (ack.reasonCode === "guard.scheduledRejected") return "rejected";
  if (ack.reasonCode === "fault.command.queryUnavailable") throw new Error("The scheduled admission receipt is temporarily unavailable.");
  return "unknown";
}
export function createScheduledTaskDeliveryMethods(input: {
  agent: IOrvletAgentService;
  toMode: (mode: ScheduledRunOperation["mode"]) => OrvletSessionMode | undefined;
  observing?: (operation: ScheduledRunOperation) => void;
  prepared: (snapshot: OrvletSessionStateSnapshot, operation: ScheduledRunOperation) => Promise<void>;
}): Pick<IOrvletTaskService,"prepareScheduledTask"|"queryScheduledPrompt"|"admitScheduledPrompt"|"rejectScheduledPrompt"|"queryScheduledPromptCompletion"> {
  const route=(op:ScheduledRunOperation)=>({workspacePath:op.reservation.workspacePath,workspaceIdentity:op.reservation.workspaceIdentity,remoteSessionId:op.reservation.remoteSessionId});
  const query=async(op:ScheduledRunOperation):Promise<ScheduledAdmission>=>{
    const scope = createOrvletAgentConnectionScope(input.agent, {
      connectionId: `scheduled-receipt-${randomUUID()}`,
      clientMode: "desktop-continuous",
      role: "trusted-host-relay",
    });
    try {
      const result = await scope.service.queryConversationCommandsV4({ ...route(op),
        commands: [{ sessionId: op.reservation.taskId, commandId: op.promptCommandId }] });
      return disposition(result.results[0]?.result);
    } finally {
      await scope.dispose();
    }
  };
  const reject=async(op:ScheduledRunOperation):Promise<ScheduledAdmission>=>{
    await input.agent.sendConversationCommandV4({...route(op),envelope:createHostCommandEnvelope({type:"fenceScheduledInput",sessionId:op.reservation.taskId,
      commandId:`${op.promptCommandId}:fence`,payload:{operation:op}})});
    return query(op);
  };
  return {
    rejectScheduledPrompt:reject,
    async queryScheduledPromptCompletion(op) {
      input.observing?.(op);
      const scope = createOrvletAgentConnectionScope(input.agent, {
        connectionId: `scheduled-completion-${randomUUID()}`,
        clientMode: "desktop-continuous", role: "trusted-host-relay",
      });
      try {
        let beforeRowId: number | undefined;
        let epoch: string | undefined;
        let revision: number | undefined;
        // Explicit recovery only; initial index snapshots never emit historical terminal edges.
        for (let page = 0; page < 10; page++) {
          const result = await scope.service.conversationRowsRangeV4({...route(op), sessionId: op.reservation.taskId,
            runtimePolicy: "existing-only", limit: 200, ...(beforeRowId === undefined ? {} : {beforeRowId})});
          if (epoch !== undefined && (result.atLogEpoch !== epoch || result.atRevision !== revision)) return null;
          epoch = result.atLogEpoch; revision = result.atRevision;
          const header = result.rows.find(row => row.kind === "turnHeader" && row.sourceCommandId === op.promptCommandId);
          if (header?.kind === "turnHeader") {
            if (header.state === "running") return null;
            return { taskId: op.reservation.taskId, ...route(op), inputId: op.promptCommandId,
              turnId: header.turnId, turnSequence: header.createdAtSeq,
              outcome: header.state === "failed" ? "failed" : header.state === "completedInterrupted" ? "stopped" : "succeeded" };
          }
          if (!result.hasMore || result.rows.length === 0) return null;
          const next = Math.min(...result.rows.map(row => row.rowId));
          if (beforeRowId !== undefined && next >= beforeRowId) return null;
          beforeRowId = next;
        }
        return null;
      } finally { await scope.dispose(); }
    },
    async prepareScheduledTask(op) {
      const snapshot=await input.agent.createSession({...route(op),sessionId:op.reservation.taskId,
        scheduledTask:op.reservation,model:op.modelSelection,mode:input.toMode(op.mode),persistence:"immediate",titleGenerationEnabled:false});
      if (snapshot.session.sessionId!==op.reservation.taskId) throw new Error("The owner returned a different scheduled task.");
      await input.prepared(snapshot,op);
    },
    queryScheduledPrompt:query,
    async admitScheduledPrompt(op) {
      const state=scheduledSubmissionState(op.mode);
      const ack=await input.agent.sendConversationCommandV4({...route(op),clientMode:"desktop-continuous",
        envelope:createHostCommandEnvelope({type:"sendText",sessionId:op.reservation.taskId,commandId:op.promptCommandId,
          payload:{text:op.prompt,scheduledOperation:op,automationId:op.reservation.automationId,modelSelection:op.modelSelection,
            ...(op.mode!==undefined?{mode:state.mode,planEnabled:state.planEnabled}:{}),
            ...(op.contextMode==="fresh-provider-session-every-run-in-one-task"?{freshProviderSession:true}: {}),
            ...(op.outputSchema ? { outputSchema: op.outputSchema } : {})}})});
      // The owner receipt wins over a transient gateway failure after Core reserved the input.
      const receipt=await query(op);
      return receipt!=="unknown"?receipt:(ack.status==="failed"||ack.status==="rejected"?reject(op):"unknown");
    },
  };
}
