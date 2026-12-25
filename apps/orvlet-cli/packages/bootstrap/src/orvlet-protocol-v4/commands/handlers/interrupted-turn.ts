// Interrupted turns (specs/interrupted-turns.md): resumeInterruptedTurn / discardInterruptedTurn.
//
// Both are admitted through CommandInbox like every command. The anchor is the compare-and-set key:
// a missing or different interruption is a noop, so a second click, a second window or a late command
// never starts a second continuation. The resolution entry precedes model work.
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { runWithSessionResidencyFinalization } from "../../../orvlet-protocol/session-residency.js";
import { V4CommandNoopError } from "../../v4-gateway.js";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";

class V4InterruptedTurnRejectedError extends Error {
  constructor(
    readonly reasonCode: "activeTurn" | "restoreWarning" | "restoreFailed" | "fault.interruption.unsupported",
    message: string,
  ) {
    super(message);
    this.name = "V4InterruptedTurnRejectedError";
  }
}

function assertIdle(record: V4SessionRecordView): void {
  if (record.activeAbortController || record.app.runtime.getActiveTurnInfo()) {
    throw new V4InterruptedTurnRejectedError(
      "activeTurn",
      "Wait for this task to finish or stop it first.",
    );
  }
}

function currentInterruption(
  host: V4CommandCoreHost,
  sessionId: string,
  anchorMessageId: string,
) {
  if (!host.getTurnInterruption || !host.resolveTurnInterruption) {
    throw new V4InterruptedTurnRejectedError(
      "fault.interruption.unsupported",
      "This agent cannot resume interrupted turns.",
    );
  }
  const interruption = host.getTurnInterruption(sessionId);
  if (!interruption || interruption.anchorMessageId !== anchorMessageId) {
    throw new V4CommandNoopError("guard.interruptionChanged");
  }
  return interruption;
}

async function discardInterruptedTurn(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const payload = envelope.payload as CommandPayloadMap["discardInterruptedTurn"];
  assertIdle(record);
  currentInterruption(host, record.app.sessionId, payload.anchorMessageId);
  await host.resolveTurnInterruption!(record.app.sessionId, payload.anchorMessageId, "discarded");
  host.logger?.info?.("v4 interrupted turn discarded", {
    anchorMessageId: payload.anchorMessageId,
    sessionId: record.app.sessionId,
  });
  return undefined;
}

async function resumeInterruptedTurn(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const payload = envelope.payload as CommandPayloadMap["resumeInterruptedTurn"];
  assertIdle(record);
  if (record.restoreWarning) {
    throw new V4InterruptedTurnRejectedError("restoreWarning", record.restoreWarning.message);
  }
  const interruption = currentInterruption(host, record.app.sessionId, payload.anchorMessageId);
  // Cold-resumed sessions need a model check before the first request (as for goal continuation).
  await host.ensureModelReady?.(record);
  const abortController = new AbortController();
  record.activeAbortController = abortController;
  // Fence completion before resolution clears the interruption: the continuation's durable
  // anchor does not exist yet, so the old shutdown cancellation is not the assignment result.
  try {
    await host.resolveTurnInterruption!(record.app.sessionId, payload.anchorMessageId, "resumed");
  } catch (error) {
    if (record.activeAbortController === abortController) record.activeAbortController = undefined;
    throw error;
  }
  host.logger?.info?.("v4 interrupted turn resumed", {
    anchorMessageId: payload.anchorMessageId,
    reason: interruption.reason,
    unknownToolCalls: interruption.unknownToolCalls.length,
    sessionId: record.app.sessionId,
  });
  void runWithSessionResidencyFinalization(record, async () => {
    try {
      await record.app.runtime.resumeInterruptedTurn({
        reason: interruption.reason,
        unknownToolCalls: interruption.unknownToolCalls,
        pendingModelStep: interruption.pendingModelStep,
        abortSignal: abortController.signal,
        inputId: envelope.commandId,
        traceContext: record.traceContext,
        // A resume relayed from outside this Mac's window keeps its origin (row #3453).
        ...(envelope.turnOrigin === undefined ? {} : { turnOrigin: envelope.turnOrigin }),
      });
    } catch {
      // The turn's own events report its failure or cancellation.
    } finally {
      if (record.activeAbortController === abortController) {
        record.activeAbortController = undefined;
      }
    }
    await host.afterLegacyStateMutation?.(record, "interrupted_turn_resumed");
  }).catch(() => {
    // Reported by the turn events; nothing to add here.
  });
  return undefined;
}

/** Restore files (specs/interrupted-turns.md): back to the turn's start, or undo that restore. */
async function restoreInterruptedFiles(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const payload = envelope.payload as CommandPayloadMap["restoreInterruptedFiles"];
  assertIdle(record);
  const interruption = currentInterruption(host, record.app.sessionId, payload.anchorMessageId);
  if (!host.restoreTurnInterruptionFiles) {
    throw new V4InterruptedTurnRejectedError(
      "fault.interruption.unsupported",
      "This agent cannot restore the files of interrupted turns.",
    );
  }
  if (!interruption.files) throw new V4CommandNoopError("guard.interruptionChanged");
  if (payload.target === "undo" && interruption.files.restoredAt === undefined) {
    throw new V4CommandNoopError("guard.interruptionChanged");
  }
  // One restore per interruption: a second one would overwrite edits made after the first, and the
  // first restore's undo point is kept by design, so those edits would have no undo.
  if (payload.target !== "undo" && interruption.files.restoredAt !== undefined) {
    throw new V4CommandNoopError("guard.interruptionChanged");
  }
  try {
    await host.restoreTurnInterruptionFiles(record.app.sessionId, payload.anchorMessageId, payload.target);
  } catch (error) {
    throw new V4InterruptedTurnRejectedError(
      "restoreFailed",
      error instanceof Error ? error.message : "The files could not be restored.",
    );
  }
  return undefined;
}

export const interruptedTurnHandlers = {
  resumeInterruptedTurn, discardInterruptedTurn, restoreInterruptedFiles,
  async recoverWorkerAssignment(host: V4CommandCoreHost, envelope: CommandEnvelope): Promise<CommandResult | undefined> {
    const record = requireRecord(host, envelope.sessionId);
    if (record.activeAbortController || record.app.runtime.getActiveTurnInfo()) return undefined;
    const payload = envelope.payload as CommandPayloadMap["recoverWorkerAssignment"];
    const anchor = await record.app.runtime.getWorkerAssignmentAnchor(payload);
    const interruption = host.getTurnInterruption?.(record.app.sessionId);
    if (!anchor || interruption?.anchorMessageId !== anchor || interruption.reason !== "ended") return undefined;
    return resumeInterruptedTurn(host, { ...envelope, type: "resumeInterruptedTurn",
      commandId: `worker-resume:${payload.assignmentCommandId}:${anchor}`, payload: { anchorMessageId: anchor } });
  },
};
