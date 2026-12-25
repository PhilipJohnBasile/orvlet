// restoreCheckpoint: restore or redo from the checkpoint tree (specs/checkpoints.md).
// Admitted through the session CommandInbox (FIFO, CAS on baseRevision). The runtime re-plans at
// execution time; the preview the user saw is never trusted as the plan.
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { traceContextToLogContext } from "@orvlet/contracts";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";

class V4CheckpointRestoreBusyError extends Error {
  readonly reasonCode = "guard.checkpointRestoreBusy";

  constructor(sessionId: string) {
    super(`restoreCheckpoint rejected while a turn is running (session ${sessionId})`);
    this.name = "V4CheckpointRestoreBusyError";
  }
}

async function restoreCheckpoint(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["restoreCheckpoint"];
  const record = requireRecord(host, envelope.sessionId);
  const sessionId = record.app.sessionId;
  if (record.activeAbortController) throw new V4CheckpointRestoreBusyError(sessionId);
  const result = await record.app.runtime.applyCheckpointRestore({
    checkpointId: payload.checkpointId,
    mode: payload.mode,
    ...(payload.externalEdits ? { externalEdits: payload.externalEdits } : {}),
    traceContext: record.traceContext,
  });
  if (!result.applied) {
    if (result.reason === "running") throw new V4CheckpointRestoreBusyError(sessionId);
    return {
      type: "restoreCheckpoint",
      disposition: "blocked",
      reason: result.reason,
      ...(result.preview ? { preview: result.preview } : {}),
      response: result.response,
    };
  }
  if (result.conversationChanged) {
    // Rows may come back (redo), which the live cut path cannot express: rebuild from the transcript.
    await host.rebuildConversationProjection?.(sessionId);
    await host.afterLegacyStateMutation?.(record, "session_rewound");
  }
  host.logger?.info?.("v4 restoreCheckpoint completed", {
    ...traceContextToLogContext(record.traceContext),
    clientId: envelope.clientId,
    commandId: envelope.commandId,
    conversationChanged: result.conversationChanged,
    event: "conversation.command.restore_checkpoint.completed",
    fileCount: result.writtenFileCount,
    mode: payload.mode,
    module: "bootstrap.orvlet_protocol_v4.commands",
    restoreId: result.restoreId,
    sessionId,
    status: "completed",
  });
  return {
    type: "restoreCheckpoint",
    disposition: "restored",
    restoreId: result.restoreId,
    conversationChanged: result.conversationChanged,
    writtenFileCount: result.writtenFileCount,
    response: result.response,
  };
}

export const checkpointRestoreHandlers = { restoreCheckpoint };
