import type { SessionStorePort } from "@orvlet/contracts";
import { unstartedRunRetryCandidate } from "@orvlet/core";
import type { CommandAck } from "@orvlet/shared/orvlet-protocol-v4";
import { queueItemIdForCommand } from "./command-inbox.js";

/**
 * createSession uses the global command bucket, but firstInput's durable fact lands in the new session.
 * The real session can only be found via the whole queue item id, the critical path for Closed ACK Lost/CLI restart.
 */
export async function lookupGlobalCreateSessionCommand(
  store: SessionStorePort | undefined,
  commandId: string,
): Promise<CommandAck | null> {
  const record = await store?.getSessionInputById?.(queueItemIdForCommand(commandId));
  if (
    !record ||
    record.payload.sourceCommandType !== "createSession" ||
    (record.payload.conversationInputIntent as { sourceCommandId?: unknown } | undefined)
      ?.sourceCommandId !== commandId
  ) {
    return null;
  }
  if (record.status === "promoted") {
    return {
      commandId,
      status: "accepted",
      revisionAtDecision: 0,
      result: { type: "createSession", sessionId: String(record.sessionID) },
    };
  }
  if (record.status === "admitted" && unstartedRunRetryCandidate(record)) {
    // The task exists and its first message waits for its one retry (specs/interrupted-turns.md,
    // "Accepted runs that never started", row 3177): the command is accepted, the record stays
    // admitted, and the owner retries or discards it when the task is loaded.
    return {
      commandId,
      status: "accepted",
      revisionAtDecision: 0,
      result: { type: "createSession", sessionId: String(record.sessionID) },
    };
  }
  if (record.status === "admitted") {
    await store?.settleSessionInput?.({
      id: record.id,
      sessionID: record.sessionID,
      status: "discarded",
      reason: "session_resumed",
    });
    return {
      commandId,
      status: "failed",
      reasonCode: "fault.command.inputDiscardedOnRestart",
      message: "Input was discarded when the CLI restarted; confirm before resending.",
      revisionAtDecision: 0,
    };
  }
  const reasonCode =
    record.status === "discarded" && record.statusReason === "session_resumed"
      ? "fault.command.inputDiscardedOnRestart"
      : record.statusReason?.startsWith("fault.") ||
          record.statusReason?.startsWith("proto.") ||
          record.statusReason?.startsWith("guard.")
        ? record.statusReason
        : "fault.command.inputCancelled";
  return {
    commandId,
    status: "failed",
    reasonCode,
    revisionAtDecision: 0,
  };
}
