// One fresh retry of a tool call the user denied (specs/denied-action-retry.md): retryDeniedToolCall.
//
// CommandInbox admits it in the session's FIFO order, fences it by log epoch and checks that the
// target row still offers a retry. Here the runtime consumes the recorded denial before anything
// else, so a second click, a changed action or a restarted agent runs nothing. The retry turn then
// runs in the background like a resumed turn, so Stop is never queued behind it.
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { runWithSessionResidencyFinalization } from "../../../orvlet-protocol/session-residency.js";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";

class V4DeniedActionRetryRejectedError extends Error {
  constructor(
    readonly reasonCode: "activeTurn" | "guard.retryUnavailable",
    message: string,
  ) {
    super(message);
    this.name = "V4DeniedActionRetryRejectedError";
  }
}

async function retryDeniedToolCall(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const payload = envelope.payload as CommandPayloadMap["retryDeniedToolCall"];
  if (record.activeAbortController || record.app.runtime.getActiveTurnInfo()) {
    throw new V4DeniedActionRetryRejectedError("activeTurn", "Wait for this task to finish or stop it first.");
  }
  // The target names the row (rowId + its projection entity); the call id comes from that row.
  const resolution = host.resolveRowActionTarget?.(record.app.sessionId, payload.target, "retryDeniedToolCall");
  if (!resolution?.ok || resolution.row.kind !== "toolCall") {
    throw new V4DeniedActionRetryRejectedError("guard.retryUnavailable", "This retry is no longer available.");
  }
  const toolCallId = resolution.row.toolCallId;
  let retry: Awaited<ReturnType<typeof record.app.runtime.admitDeniedActionRetry>>;
  try {
    retry = await record.app.runtime.admitDeniedActionRetry(toolCallId, payload.actionDigest);
  } catch (error) {
    throw new V4DeniedActionRetryRejectedError(
      "guard.retryUnavailable",
      error instanceof Error ? error.message : "This retry is no longer available.",
    );
  }
  const abortController = new AbortController();
  record.activeAbortController = abortController;
  host.logger?.info?.("v4 denied action retry admitted", {
    sessionId: record.app.sessionId,
    toolCallId: retry.toolCallId,
    toolName: retry.toolName,
  });
  void runWithSessionResidencyFinalization(record, async () => {
    try {
      await record.app.runtime.runDeniedActionRetryTurn(retry, {
        abortSignal: abortController.signal,
        inputId: envelope.commandId,
        traceContext: record.traceContext,
      });
    } catch {
      // The turn's own events report its failure or cancellation.
    } finally {
      if (record.activeAbortController === abortController) {
        record.activeAbortController = undefined;
      }
    }
    await host.afterLegacyStateMutation?.(record, "denied_action_retry");
  }).catch(() => {
    // Reported by the turn events; nothing to add here.
  });
  return undefined;
}

export const deniedActionRetryHandlers = { retryDeniedToolCall };
