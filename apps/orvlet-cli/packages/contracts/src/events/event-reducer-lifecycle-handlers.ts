import { SessionEventType as EventTypes } from "./session.events.js";
import type { EventReducerHandlers } from "./event-reducer-handlers.js";
import type {
  SessionCreatedPayload,
  SessionCompactedPayload,
  SessionModeChangedPayload,
  TurnCompletePayload,
  ModelCompletePayload,
  TargetChangedPayload,
  TargetCompletionVerificationPayload,
  TurnErrorPayload,
} from "./session.events.js";
import type {
  StreamRecoveryAnchorPayload,
  StreamingToolLedgerPayload,
} from "./stream-recovery.events.js";
import { getModelUsageContextTokens } from "../model/index.js";
import { parseCheckpointCreatedPayload, parseRewindTriggeredPayload } from "../rewind/index.js";
import {
  GOAL_COMPLETION_VERIFICATION_QUERY_SOURCE,
  failedGoalCompletionVerification,
  parseGoalCompletionVerificationText,
} from "../tools/target.js";
import type { SessionStatus } from "../interfaces/session.port.js";
import {
  applyCompactBoundary,
  applyStreamRecoveryAnchorCreated,
  applyStreamingToolLedgerUpdate,
} from "./event-reducer-helpers.js";

function shouldModelCompleteUpdateContextUsed(payload: ModelCompletePayload): boolean {
  if (payload.querySource !== undefined) {
    return payload.querySource === "main_turn";
  }

  // Compatible with old-version main sessions that have no event querySource history data; tools/Internal submission model calls
  // This field may also be missing, but stopReason will be marked tool_internal, and it cannot override the main session.
  return payload.stopReason !== "tool_internal";
}

export function createLifecycleEventHandlers(): EventReducerHandlers {
  return {
    [EventTypes.SessionCreated]: (p, e) => {
      const payload = e.payload as SessionCreatedPayload;
      return {
        ...p,
        id: e.sessionId,
        mode: payload.mode,
        planEnabled: payload.planEnabled ?? payload.mode === "plan",
        contextWindow: payload.contextWindow,
        createdAt: e.timestamp,
        updatedAt: e.timestamp,
        status: "idle" as SessionStatus,
      };
    },

    [EventTypes.TurnStarted]: (p, e) => {
      return {
        ...p,
        currentTurnId: e.turnId,
        // The previous round's provider failure is written to projection.lastError; after a new message is received,
        // Old errors are no longer current task facts. They must be cleaned at the source so readSession/getTaskSnapshot does not repeat stale lines.
        lastError: undefined,
        turnCount: p.turnCount + 1,
        status: "running" as SessionStatus,
        updatedAt: e.timestamp,
      };
    },

    [EventTypes.SessionCompacted]: (p, e) => {
      const payload = e.payload as SessionCompactedPayload;
      return applyCompactBoundary(p, payload.compactBoundary, e.timestamp);
    },

    [EventTypes.SessionModeChanged]: (p, e) => {
      const payload = e.payload as SessionModeChangedPayload;
      return {
        ...p,
        ...(payload.permissionGrant
          ? {
              pendingSteerInputs: p.pendingSteerInputs.map((item) =>
                payload.permissionGrant!.queueItemIds.includes(item.pendingInputId) && item.intent
                  ? { ...item, intent: { ...item.intent, mode: "yolo" as const } }
                  : item,
              ),
            }
          : {}),
        mode: payload.mode,
        planEnabled: payload.planEnabled ?? payload.mode === "plan",
        updatedAt: e.timestamp,
      };
    },

    [EventTypes.CompactBoundary]: (p, e) => {
      return applyCompactBoundary(p, e.payload, e.timestamp);
    },

    [EventTypes.CheckpointCreated]: (p, e) => {
      const payload = parseCheckpointCreatedPayload(e.payload);
      return {
        ...p,
        lastCheckpoint: {
          checkpointId: payload.checkpointId,
          compactBoundaryId: payload.compactBoundaryId,
          coveredByCompact: payload.coveredByCompact,
          createdAt: e.timestamp,
          fileCount: payload.fileCount,
          messageId: payload.messageId,
          targetMessageId: payload.targetMessageId,
          toolMessageId: payload.toolMessageId,
          scope: payload.scope,
          snapshotRef: payload.snapshotRef,
        },
        updatedAt: e.timestamp,
      };
    },

    [EventTypes.RewindTriggered]: (p, e) => {
      const payload = parseRewindTriggeredPayload(e.payload);
      return {
        ...p,
        lastRewind: {
          compactBoundaryId: payload.compactBoundaryId,
          reason: payload.reason,
          rewindId: payload.rewindId,
          scope: payload.scope,
          strategy: payload.strategy,
          targetCheckpointId: payload.targetCheckpointId,
          targetMessageId: payload.targetMessageId,
          triggeredAt: e.timestamp,
        },
        updatedAt: e.timestamp,
      };
    },

    [EventTypes.TurnComplete]: (p, e) => {
      const payload = e.payload as TurnCompletePayload;
      return {
        ...p,
        status: "idle" as SessionStatus,
        totalTokenCount: p.totalTokenCount + payload.tokenCount,
        updatedAt: e.timestamp,
      };
    },

    [EventTypes.ModelComplete]: (p, e) => {
      const payload = e.payload as ModelCompletePayload;
      if (payload.querySource === GOAL_COMPLETION_VERIFICATION_QUERY_SOURCE) {
        return {
          ...p,
          targetCompletionVerifications: [
            ...p.targetCompletionVerifications,
            parseGoalCompletionVerificationText(payload.content),
          ],
          updatedAt: e.timestamp,
        };
      }
      // The entry bar's context usage represents only the latest request the main session sends to the provider.
      // Title generation, compressed summary, sub-agent, and tool internal model calls are not part of the current main session usage shown below,
      // If their usage were folded into the projection, the UI would show small sidecar requests such as 89/1m.
      if (!shouldModelCompleteUpdateContextUsed(payload)) {
        return {
          ...p,
          updatedAt: e.timestamp,
        };
      }
      // In AI SDK v6, provider input is already total input (including cache read/write);
      // Use the unified helper to calculate context usage, avoiding repeated cache breakdown.
      const contextUsed = getModelUsageContextTokens(payload.usage);
      return {
        ...p,
        ...(contextUsed !== undefined ? { contextUsed } : {}),
        ...(typeof payload.contextWindow === "number" && payload.contextWindow > 0
          ? { lastRequestContextWindow: payload.contextWindow }
          : {}),
        ...(Array.isArray(payload.contextUsageBreakdown)
          ? { contextUsageBreakdown: payload.contextUsageBreakdown }
          : {}),
        updatedAt: e.timestamp,
      };
    },

    [EventTypes.StreamingToolLedgerUpdated]: (p, e) => {
      return applyStreamingToolLedgerUpdate(
        p,
        e.payload as StreamingToolLedgerPayload,
        e.timestamp,
      );
    },

    [EventTypes.StreamRecoveryAnchorCreated]: (p, e) => {
      return applyStreamRecoveryAnchorCreated(
        p,
        e.payload as StreamRecoveryAnchorPayload,
        e.timestamp,
      );
    },

    [EventTypes.TargetChanged]: (p, e) => {
      const payload = e.payload as TargetChangedPayload;
      const targetChanged =
        payload.action === "set" && payload.previousTarget?.targetID !== payload.target?.targetID;
      return {
        ...p,
        target: payload.target,
        targetCompletionVerifications: targetChanged ? [] : p.targetCompletionVerifications,
        targetCompletionVerificationTimeline: targetChanged
          ? []
          : p.targetCompletionVerificationTimeline,
        updatedAt: e.timestamp,
      };
    },

    [EventTypes.TargetCompletionVerification]: (p, e) => {
      const payload = e.payload as TargetCompletionVerificationPayload;
      const existing = p.targetCompletionVerificationTimeline.find(
        (item) =>
          item.verificationId === payload.verificationId ||
          (payload.goalIteration !== undefined &&
            item.targetId === payload.targetId &&
            item.goalIteration === payload.goalIteration),
      );
      const startedAt =
        existing?.startedAt ?? (payload.status === "started" ? e.timestamp : undefined);
      // The goal verification identity tested by the UI is target + iteration; verificationId is only attempted once.
      // started/completed or recover if only verificationId The combination will add the same round of target scale to multiple horizons.
      const goalIteration =
        payload.goalIteration ??
        existing?.goalIteration ??
        p.targetCompletionVerificationTimeline.length + 1;
      const nextTimelineItem = {
        targetId: payload.targetId,
        status: payload.status,
        verificationId: payload.verificationId,
        ...(payload.verification ? { verification: payload.verification } : {}),
        goalIteration,
        ...((payload.anchorAssistantMessageId ?? existing?.anchorAssistantMessageId)
          ? {
              anchorAssistantMessageId:
                payload.anchorAssistantMessageId ?? existing?.anchorAssistantMessageId,
            }
          : {}),
        ...((payload.anchorTurnId ?? existing?.anchorTurnId)
          ? { anchorTurnId: payload.anchorTurnId ?? existing?.anchorTurnId }
          : {}),
        ...(startedAt ? { startedAt } : {}),
        updatedAt: e.timestamp,
      };
      const nextTimeline = existing
        ? p.targetCompletionVerificationTimeline.map((item) =>
            item === existing ? nextTimelineItem : item,
          )
        : [...p.targetCompletionVerificationTimeline, nextTimelineItem];
      return {
        ...p,
        // failed_closed/cancelled no model_complete The result of the incident must be lifecycle The conclusion of supplementing the summary of the account;
        // Normal completed Continued by existing model_complete Projects to avoid new old events to count the same test twice.
        targetCompletionVerifications:
          payload.status === "failed_closed" || payload.status === "cancelled"
            ? [
                ...p.targetCompletionVerifications,
                payload.verification ??
                  failedGoalCompletionVerification(
                    "The completion verifier did not return a persisted result.",
                  ),
              ]
            : p.targetCompletionVerifications,
        targetCompletionVerificationTimeline: nextTimeline,
        updatedAt: e.timestamp,
      };
    },

    [EventTypes.TurnError]: (p, e) => {
      const payload = e.payload as TurnErrorPayload;
      return {
        ...p,
        status: "error" as SessionStatus,
        // projection It is reopened/The data source to restore the link must be kept true provider/subagent The root.
        lastError: {
          type: payload.error.type,
          ...(payload.error.code ? { code: payload.error.code } : {}),
          message: payload.error.message,
          ...(payload.error.detail ? { detail: payload.error.detail } : {}),
          // TurnError of provider/network The reason is live and cold projection Common facts;
          // previous reducer Only the documents and code, resulting in the follow-up task meta/telemetry cannot be distinguished provider to refuse.
          ...(payload.error.attribution ? { attribution: payload.error.attribution } : {}),
        },
        updatedAt: e.timestamp,
      };
    },

  };
}
