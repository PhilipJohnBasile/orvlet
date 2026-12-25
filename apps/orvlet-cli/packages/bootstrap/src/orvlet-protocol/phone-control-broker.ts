import type { PhoneControlPort } from "@orvlet/contracts";
import { orvletProtocolMethods } from "@orvlet/shared";
import {
  orvletPhoneControlExecuteResultSchema,
  orvletPhoneControlReadableResultSchema,
} from "@orvlet/shared/phone-control";
import { requireSession, type OrvletProtocolAgentServerContext } from "./server-types.js";

/**
 * ProtocolPhoneControlBroker — the agent-side PhoneControlPort (row 1706,
 * specs/orvlet-engine-tensorfold-rows-1702-1706.md). Each command is one
 * `interaction/phoneControlExecute` request to the owning Local Host, which holds the grant,
 * re-reads the phone and dispatches. The runtime never talks to the device.
 */
export function createProtocolPhoneControlBroker(context: OrvletProtocolAgentServerContext): PhoneControlPort {
  const workspaceOf = (sessionId: string) => {
    const record = requireSession(context, sessionId);
    const workspaceIdentity = record.workspace.workspaceIdentity?.trim() || undefined;
    const remoteSessionId = record.workspace.remoteSessionId?.trim() || undefined;
    return {
      sessionId,
      workspacePath: record.workspace.workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
    };
  };
  return {
    async execute({ sessionId, command, signal }) {
      return await context.requestClient(
        orvletProtocolMethods.interactionPhoneControlExecute,
        { ...workspaceOf(sessionId), command },
        orvletPhoneControlExecuteResultSchema,
        signal ? { signal } : {},
      );
    },
    async isSessionReadable({ sessionId, targetSessionId }) {
      const result = await context.requestClient(
        orvletProtocolMethods.interactionPhoneControlReadable,
        { ...workspaceOf(sessionId), targetSessionId },
        orvletPhoneControlReadableResultSchema,
        {},
      );
      return result.readable;
    },
  };
}
