import type { CommandEnvelope, CommandPayloadMap, CommandResult } from "@orvlet/shared/orvlet-protocol-v4";
import type { SteerTurnOptions } from "../../../app/types.js";
import { runWithSessionResidencyFinalization } from "../../../orvlet-protocol/session-residency.js";
import { inputIntentMetadata } from "../input-intent.js";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";
import { enqueueDeferredInputForBusyWork, V4InputAdmissionRejectedError } from "./session-flow.js";
import { V4GoalCompactRejectedError } from "./goal-compact-errors.js";
import { V4RowTranslationError } from "./row-translation-error.js";


// For a manual compact, before the next turn is registered, the next command may complete admission.
// As soon as runtime activeTurn is seen, there will be a very short repeated compact window; the controller WeakSet only records completed ones.
// The operation lock synchronizes boundaries; it does not copy queue or lifecycle business state.
const manualCompactControllers = new WeakSet<AbortController>();

/**
 * compact: manual print of the text (v4 payload is an empty object, with no instructions variable).
 *
 * Barrier semantics:
 * 1. running/goal verifier/goal continuation/tool work → the typed compact intent enters the FIFO.
 * 2. held queue → append to the end, without skipping existing pending intents.
 * 3. running or queued compact exists → compactOperationLock; repeated compression is prohibited.
 */
export async function compact(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const activeTurn = record.app.runtime.getActiveTurnInfo();
  const activeController = record.activeAbortController;
  if (
    activeTurn?.kind === "compact" ||
    (activeController ? manualCompactControllers.has(activeController) : false) ||
    host.hasQueueItemKind?.(record.app.sessionId, "compact")
  ) {
    host.logger?.info?.("v4 compact already running or queued, rejected", {
      commandId: envelope.commandId,
      sessionId: record.app.sessionId,
      workspacePath: record.workspace.workspacePath,
    });
    throw new V4GoalCompactRejectedError(
      "compactOperationLock",
      "Compact is already running or queued",
    );
  }
  if (record.restoreWarning) {
    // Same gateway as prompt-turn: a session with recovery failure cannot be silently rewritten (including the compact turn).
    throw new V4GoalCompactRejectedError("restoreWarning", record.restoreWarning.message);
  }

  const routingMode = host.getInputRoutingMode?.(record.app.sessionId) ?? null;
  const busy = Boolean(record.activeAbortController) || Boolean(activeTurn);
  const payload = envelope.payload as CommandPayloadMap["compact"] | undefined;
  const upTo = payload?.upTo;
  const compactMode = payload?.mode === "clear" ? "clear" : "summarize";
  if (upTo && compactMode === "clear") {
    throw new V4GoalCompactRejectedError("invalidCompactMode", "Cannot combine /clear with partial compaction.");
  }
  if (upTo) {
    const resolution = host.resolveRowActionTarget?.(record.app.sessionId, upTo, "summarizeUpTo");
    if (!resolution?.ok || !resolution.messageId) throw new V4RowTranslationError("compact", upTo.rowId);
    if (busy || host.hasQueueItemKind?.(record.app.sessionId, "sendText")) {
      throw new V4GoalCompactRejectedError("activeTurn", "Wait for the task to finish before summarizing up to a message.");
    }
    await startManualCompact(host, record, envelope.commandId, undefined, resolution.messageId);
    return undefined;
  }
  const commandText = compactMode === "clear" ? "/compact --mode=clear" : "/compact";
  if (busy || routingMode === "enqueue" || routingMode === "guide" || routingMode === "choice") {
    const intent = inputIntentMetadata(envelope, {
      requestedDelivery: "queue",
      text: commandText,
    });
    const queueOptions = {
      commandKind: "compact" as const,
      inputId: envelope.commandId,
      intent,
      queryId: envelope.commandId as NonNullable<SteerTurnOptions["queryId"]>,
    };
    if (await enqueueDeferredInputForBusyWork(record, commandText, queueOptions)) {
      return undefined;
    }
    const queued = await record.app.steerTurn(commandText, {
      ...queueOptions,
      delivery: "queue",
    });
    if (queued.kind === "rejected") {
      throw new V4InputAdmissionRejectedError(
        queued.reason === "input_too_large"
          ? "proto.payloadTooLarge"
          : queued.reason === "empty_input"
            ? "proto.invalidPayload"
            : "fault.command.inputRejected",
        `compact input queue rejected: ${queued.reason}`,
      );
    }
    return undefined;
  }

  await startManualCompact(host, record, envelope.commandId, undefined, undefined, compactMode);
  return undefined;
}

/** queue promotion The only manual sharing with direct command compact Start the route. */
export async function startManualCompact(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  inputId: string,
  foregroundPromotionLeaseId?: string,
  /** "Summarize up to here": the chosen user message id (specs/partial-compaction.md). */
  upToMessageId?: string,
  compactMode?: "summarize" | "clear",
): Promise<void> {
  if (record.restoreWarning) {
    throw new V4GoalCompactRejectedError("restoreWarning", record.restoreWarning.message);
  }
  // In-place `/clear` needs no model summarization call; ordinary `/compact` verifies model readiness first.
  if (compactMode !== "clear") {
    await host.ensureModelReady?.(record);
  }
  const abortController = new AbortController();
  // compact The real model requests are performed on the background, but Stop still passed
  // record.activeAbortController Not registered. not registered controller, The request in compression will run to the natural end.
  record.activeAbortController = abortController;
  manualCompactControllers.add(abortController);
  void runWithSessionResidencyFinalization(record, () =>
    runCompactTurnInBackground(host, record, {
      abortController,
      foregroundPromotionLeaseId,
      inputId,
      ...(upToMessageId ? { upToMessageId } : {}),
      ...(compactMode ? { compactMode } : {}),
    }),
  ).catch(() => {
    // The Background compact The error of the incident ( CompactStarted/The final marker)Low level reporting; covering the bottom unhandled rejection.
  });
}

async function runCompactTurnInBackground(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  params: {
    abortController: AbortController;
    foregroundPromotionLeaseId?: string;
    inputId: string;
    upToMessageId?: string;
    compactMode?: "summarize" | "clear";
  },
): Promise<void> {
  const startedAt = Date.now();
  let mutationReason = "session_compacted";
  let lifecycleStatus: "success" | "failed" | "cancelled" = "success";
  host.logger?.info?.("v4 background compact started", {
    inputId: params.inputId,
    sessionId: record.app.sessionId,
    workspacePath: record.workspace.workspacePath,
  });
  try {
    // The runtime reads `--up-to=` (parseCompactUpToMessageId) and `--mode=clear` (parseCompactMode).
    const promptText =
      params.compactMode === "clear"
        ? "/compact --mode=clear"
        : params.upToMessageId
          ? `/compact --up-to=${params.upToMessageId}`
          : "/compact";
    await record.app.submitPrompt(promptText, {
      abortSignal: params.abortController.signal,
      inputId: params.inputId,
    });
  } catch (error) {
    lifecycleStatus = params.abortController.signal.aborted ? "cancelled" : "failed";
    mutationReason =
      lifecycleStatus === "cancelled" ? "session_compact_cancelled" : "session_compact_failed";
    if ((host.getQueueLength?.(record.app.sessionId) ?? 0) > 0) {
      try {
        // queued compact is FIFO barrier; failed/Stop If then continue auto-drain,
        // The subsequent text will exceed the user’s obvious maintenance intention Stop Together for all held.
        await record.app.setQueueAutoDrain(false);
      } catch (holdError) {
        host.logger?.warn?.("v4 compact failed to hold following queue", {
          error: holdError instanceof Error ? holdError.message : String(holdError),
          inputId: params.inputId,
          sessionId: record.app.sessionId,
        });
      }
    }
    host.logger?.warn?.("v4 background compact failed", {
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      inputId: params.inputId,
      sessionId: record.app.sessionId,
      workspacePath: record.workspace.workspacePath,
    });
  } finally {
    if (params.foregroundPromotionLeaseId) {
      record.app.runtime.releaseForegroundPromotionLease(params.foregroundPromotionLeaseId);
    }
    manualCompactControllers.delete(params.abortController);
    if (record.activeAbortController === params.abortController) {
      // ready The limitations (classific limitations): compact It must be released first after the end active lock again broadcasting;
      // otherwise queued prompt or followed /compact will be ready The border strikes the old controller.
      record.activeAbortController = undefined;
    }
  }
  try {
    // compact no user message, cannot depend on SessionInputPromoted to solve pin; No matter lifecycle
    // success/failed/cancelled and used timeline command fact After the restart is blocked, the executed command is called again to restart.
    await host.recordPersistentCommandFact?.(
      record.app.sessionId,
      "timeline",
      {
        commandId: params.inputId,
        status: "accepted",
        revisionAtDecision: 0,
      },
      { lifecycleStatus },
    );
  } catch (error) {
    // compact It has been implemented, and it cannot fail because of the weight of the side-road writing failure to conceal as a model.
    host.logger?.warn?.("v4 compact persistent command fact failed", {
      commandId: params.inputId,
      error: error instanceof Error ? error.message : String(error),
      sessionId: record.app.sessionId,
    });
  }
  // The old route is here afterStateMutation → Replace with the equal price of the coat (rejected with the old broadcast).
  await host.afterLegacyStateMutation?.(record, mutationReason);
}
