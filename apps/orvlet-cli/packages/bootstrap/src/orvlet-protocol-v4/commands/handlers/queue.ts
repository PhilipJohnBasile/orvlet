import {
  editReservedQueueItem,
  isQueueEditActive,
  lockQueueItemEdit,
  QueueEditLockedError,
  releaseQueueItemEdit,
} from "../../queue-edit-lock.js";
// queue The Command Group: deleteQueueItem / editQueueItem / reorderQueueItem / setAutoDrain /
// setFollowupMode / sendQueuedNow (Original rework, group file sample see session-flow.ts).
// Logic of decision-making core (app The Layer queue API, The Group 1 has been transferred; queueItemId ≡ core of
// pendingInputId (the same id There is no need for translation). queue Changed events are core runtime emitted by itself,
// by gateway ingest advance v4 projected — the group does not need legacy the broadcasting band.
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { mapAttachmentRefsToTurnAttachments } from "../attachment-refs.js";
import { inputIntentMetadataFromQueueItem } from "../input-intent.js";
import { startPromptTurn } from "../prompt-turn.js";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";
import {
  applyGoalCommand,
  parseGoalObjectiveFromCommandText,
  startManualCompact,
  V4GoalCompactRejectedError,
} from "./goal-compact.js";
import { preemptActiveTurnAndWait, waitForSessionIdle } from "./session-flow.js";
import { isSessionTurnRunning } from "./session-turn-running.js";
import { V4CommandNoopError } from "../../v4-gateway.js";
import { commandExecutionContextOf } from "../admission.js";
export { V4SessionIdleTimeoutError } from "./session-flow.js";

/** sendQueuedNow The original text is not found in the project (was drain/removed or id not valid)→ to refuse. */
class V4QueueItemTextUnavailableError extends Error {
  constructor(queueItemId: string) {
    super(`v4 sendQueuedNow queue item text unavailable: ${queueItemId}`);
    this.name = "V4QueueItemTextUnavailableError";
  }
}

class V4QueueItemReservedError extends Error {
  readonly reasonCode = "guard.queueItemReserved";
  constructor(queueItemId: string) {
    super(`v4 sendQueuedNow queue item already reserved: ${queueItemId}`);
    this.name = "V4QueueItemReservedError";
  }
}

class V4QueuePromotionCommitError extends Error {
  readonly reasonCode = "fault.command.queuePromotionCommitFailed";
  constructor(queueItemId: string) {
    super(`v4 sendQueuedNow started but failed to remove queue item: ${queueItemId}`);
    this.name = "V4QueuePromotionCommitError";
  }
}

class V4QueueItemNotEditableError extends Error {
  readonly reasonCode = "guard.queueItemNotEditable";
  constructor(queueItemId: string) {
    super(`v4 queue item is not editable: ${queueItemId}`);
    this.name = "V4QueueItemNotEditableError";
  }
}

export class V4QueuePromotionLeaseUnavailableError extends Error {
  readonly reasonCode = "guard.queuePromotionBusy";
  constructor(activeLeaseId?: string) {
    super(
      activeLeaseId
        ? `v4 queue promotion is owned by another lease: ${activeLeaseId}`
        : "v4 queue promotion requires an idle Core runtime",
    );
    this.name = "V4QueuePromotionLeaseUnavailableError";
  }
}

async function deleteQueueItem(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["deleteQueueItem"];
  const record = requireRecord(host, envelope.sessionId);
  // Untold (combined with drain/Repeated removal of the contest)= noop, Not a failure; stay warn for the observation.
  if (isQueueEditActive(record, payload.queueItemId)) throw new QueueEditLockedError();
  const removed = await record.app.removeQueueItem(payload.queueItemId);
  if (!removed) {
    host.logger?.warn?.("v4 deleteQueueItem missed", {
      queueItemId: payload.queueItemId,
      sessionId: record.app.sessionId,
    });
    // Unfortunate has returned undefined, gateway It will match drain/Remove the errors repeatedly accepted;
    // queue Returning Editing can therefore restore the old projections that have been consumed composer.
    throw new V4CommandNoopError("queue.itemMissing");
  }
  if (host.getQueueLength?.(record.app.sessionId) === 0) {
    await record.app.setQueueAutoDrain(true);
  }
  return undefined;
}

async function editQueueItem(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["editQueueItem"];
  const record = requireRecord(host, envelope.sessionId);
  const queueItem = host.getQueueItem?.(record.app.sessionId, payload.queueItemId) ?? null;
  if (queueItem?.kind === "compact") {
    // compact is typed maintenance intent; The permission to change the text will disguise it as a normal input,
    // but commandKind Still is compact, Consumption is produced and UI Compression side effects that are inconsistent in the text.
    throw new V4QueueItemNotEditableError(payload.queueItemId);
  }
  // core reducer same id Updated location; unfortunate = noop + warn (same delete The competition language).
  const edited = await editReservedQueueItem(host, envelope, record);
  if (!edited) {
    throw new V4CommandNoopError("queue.itemMissing");
  }
  return undefined;
}

async function reorderQueueItem(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["reorderQueueItem"];
  const record = requireRecord(host, envelope.sessionId);
  // beforeQueueItemId = null → Transfer to the end of the agreement and app API The same form, direct transmission).
  if (isQueueEditActive(record, payload.queueItemId) ||
      (payload.beforeQueueItemId && isQueueEditActive(record, payload.beforeQueueItemId))) throw new QueueEditLockedError();
  const moved = await record.app.reorderQueueItem(payload.queueItemId, payload.beforeQueueItemId);
  if (!moved) {
    host.logger?.warn?.("v4 reorderQueueItem missed", {
      queueItemId: payload.queueItemId,
      sessionId: record.app.sessionId,
    });
  }
  return undefined;
}

async function setAutoDrain(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["setAutoDrain"];
  const record = requireRecord(host, envelope.sessionId);
  if (payload.autoDrain) await waitForSessionIdle(record);
  await record.app.setQueueAutoDrain(payload.autoDrain);
  if (payload.autoDrain) {
    // Not only authorized: idle No suspension active turn You can start the team. reuse CLI
    // Authority ready hook, busy only armed, idle At the time immediately sendQueuedNow The atomic path is increased.
    await host.afterLegacyStateMutation?.(record, "queue_auto_drain_resumed");
  }
  return undefined;
}

async function setFollowupMode(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["setFollowupMode"];
  const record = requireRecord(host, envelope.sessionId);
  await record.app.setFollowupMode(payload.mode);
  return undefined;
}

/**
 * sendQueuedNow: reserve → Core promotion lease → stop barrier → start/promote → remove.
 * - must be read in full QueueItem; text-only fallback will lose sourceCommandId/Additional/client/order, Prohibited use.
 * - stop Recycled session-flow The meaning: goal-pause barrier (otherwise verifier not received abort when
 *   queue cannot drain)→ abort; only abort No await.
 * - Wait idle Locked by the back turn of finally Release (see the prompt-turn The document head 3),
 *   abort It will be repeated immediately "A prompt is already running", The lock must be released.
 * - start The previous step failed release reservation, The original place is retained; start Only after success remove.
 */
async function sendQueuedNow(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["sendQueuedNow"];
  const record = requireRecord(host, envelope.sessionId);
  const reservationId = envelope.commandId;
  const autoDrainPromotion = commandExecutionContextOf(envelope)?.autoDrainPromotion === true;
  if (isQueueEditActive(record, payload.queueItemId)) {
    if (autoDrainPromotion) return undefined;
    throw new QueueEditLockedError();
  }
  const foregroundPromotionLeaseId = `queue-promotion:${reservationId}`;
  const traceOptions = { traceContext: record.traceContext };
  let queueItemReserved = false;
  let startAdmitted = false;
  let leaseReleaseOwnedByBackground = false;
  let foregroundPromotionLeaseAcquired = false;
  try {
    const queueItem = host.getQueueItem?.(record.app.sessionId, payload.queueItemId) ?? null;
    if (queueItem === null) {
      throw new V4QueueItemTextUnavailableError(payload.queueItemId);
    }
    const acquirePromotionLease = (mode: "after-current" | "auto-drain"): boolean => {
      const leaseResult = record.app.runtime.acquireForegroundPromotionLease({
        leaseId: foregroundPromotionLeaseId,
        mode,
        promotedInputId: queueItem.sourceCommandId,
      });
      if (mode === "auto-drain" && leaseResult.kind === "held") return false;
      if (leaseResult.kind !== "acquired") {
        throw new V4QueuePromotionLeaseUnavailableError(
          leaseResult.kind === "conflict" ? leaseResult.leaseId : undefined,
        );
      }
      foregroundPromotionLeaseAcquired = true;
      return true;
    };
    // A held queue waits for Resume. Do not reserve the head or schedule a busy-session retry.
    if (autoDrainPromotion && !acquirePromotionLease("auto-drain")) return undefined;
    if (!(await record.app.reserveQueueItem(payload.queueItemId, reservationId, traceOptions))) {
      if (autoDrainPromotion && isQueueEditActive(record, payload.queueItemId)) return undefined;
      throw new V4QueueItemReservedError(payload.queueItemId);
    }
    queueItemReserved = true;
    const objective =
      queueItem.kind === "sendGoalCommand"
        ? parseGoalObjectiveFromCommandText(queueItem.text)
        : undefined;
    if (queueItem.kind === "sendGoalCommand" && !objective) {
      throw new V4GoalCompactRejectedError("emptyObjective", "Usage: /goal <objective>");
    }
    const attachments =
      queueItem.kind === "compact"
        ? undefined
        : await mapAttachmentRefsToTurnAttachments(record.app, queueItem.attachments);
    // Send now in Join mode (specs/queued-prompts.md): an ordinary message joins the running turn as a
    // guide; its running commands and agents continue in the background. Nothing is stopped.
    const joinRunningTurn =
      !autoDrainPromotion &&
      payload.sendNowMode === "join" &&
      queueItem.kind !== "compact" &&
      queueItem.kind !== "sendGoalCommand" &&
      isSessionTurnRunning(record);
    if (!autoDrainPromotion && !joinRunningTurn) acquirePromotionLease("after-current");
    let preempted = false;
    if (!autoDrainPromotion && !joinRunningTurn) {
      preempted = await preemptActiveTurnAndWait(host, record, {
        abortMessage: "v4 sendQueuedNow preempts active turn",
        goalPausedMutationReason: "send_queued_now_goal_paused",
        preserveQueueAutoDrainOnCancel: true,
      });
    }
    if (
      !(await record.app.markQueueItemPromoting(payload.queueItemId, reservationId, traceOptions))
    ) {
      throw new V4QueueItemReservedError(payload.queueItemId);
    }
    if (queueItem.kind === "compact") {
      await startManualCompact(host, record, queueItem.sourceCommandId, foregroundPromotionLeaseId);
      leaseReleaseOwnedByBackground = true;
    } else if (queueItem.kind === "sendGoalCommand") {
      const intent = inputIntentMetadataFromQueueItem(queueItem, objective ?? queueItem.text);
      const goalContinuationWillStart = !(
        intent.planEnabled ??
        record.app.runtime?.getPlanEnabled?.() ??
        record.app.getMode?.() === "plan"
      );
      await applyGoalCommand(host, record, {
        displayText: queueItem.text,
        foregroundPromotionLeaseId,
        inputId: queueItem.sourceCommandId,
        intent,
        objective: objective!,
      });
      leaseReleaseOwnedByBackground = goalContinuationWillStart;
    } else {
      const queuedIntent = inputIntentMetadataFromQueueItem(queueItem, queueItem.text);
      const intent = joinRunningTurn
        ? (() => {
            // A guide of the running turn, no longer a queue item.
            const { queueItemId: _queueItemId, queuePosition: _queuePosition, ...rest } = queuedIntent;
            return { ...rest, requestedDelivery: "guide", admittedDelivery: "guide" } as typeof queuedIntent;
          })()
        : queuedIntent;
      const started = await startPromptTurn(host, record, {
        content: queueItem.text,
        inputId: queueItem.sourceCommandId,
        // Manual upgrading if the actual capture of the old execution, as well as human steer; Automatic drain This sign does not occur.
        ...(preempted && !attachments?.length ? { inputPresentation: "user_steer" as const } : {}),
        intent,
        ...(joinRunningTurn ? {} : { requireIdle: true }),
        toolDisallowlist: queueItem.toolDisallowlist,
        ...(attachments ? { attachments } : {}),
      });
      // previous fake app/Compatibility Command may not return admission receipt; actual app has been Core admission
      // The end started Examination is clear queued/rejected to judge promotion Not to start.
      // A joined message is admitted as the running turn's pending guide ("queued" there).
      if (started.admission.kind === "rejected" || (started.admission.kind === "queued" && !joinRunningTurn)) {
        throw new V4QueuePromotionLeaseUnavailableError();
      }
    }
    startAdmitted = true;
    const removed = await record.app.removeQueueItem(payload.queueItemId, {
      reason: "promoted",
      reservationId,
      ...traceOptions,
    });
    if (!removed) throw new V4QueuePromotionCommitError(payload.queueItemId);
    // The guide is admitted and the queue item gone: the running work moves to the background now,
    // so the turn's next model request carries the message.
    if (joinRunningTurn) record.app.runtime?.moveRunningWorkToBackground?.();
    if (queueItem.kind === "compact") {
      // no-op compact Maybe in promoting It is completed before it is removed ready hook What we see at this time
      // Still is dispatch=promoting, I can’t continue to consume the next typed intent. Once again after deletion mutation
      // The boundary can close this competition; normal slow compact because of active controller The existence will not repeat drain.
      await host.afterLegacyStateMutation?.(record, "queue_compact_promoted");
    }
    return undefined;
  } finally {
    if (foregroundPromotionLeaseAcquired && !leaseReleaseOwnedByBackground) {
      record.app.runtime.releaseForegroundPromotionLease(foregroundPromotionLeaseId);
    }
    // start once admitted cannot release, otherwise remove The other end will be repeated at an unusual time; in this time it will be kept
    // promoting The manifestation resync/Disadvantages of treatment. start Failure back to safety queued.
    if (queueItemReserved && !startAdmitted) {
      await record.app.releaseQueueItemReservation(
        payload.queueItemId,
        reservationId,
        traceOptions,
      );
    }
  }
}

export const queueHandlers = {
  lockQueueItemEdit,
  releaseQueueItemEdit,
  deleteQueueItem,
  editQueueItem,
  reorderQueueItem,
  setAutoDrain,
  setFollowupMode,
  sendQueuedNow,
};
