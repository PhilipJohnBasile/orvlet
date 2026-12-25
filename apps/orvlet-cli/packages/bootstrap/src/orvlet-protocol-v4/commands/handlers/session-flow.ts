import { applyHeldQueueDisposition, resumeQueueAfterInputAdmission } from "./held-queue.js";
import { isSessionTurnRunning, canStartFreshScheduledRun, assertScheduledOperation } from "./session-turn-running.js";
import { requireExternalAgentOptionsReadyRecord } from "../external-agent-options-ready.js";
import { validateDesignImplementationSelection } from "../design-implementation.js";
import { buildDesignImplementationPrompt } from "@orvlet/shared/design-canvas";
import { outputRequestProblem } from "@orvlet/shared/run-output";
// Session stream command group: sendText / stop (model).
// Each command group corresponds to a file: the handler is a pure function (host, envelope) → CommandResult|undefined,
// Decision-making core; environment capabilities are provided by the host closure (see the type marker in ../types.ts).
import type { CommandEnvelope, CommandPayloadMap, CommandResult, SubmissionMode } from "@orvlet/shared/orvlet-protocol-v4";
import { resolveExecutionState, type ModelSelection } from "@orvlet/shared";
import { tryReclaimUnstartedTurn } from "./stop-reclaim.js";
import { createModelExecutionContext } from "../../../orvlet-protocol/model-execution.js";
import type { SteerTurnOptions } from "../../../app/types.js";
import { parseProviderQualifiedModelSelection } from "../../../app/provider-registry-selection.js";
import type { TurnAttachment } from "@orvlet/core";
import { mapAttachmentRefsToTurnAttachments } from "../attachment-refs.js";
import { inputIntentMetadata } from "../input-intent.js";
import { startPromptTurn, turnBackgroundAttributionOf } from "../prompt-turn.js";
import { commandAdmissionOf } from "../admission.js";
import { claimLeaseForTurn, mergeLeaseDisallowlist } from "../run-lease.js";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";
import { V4CommandNoopError } from "../../v4-gateway.js";
import { createRepairInputAdmission } from "./repair-receipts.js";

/** Wait-idle query parameters: 25ms interval, 5s timeout. */
const IDLE_POLL_INTERVAL_MS = 25;
const IDLE_POLL_TIMEOUT_MS = 5_000;

export class V4InputAdmissionRejectedError extends Error {
  constructor(readonly reasonCode: string, message: string) {
    super(message);
    this.name = "V4InputAdmissionRejectedError";
  }
}

/** V4 user input unified entry: at least one original text or attachment. */
export function hasPromptInput(text: string, attachments: readonly unknown[] | undefined): boolean {
  return text.trim().length > 0 || Boolean(attachments && attachments.length > 0);
}

export async function enqueueDeferredInputForBusyWork(
  record: V4SessionRecordView,
  text: string,
  options: {
    commandKind?: SteerTurnOptions["commandKind"];
    inputId: string;
    queryId: SteerTurnOptions["queryId"];
    intent?: SteerTurnOptions["intent"];
    attachments?: TurnAttachment[];
    toolDisallowlist?: SteerTurnOptions["toolDisallowlist"];
  },
): Promise<boolean> {
  if (!record.app.enqueueDeferredInput) return false;
  const result = await record.app.enqueueDeferredInput(text, {
    ...(options.commandKind ? { commandKind: options.commandKind } : {}),
    delivery: "queue",
    inputId: options.inputId,
    ...(options.intent ? { intent: options.intent } : {}),
    ...(options.attachments ? { attachments: options.attachments } : {}),
    ...(options.toolDisallowlist ? { toolDisallowlist: options.toolDisallowlist } : {}),
    queryId: options.queryId,
  });
  if (result.kind === "queued") return true;
  throw new V4InputAdmissionRejectedError(
    result.reason === "input_too_large"
      ? "proto.payloadTooLarge"
      : result.reason === "empty_input"
        ? "proto.invalidPayload"
        : "fault.command.inputRejected",
    `deferred input rejected: ${result.reason}`,
  );
}

/** Wait idle The time ( active turn of finally 5s No locks are released→ To give up and report errors. */
export class V4SessionIdleTimeoutError extends Error {
  constructor(sessionId: string) {
    super(`v4 timed out waiting for session idle: ${sessionId}`);
    this.name = "V4SessionIdleTimeoutError";
  }
}

/**
 * compatible admission: New Delivery Official Submission Selection/Mode; The old shipment end CLI Accept the border
 * current Session Value is fixed canonical intent. Fixed after completion Queue/Guide No more read can be changed Session.
 */
export function resolveSubmittedExecutionState(
  record: V4SessionRecordView,
  payload: {
    modelSelection?: ModelSelection;
    mode?: SubmissionMode;
    planEnabled?: boolean;
  },
): { modelSelection: ModelSelection; mode: SubmissionMode; planEnabled: boolean } {
  let modelSelection = payload.modelSelection;
  const externalAgent = record.app.externalAgent;
  if (!modelSelection && externalAgent && !record.app.runtime?.getSessionModelSelection?.()) {
    // An external agent brings its own model (specs/external-agents.md); the intent names the agent so
    // that a task needs no Orvlet model. It is never sent to a provider.
    modelSelection = { providerId: "external-agent", modelId: externalAgent.agentId };
  }
  if (!modelSelection) {
    const runtimeSelection = record.app.runtime?.getSessionModelSelection?.();
    const entrySelection = runtimeSelection
      ? undefined
      : parseProviderQualifiedModelSelection(record.app.getModel());
    if (!runtimeSelection && !entrySelection) {
      throw new Error(`Session model must be provider-qualified: ${record.app.getModel()}`);
    }
    // getThoughtLevel() is Active Model of effective Show the fact. replace it
    // canonical intent sets Config The default value is displayed in manifest pin; The old shipping end is fixed Session
    // The weakness that has already been held Selection, cannot be admission Time to reinterpret it.
    modelSelection = runtimeSelection
      ? {
          providerId: runtimeSelection.providerId,
          modelId: runtimeSelection.modelId,
          ...(runtimeSelection.options ? { options: { ...runtimeSelection.options } } : {}),
        }
      : {
          providerId: entrySelection!.providerId,
          modelId: entrySelection!.modelId,
          ...(entrySelection!.options ? { options: { ...entrySelection!.options } } : {}),
        };
  }
  const current = resolveExecutionState({
    mode: record.app.getMode?.(),
    planEnabled: record.app.runtime?.getPlanEnabled?.(),
  });
  const state = resolveExecutionState(payload, current);
  return {
    modelSelection,
    mode: state.mode === "auto" ? "build" : state.mode,
    planEnabled: state.planEnabled,
  };
}
/**
 * sendText: Only a deal/held/model/attachment validation, start/queue delivered to the same session of Core admission.
 * held (choice)The time is still heldQueueDisposition The judgment.
 */
async function sendText(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  let payload = envelope.payload as CommandPayloadMap["sendText"];
  const record = requireExternalAgentOptionsReadyRecord(host, envelope.sessionId);
  if (payload.freshProviderSession && !canStartFreshScheduledRun(host, record, payload)) throw new V4InputAdmissionRejectedError("fault.command.inputRejected", "A fresh scheduled run requires an idle internal task with no queued input.");
  assertScheduledOperation(record, payload, envelope.commandId); const repairOwner = payload.repairOwner;
  const repairAdmission = createRepairInputAdmission(host, record, repairOwner, envelope.commandId);
  const assertRepairCurrent = repairAdmission?.assertCurrent;
  assertRepairCurrent?.();
  let validateBeforeInput: (() => Promise<void>) | undefined;
  if (envelope.type === "sendDesignImplementation") {
    const selection = (envelope.payload as CommandPayloadMap["sendDesignImplementation"]).selectedDesign;
    validateBeforeInput = () =>
      validateDesignImplementationSelection(selection, {
        taskId: record.app.sessionId,
        ...record.workspace,
      });
    await validateBeforeInput();
    payload = { ...payload, text: buildDesignImplementationPrompt(payload.text, selection) };
  }
  // The Old Tests only look at the original text UI has been permitted attachment-only query will be CLI It was wrongly considered empty.
  if (!hasPromptInput(payload.text, payload.attachments)) {
    throw new V4InputAdmissionRejectedError("proto.invalidPayload", "input must not be empty");
  }
  if (payload.outputSchema !== undefined) {
    const schemaProblem = outputRequestProblem(
      payload.outputSchema,
      payload.text,
      payload.attachments?.length ?? 0,
    );
    if (schemaProblem) {
      throw new V4InputAdmissionRejectedError("proto.invalidPayload", schemaProblem);
    }
  }
  const attachments = await mapAttachmentRefsToTurnAttachments(record.app, payload.attachments);
  const submittedExecutionState = resolveSubmittedExecutionState(record, payload);
  // A message relayed from outside this Mac's own window runs as an unattended remote-bridge turn
  // (specs/dec-2026-audit-council-upgrades.md, "Remote entry points"); the intent keeps it when queued.
  const remoteOrigin = payload.turnOrigin === "remote-bridge" || envelope.turnOrigin === "remote-bridge" || payload.runPrincipal !== undefined;
  const submissionIntent = (options: Parameters<typeof inputIntentMetadata>[1]) =>
    inputIntentMetadata(envelope, {
      ...options,
      ...submittedExecutionState,
      ...(payload.useModelCardDefaults === true ? { useModelCardDefaults: true } : {}),
      ...(remoteOrigin ? { turnOrigin: "remote-bridge" as const } : {}),
    });
  const routingMode = host.getInputRoutingMode?.(envelope.sessionId ?? "") ?? null;
  // Send now, Join (specs/queued-prompts.md): running work goes to the background, the message joins.
  const joinRunningTurn = payload.requestedDelivery === "startNow" && payload.sendNowMode === "join" && !repairOwner && isSessionTurnRunning(record);
  const forceStartNow = payload.requestedDelivery === "startNow" && !joinRunningTurn;
  const foregroundPromotionLeaseId = repairOwner ? `repair:${envelope.commandId}` : forceStartNow ? `send-now:${envelope.commandId}` : undefined;
  let foregroundPromotionLeaseAcquired = false;
  let preempted = false;
  const releaseForegroundPromotionLease = () => {
    if (!foregroundPromotionLeaseAcquired || !foregroundPromotionLeaseId) return;
    record.app.runtime.releaseForegroundPromotionLease(foregroundPromotionLeaseId);
    foregroundPromotionLeaseAcquired = false;
  };
  if (repairOwner) {
    repairAdmission!.acquireLease(foregroundPromotionLeaseId!, forceStartNow, routingMode);
    foregroundPromotionLeaseAcquired = true;
  }
  if (forceStartNow) {
    // The “Send immediately” key is first entered Core busy admission It will be created shortly queue item.
    // First to get the only front seat rental and take over the current round, and then give it Core using idle start_turn The atom starts.
    const leaseResult = record.app.runtime.acquireForegroundPromotionLease({
      leaseId: foregroundPromotionLeaseId!,
      mode: "after-current",
      promotedInputId: envelope.commandId,
    });
    if (leaseResult.kind !== "acquired") {
      throw new V4InputAdmissionRejectedError(
        "fault.command.inputRejected",
        "send now foreground promotion is busy",
      );
    }
    foregroundPromotionLeaseAcquired = true;
    try {
      // startNow The old branch held queue The judgment error is considered as a part of the default routing as a whole,
      // Drains remaining queue items after clear.
      // delivery Deciding only when the new input is consumed, cannot avoid the user’s ruling and expired scrutiny of the existing line.
      await applyHeldQueueDisposition(
        host,
        record,
        payload.heldQueueDisposition,
        payload.expectedHeldQueueItemIds,
      );
      preempted = await preemptActiveTurnAndWait(host, record, {
        abortMessage: "v4 sendText startNow preempts active turn",
        goalPausedMutationReason: "send_now_goal_paused",
        preserveQueueAutoDrainOnCancel: true,
      });
    } catch (error) {
      releaseForegroundPromotionLease();
      throw error;
    }
  }
  if (!forceStartNow) {
    try {
      await applyHeldQueueDisposition(host, record, payload.heldQueueDisposition, payload.expectedHeldQueueItemIds);
    } catch (error) { releaseForegroundPromotionLease(); throw error; }
  }
  const runLease = commandAdmissionOf(envelope).runLease;
  let started;
  // Appendix of the command: AttachmentRef → TurnAttachment At the door ( active turn has been excluded).
  try {
    const intent = submissionIntent({
      text: payload.text,
      requestedDelivery: joinRunningTurn ? "guide" : (payload.requestedDelivery ?? (routingMode === "guide" ? "guide" : routingMode === "enqueue" ? "queue" : "startNow")),
      ...((routingMode === "guide" || joinRunningTurn) && attachments?.length
        ? { fallbackReasonCode: "guide.attachmentsUnsupported" }
        : {}),
      attachmentRefs: payload.attachments,
      sharedContextRefs: payload.context_refs,
      ...(payload.outputSchema ? { outputSchema: payload.outputSchema } : {}),
    });
    started = await startPromptTurn(host, record, {
      content: payload.text,
      ...(payload.freshProviderSession ? { freshProviderSession: true, requireIdle: true } : {}),
      ...(validateBeforeInput ? { validateBeforeInput } : {}),
      ...(assertRepairCurrent ? { assertBeforeAdmission: assertRepairCurrent } : {}),
      ...(payload.browserAmbientContext
        ? { browserAmbientContext: payload.browserAmbientContext }
        : {}),
      inputId: envelope.commandId, scheduledOperation: payload.scheduledOperation,
      // Submitted immediately runtime turn, This causes user input missing human The tip.
      // Only by Core The actual capture of the re-signature is pure text; the free and attached input retains the original route.
      ...(preempted && !attachments?.length ? { inputPresentation: "user_steer" as const } : {}),
      intent,
      ...(payload.context_refs ? { sharedContextRefs: payload.context_refs } : {}),
      ...turnBackgroundAttributionOf(payload),
      toolDisallowlist: mergeLeaseDisallowlist(payload.toolDisallowlist, runLease),
      ...(payload.modelExecution
        ? { modelExecution: createModelExecutionContext(payload.modelExecution) }
        : {}),
      ...(attachments ? { attachments } : {}),
      ...(payload.outputSchema ? { outputSchema: payload.outputSchema } : {}),
      ...(remoteOrigin ? { turnOrigin: "remote-bridge" as const } : {}),
      // promotion lease It belongs to itself Core busy authority; If not declared requireIdle,
      // After the capture is completed startNow It will fall first deferred queue, Wait lease Automated after release drain.
      // A policy-admitted run must start now: queueing would run it after its admission.
      ...(forceStartNow || repairOwner || runLease?.startNowOnly ? { requireIdle: true } : {}),
    });
  } finally {
    releaseForegroundPromotionLease();
  }
  if (joinRunningTurn) record.app.runtime?.moveRunningWorkToBackground?.(); // after the guide is admitted
  claimLeaseForTurn(runLease, started);
  if (payload.heldQueueDisposition === "resumeQueueAndSend" &&
      payload.requestedDelivery !== "guide" && !(payload.requestedDelivery === undefined && routingMode === "guide")) {
    await resumeQueueAfterInputAdmission(host, record);
  }
  if (started.admission.kind === "queued") {
    return {
      type: "inputAccepted",
      delivery: "queue",
      inputId: envelope.commandId,
    };
  }
  return {
    type: "inputAccepted",
    delivery: "startNow",
    inputId: envelope.commandId,
  };
}

/** stop: Remove exactly what you see in the project runtime The front office, and the active goal Accepted by paused. */
async function stop(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const payload = envelope.payload as CommandPayloadMap["stop"];
  const runtimeStop = record.app.runtime?.stopActiveForegroundExecution?.({
    expectedForegroundExecutionId: payload.expectedForegroundExecutionId,
    reason: "v4 session stopped",
    // The projection shows "Stopping…" from this recorded request (specs/stop.md, "Feedback").
    recordStopRequest: true,
  });
  host.logger?.info?.("v4 stop foreground execution inspected", {
    activeForegroundExecutionId:
      runtimeStop?.kind === "mismatch"
        ? runtimeStop.activeForegroundExecutionId
        : runtimeStop?.kind === "stopped"
          ? runtimeStop.foregroundExecutionId
          : undefined,
    event: "v4.stop.foreground_execution_inspected",
    expectedForegroundExecutionId: payload.expectedForegroundExecutionId,
    module: "bootstrap.orvlet_protocol_v4.commands",
    runtimeStopKind: runtimeStop?.kind ?? "unsupported",
    sessionId: record.app.sessionId,
  });
  if (
    payload.expectedForegroundExecutionId !== undefined &&
    (runtimeStop?.kind === "idle" || runtimeStop?.kind === "mismatch")
  ) {
    // Stop from renderer to host There is a window; if verifier The next round has ended and the next round has begun
    // Continued abort The external controller It will kill the new execution that the user has not seen. execution id Not matching only noop.
    throw new V4CommandNoopError("guard.stopTargetChanged");
  }
  if (runtimeStop?.kind === "stopped") {
    // Cancellation and the queue/goal barriers cannot wait for a slow event sink.
    record.activeAbortController?.abort(new Error("v4 session stopped"));
    await Promise.all([
      holdFollowingQueue(host, record),
      pauseActiveGoal(host, record).then(async (paused) => {
        if (paused) await host.afterLegacyStateMutation?.(record, "session_stop_goal_paused");
      }),
    ]);
    // Keep the acknowledgement behind the recording attempt for reconnecting clients.
    await runtimeStop.stopRequestRecorded;
    if (payload.reclaimIfUnstarted === true) {
      return await tryReclaimUnstartedTurn(host, record, runtimeStop.turnId, () => waitForSessionIdle(record));
    }
    return undefined;
  }

  // compatible compact With old client: they don’t runtime foreground execution token, Still by
  // bootstrap The external controller Provided to cancel the window.
  const hadActivePrompt = Boolean(record.activeAbortController);
  let pausedGoal = false;
  if (hadActivePrompt) {
    pausedGoal = await pauseActiveGoal(host, record);
  }
  record.activeAbortController?.abort(new Error("v4 session stopped"));
  if (pausedGoal) {
    await host.afterLegacyStateMutation?.(record, "session_stop_goal_paused");
  }
  if (hadActivePrompt && payload.reclaimIfUnstarted === true) {
    return await tryReclaimUnstartedTurn(host, record, undefined, () => waitForSessionIdle(record));
  }
  return undefined;
}

/** The runtime closes its in-memory gate before persisting the hold. */
async function holdFollowingQueue(host: V4CommandCoreHost, record: V4SessionRecordView) {
  if ((host.getQueueLength?.(record.app.sessionId) ?? 0) <= 0) return;
  try {
    await record.app.setQueueAutoDrain(false);
  } catch (error) {
    host.logger?.warn?.("v4 stop failed to hold following queue", {
      error: error instanceof Error ? error.message : String(error),
      sessionId: record.app.sessionId,
    });
  }
}

/** Stop and Send queued now share the same goal pause. */
async function pauseActiveGoal(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
): Promise<boolean> {
  // Note: The method must be app call (do not destructure it; the implementation may depend on this and connected).
  const target = await record.app.readTarget();
  if (!target || target.status !== "active") {
    return false;
  }
  try {
    const paused = await record.app.updateTargetStatus("paused");
    return Boolean(paused);
  } catch (error) {
    host.logger?.warn?.("v4 stop failed to pause active goal", {
      error: error instanceof Error ? error.message : String(error),
      sessionId: record.app.sessionId,
    });
    return false;
  }
}

/** Question to wait Bootstrap turn and Core foreground command of finally All are released authority. */
export async function waitForSessionIdle(record: V4SessionRecordView): Promise<void> {
  const deadline = Date.now() + IDLE_POLL_TIMEOUT_MS;
  while (
    record.activeAbortController !== undefined ||
    record.app.runtime?.getActiveForegroundExecutionId?.() !== undefined
  ) {
    if (Date.now() >= deadline) {
      throw new V4SessionIdleTimeoutError(record.app.sessionId);
    }
    await new Promise((resolve) => setTimeout(resolve, IDLE_POLL_INTERVAL_MS));
  }
}

/** Waiting for the old execution release, return Core Is the front office actually cancelled? */
export async function preemptActiveTurnAndWait(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  options: {
    abortMessage: string;
    goalPausedMutationReason: string;
    preserveQueueAutoDrainOnCancel?: boolean;
  },
): Promise<boolean> {
  const bootstrapAbortController = record.activeAbortController;
  // background notification of model-only turn by Core runtime command
  // independently holding foreground authority, not created Bootstrap activeAbortController.
  // Ignoring this is wrong idle, It was then raised queue item steer back old notification turn.
  const runtimeStop = record.app.runtime?.stopActiveForegroundExecution?.({
    preserveQueueAutoDrainOnCancel: options.preserveQueueAutoDrainOnCancel === true,
    reason: options.abortMessage,
  });
  if (bootstrapAbortController || runtimeStop?.kind === "stopped") {
    const pausedGoal = await pauseActiveGoal(host, record);
    if (runtimeStop?.kind !== "stopped") {
      bootstrapAbortController?.abort(new Error(options.abortMessage));
    }
    if (pausedGoal) {
      await host.afterLegacyStateMutation?.(record, options.goalPausedMutationReason);
    }
  }
  await waitForSessionIdle(record);
  return runtimeStop?.kind === "stopped";
}

export const sessionFlowHandlers = { sendText, sendDesignImplementation: sendText, stop };
