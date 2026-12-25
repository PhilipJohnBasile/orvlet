import { buildContextCapacityNoticeEntry, buildUnattendedFullAccessNoticeEntry } from "@orvlet/contracts";
import {
  SESSION_ENTRY_POLICY_DECISION,
  SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
  SESSION_ENTRY_USER_INPUT_AUTO_RESOLUTION,
  SessionEventType,
  createMessageId,
  createPartId,
  traceContextToLogContext,
  type MessageId,
  type PartId,
  type SessionEvent,
  type SessionId,
  type TargetCompletionVerificationPayload,
  type TraceContext,
  type TurnInputIntentMetadata,
  type TurnSteerHoldReason,
  type UserInputAutoResolutionUpdatedPayload,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { buildPersistedConversationInputIntent } from "./input-intent-persistence.js";
import { persistWorkspaceCheckpointEntry, persistWorkspaceFileRewindEntry } from "./workspace-checkpoint-persistence.js";

export async function persistDurableSessionEvent(
  this: AgentRuntimeInternal,
  event: SessionEvent,
  traceContext: TraceContext,
): Promise<void> {
  if (!this.sessionStore) return;

  if (event.type === SessionEventType.ContextReloaded
    && event.payload !== null && typeof event.payload === "object"
    && Object.prototype.hasOwnProperty.call(event.payload, "capacityNotice")) {
    if (!this.sessionStore.saveSessionEntry) throw new Error("Context notice persistence is unavailable");
    await this.sessionStore.saveSessionEntry(buildContextCapacityNoticeEntry(event));
    return;
  }

  // The unattended Full access notice stays in the run's record after a restart (row #3453).
  if (event.type === SessionEventType.UnattendedFullAccessAttenuated) {
    try {
      await this.sessionStore.saveSessionEntry?.(buildUnattendedFullAccessNoticeEntry(event));
    } catch (error) {
      this.logger?.warn("Failed to persist the unattended Full access notice", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "unattended_full_access_notice.persist_failed",
        module: "core.runtime",
        status: "failed",
      });
    }
    return;
  }

  // A content-policy decision record is kept with the task for later review
  // (specs/content-policy-classification.md, "Record"); the record never holds the content.
  if (event.type === SessionEventType.DecisionReported) {
    const record = (event.payload as { policyDecision?: unknown } | null)?.policyDecision;
    if (record === undefined || !this.sessionStore.saveSessionEntry) return;
    try {
      await this.sessionStore.saveSessionEntry({
        id: `policy-decision:${event.id}`,
        sessionID: event.sessionId,
        type: SESSION_ENTRY_POLICY_DECISION,
        touchSession: false,
        time: { created: event.timestamp.getTime(), updated: event.timestamp.getTime() },
        data: { record, eventId: event.id, ...(event.turnId ? { turnId: event.turnId } : {}) },
      });
    } catch (error) {
      this.logger?.warn("Failed to persist a content-policy decision record", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "policy_decision.persist_failed",
        module: "core.runtime",
        status: "failed",
      });
    }
    return;
  }

  if (event.type === SessionEventType.CheckpointCreated) {
    await persistWorkspaceCheckpointEntry(this, event, traceContext);
    return;
  }

  if (event.type === SessionEventType.RewindTriggered) {
    await persistWorkspaceFileRewindEntry(this, event, traceContext);
    return;
  }

  if (event.type === SessionEventType.UserInputAutoResolutionUpdated) {
    const payload = event.payload as UserInputAutoResolutionUpdatedPayload;
    try {
      await this.sessionStore.saveSessionEntry?.({
        id: `user-input-auto-resolution:${payload.interactionId}`,
        sessionID: event.sessionId,
        type: SESSION_ENTRY_USER_INPUT_AUTO_RESOLUTION,
        time: {
          created: payload.autoResolution.startedAt,
          updated: event.timestamp.getTime(),
        },
        data: {
          interactionId: payload.interactionId,
          toolCallId: payload.toolCallId,
          autoResolution: payload.autoResolution,
          eventId: event.id,
          sequenceNumber: event.sequenceNumber,
          traceId: event.traceId,
          ...(event.turnId ? { turnId: event.turnId } : {}),
        },
      });
    } catch (error) {
      // Reason: Automatic termination of absolute time if only in memory eventStore, CLI Open the 5 minute window by error.
      // session entry Use of interactionId Stable overlays the latest phase, read-only takes the final state on recovery.
      this.logger?.warn("Failed to persist user input auto-resolution state", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "user_input_auto_resolution.persist_failed",
        interactionId: payload.interactionId,
        module: "core.runtime",
        status: "failed",
      });
    }
    return;
  }

  // ── session_input The book: queue/steer Life cycle accounting ──
  // In the event processing (not each launch point): TurnSteerQueued/Discarded There is 5+ a launch point
  // (steer/The editor reverses/Only removed/clear/resume Cleaning), single point connection is guaranteed not missing. promotion in
  // drain Atom Complete at Persistence (Photo) persistUserPrompt sessionInputId The road, not through here.
  if (event.type === SessionEventType.TurnSteerQueued) {
    const payload = event.payload as {
      pendingInputId: string;
      input: string;
      commandKind?: string;
      delivery?: "guide" | "queue";
      intent?: TurnInputIntentMetadata;
      holdReason?: TurnSteerHoldReason;
      toolDisallowlist?: readonly string[];
    };
    const conversationInputIntent = buildPersistedConversationInputIntent(
      payload.input,
      payload.intent,
      "queued",
    );
    try {
      await this.sessionStore.saveSessionInput?.({
        id: payload.pendingInputId,
        sessionID: event.sessionId,
        kind: payload.intent?.kind ?? payload.commandKind ?? "sendText",
        delivery: payload.delivery ?? "queue",
        payload: {
          text: payload.input,
          ...(payload.intent ? { intent: payload.intent } : {}),
          ...(conversationInputIntent ? { conversationInputIntent } : {}),
          // Lets a resumed runtime restore, rather than discard, an input held for worktree setup.
          ...(payload.holdReason ? { holdReason: payload.holdReason } : {}),
          // A restored input keeps the tools it was refused (never wider after a restart).
          ...(payload.toolDisallowlist ? { toolDisallowlist: [...payload.toolDisallowlist] } : {}),
          // Tells a resume whether this input belongs to the running application or an earlier one.
          ...(this.config.applicationRunId ? { applicationRunId: this.config.applicationRunId } : {}),
        },
      });
    } catch (error) {
      this.logger?.warn("Failed to admit session input to ledger", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session_input.admit_failed",
        module: "core.runtime",
        pendingInputId: payload.pendingInputId,
        status: "failed",
      });
    }
    return;
  }
  if (event.type === SessionEventType.TurnSteerDeliveryChanged) {
    const payload = event.payload as {
      admittedDelivery: "queue";
      intent?: TurnInputIntentMetadata;
      pendingInputId: string;
    };
    try {
      await this.sessionStore.updateSessionInputs?.({
        sessionID: event.sessionId,
        updates: [
          {
            delivery: payload.admittedDelivery,
            id: payload.pendingInputId,
            ...(payload.intent ? { intent: payload.intent } : {}),
          },
        ],
      });
    } catch (error) {
      this.logger?.warn("Failed to persist session input delivery fallback", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session_input.delivery_change_failed",
        module: "core.runtime",
        pendingInputId: payload.pendingInputId,
        status: "failed",
      });
    }
    return;
  }
  if (event.type === SessionEventType.TurnSteerDiscarded) {
    const payload = event.payload as {
      pendingInputIds: string[];
      reason?: string;
    };
    // sendQueuedNow Only after the right to exercise has been retained queue The project is removed; in this moment, if ledger
    // Tagged as cancelled, will be made remove→The Background user message promotion The collapse between the lost window.
    // preserve admitted, Then by persistUserPrompt Atoms are placed promoted; If the process is removed, restore cleaning
    // It will clarify it discarded/session_resumed.
    if (payload.reason === "promoted") return;
    // session_resumed=Restart the non-reserved bar (decision, non-sessions); the rest of the user’s actions are returned cancelled.
    const status = payload.reason === "session_resumed" ? "discarded" : "cancelled";
    for (const pendingInputId of payload.pendingInputIds) {
      try {
        await this.sessionStore.settleSessionInput?.({
          id: pendingInputId,
          sessionID: event.sessionId,
          status,
          reason: payload.reason,
        });
      } catch (error) {
        this.logger?.warn("Failed to settle session input in ledger", {
          ...traceContextToLogContext(traceContext),
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "session_input.settle_failed",
          module: "core.runtime",
          pendingInputId,
          status: "failed",
        });
      }
    }
    return;
  }

  if (event.type !== SessionEventType.TargetCompletionVerification) {
    return;
  }

  try {
    const timestamp = event.timestamp.getTime();
    const payload = event.payload as TargetCompletionVerificationPayload;
    const timelinePartId = targetCompletionVerificationTimelinePartId(payload);
    const existingTimeline = await readExistingTimelineTiming.call(this, {
      partID: timelinePartId,
      sessionID: event.sessionId,
    });
    const created = existingTimeline?.messageCreated ?? timestamp;
    const startedAt = existingTimeline?.partStarted ?? timestamp;
    if (this.sessionStore.saveSessionEntry) {
      await this.sessionStore.saveSessionEntry({
        id: String(event.id),
        sessionID: event.sessionId,
        type: SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
        time: {
          created: timestamp,
          updated: timestamp,
        },
        // goal verifier The life cycle is recovery UI The business facts of rotating and dividing lines;
        // Only write memory eventStore This will result in the cold start goal iteration/todo The group is lost.
        data: {
          eventId: event.id,
          payload: event.payload,
          sequenceNumber: event.sequenceNumber,
          traceId: event.traceId,
          ...(event.turnId ? { turnId: event.turnId } : {}),
        },
      });
    }
    await this.persistAssistantTimelinePartForSession({
      sessionId: event.sessionId,
      messageID: targetCompletionVerificationTimelineMessageId(payload),
      partID: timelinePartId,
      parentID: payload.anchorAssistantMessageId,
      created,
      completed: payload.status === "started" ? undefined : timestamp,
      finish: payload.status,
      timeline: {
        timelineType: "goal_verification",
        display: "separator",
        status: payload.status,
        anchorMessageId: payload.anchorAssistantMessageId,
        anchorTurnId: payload.anchorTurnId,
        targetId: payload.targetId,
        verificationId: payload.verificationId,
        goalIteration: payload.goalIteration,
        verification: payload.verification,
        time: {
          start: startedAt,
          end: payload.status === "started" ? undefined : timestamp,
        },
      },
      traceContext,
    });
  } catch (error) {
    this.logger?.warn("Failed to persist target completion verification event", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "session_entry.target_completion_verification.persist_failed",
      module: "core.runtime",
      sessionEventType: event.type,
      status: "failed",
    });
  }
}

function targetCompletionVerificationTimelineMessageId(
  payload: TargetCompletionVerificationPayload,
): MessageId {
  return createMessageId(`goal_verify_${targetCompletionVerificationTimelineKey(payload)}`);
}

function targetCompletionVerificationTimelinePartId(
  payload: TargetCompletionVerificationPayload,
): PartId {
  return createPartId(`goal_verify_${targetCompletionVerificationTimelineKey(payload)}_timeline`);
}

function targetCompletionVerificationTimelineKey(
  payload: TargetCompletionVerificationPayload,
): string {
  return payload.goalIteration !== undefined
    ? `${payload.targetId}_${payload.goalIteration}`
    : payload.verificationId;
}

async function readExistingTimelineTiming(
  this: AgentRuntimeInternal,
  input: { partID: PartId; sessionID: SessionId },
): Promise<{ messageCreated?: number; partStarted?: number } | undefined> {
  const messages = await this.sessionStore?.messages({ sessionID: input.sessionID });
  if (!messages) return undefined;
  for (const message of messages) {
    const part = message.parts.find((candidate) => candidate.id === input.partID);
    if (part?.type !== "timeline") continue;
    return {
      messageCreated: message.info.time.created,
      partStarted: part.time?.start,
    };
  }
  return undefined;
}
