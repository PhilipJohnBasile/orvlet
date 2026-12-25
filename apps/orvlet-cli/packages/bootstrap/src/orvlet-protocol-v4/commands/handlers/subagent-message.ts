// messageSubagent (specs/agent-teams.md, "Subagent roster actions"): the user's message to one of
// this task's subagents from the desktop roster. The session runtime resolves the subagent by its
// child session id and uses the same path as the model's SendMessage (steer a running agent,
// resume a finished one). It goes through CommandInbox admission like cancelBackgroundWork.
import {
  SUBAGENT_MESSAGE_REJECTED_FAULT_PREFIX,
  type CommandEnvelope,
  type CommandPayloadMap,
  type CommandResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";

class V4SubagentMessageRejectedError extends Error {
  readonly reasonCode: string;
  constructor(reason: string, message: string) {
    super(message);
    this.name = "V4SubagentMessageRejectedError";
    this.reasonCode = `${SUBAGENT_MESSAGE_REJECTED_FAULT_PREFIX}${reason}`;
  }
}

async function messageSubagent(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["messageSubagent"];
  const record = requireRecord(host, envelope.sessionId);
  const result = await record.app.runtime.messageSubagent({
    childSessionId: payload.childSessionId,
    message: payload.message,
    traceContext: record.traceContext,
  });
  if (!result.ok) throw new V4SubagentMessageRejectedError(result.reason, result.message);
  host.logger?.info?.("v4 subagent message delivered", {
    sessionId: record.app.sessionId,
    childSessionId: result.childSessionId,
    delivery: result.delivery,
  });
  return {
    type: "messageSubagent",
    delivery: result.delivery,
    agentId: result.agentId,
    childSessionId: result.childSessionId,
  };
}

export const subagentMessageHandlers = {
  messageSubagent,
  async workerParentBranch(host: V4CommandCoreHost, envelope: CommandEnvelope): Promise<CommandResult> {
    const record = requireRecord(host, envelope.sessionId);
    return { type: "workerParentBranch", branchGeneration: await record.app.runtime.getWorkerParentBranch() };
  },
  async deliverWorkerCompletion(host: V4CommandCoreHost, envelope: CommandEnvelope): Promise<CommandResult> {
    const record = requireRecord(host, envelope.sessionId);
    const payload = envelope.payload as CommandPayloadMap["deliverWorkerCompletion"];
    const child = host.getRecord(payload.childSessionId);
    if (child?.activeAbortController || child?.app.runtime.getActiveTurnInfo() ||
      host.getTurnInterruption?.(payload.childSessionId)?.reason === "ended") {
      return { type: "deliverWorkerCompletion", disposition: "pending" };
    }
    return { type: "deliverWorkerCompletion", disposition: await record.app.runtime.deliverWorkerCompletion(payload) };
  },
};
