// Transcript → SessionEvent The synthesis ( reduce(transcript) ≡ reduce(events)").
//
// The motivation: v4 Projections are the source of events, but some historical mutations (pure dialogue) fork copy message Not copied event,
// rewind Cut just moving message The book will give session The event logs cannot be covered transcript. Cold subscription
// Hydration does not recover event history from the event log ("fork-child history").
//
// This module is message of the transcript the opposite becomes reducer can be consumed SessionEvent the sequence —
// Repeat the whole set ProductProjection Logic, no need to write anymore message→row The parallel assembly.
// Synthesized events serve "view rebuilding": you only need to produce the smallest sequence that is "reconnect-equal" to the real event flow.
// v4 Cold recovery can only be restored ProductProjection The event is known; if transcript in
// tool/reasoning/subagent/compact part Without reverse synthesis, the historical visible operation mode after reactivation will disappear from the fast picture.
import { tasteReplyAttributionSchema } from "@orvlet/shared";
import { parseExternalAgentChildRecord } from "@orvlet/shared/external-agent-children";
import type { MessagePart, MessageWithParts } from "@orvlet/contracts";
import { CoreErrorType, parseCompletedToolPartMetadata, SessionEventType } from "@orvlet/contracts";
import { shouldHideInvalidToolCallFromProduct } from "../tool-call-product-visibility.js";
import type {
  AssistantSynthesisState,
  PushEvent,
  TurnResultForHydration,
} from "./transcript-hydration-types.js";
import {
  finiteTimeMs,
  isPersistedAssistantCancellation,
  isPersistedStreamRecoveryDiscard,
  messageCreatedAtMs,
  normalizeTurnResult,
  partEndAtMs,
  stableToolSchedule,
} from "./transcript-hydration-message-facts.js";
import {
  subagentInfoFromToolPart,
  subagentStatusFromToolPart,
  synthesizeSubagentLifecycle,
} from "./transcript-hydration-subagent.js";
import {
  compactEventType,
  compactPayloadFromLegacyCompactionPart,
  compactPayloadFromTimelinePart,
} from "./transcript-hydration-compact.js";
import {
  synthesizeReasoningPart,
  synthesizeSubtaskPart,
  synthesizeTextPart,
} from "./transcript-hydration-segments.js";
import {
  synthesizeGoalVerificationPart,
} from "./transcript-hydration-goal-verification.js";


export function isCancelledToolPartState(state: { metadata?: unknown }): boolean {
  const metadata = state.metadata;
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    (metadata as { cancelled?: unknown }).cancelled === true
  );
}

export function synthesizeToolPart(
  part: Extract<MessagePart, { type: "tool" }>,
  assistantMessageId: string,
  push: PushEvent,
  turnId: string,
  messageCreatedMs?: number,
): AssistantSynthesisState {
  if (shouldHideInvalidToolCallFromProduct(part.tool, part.metadata)) {
    // footprint Filter only determines whether it is necessary to supplement the event, not to stop the actual synthesis; here it must be in the source of the event
    // Crossing with original empty name metadata The recovery part, avoid cold hydration Refinement of tools.
    return { resultType: "success", toolCallCount: 0 };
  }
  // Same source-timestamp precedence as compact markers: the part's recorded end, then its
  // start, then the containing message creation. Cold ordering compares event timestamps
  // against real persisted facts (capacity notices), so a sequence-offset timestamp would
  // place this tool call by event count, not time.
  // Cold transcript data cannot prove an external child is still running after interruption.
  if (part.state.status === "pending" || part.state.status === "running") {
    const child = parseExternalAgentChildRecord(part.state.input);
    if (child) {
      const record = { ...child, status: "incomplete", incompleteReason: "No final child result was retained before interruption." };
      const start = part.state.status === "running" ? part.state.time.start : (messageCreatedMs ?? 0);
      part = { ...part, state: { status: "error", input: record, error: JSON.stringify(record), metadata: {}, time: { start, end: start } } };
    }
  }
  const sourceTimestampMs = partEndAtMs(part) ?? messageCreatedMs;
  const toolCallId = part.callID;
  const persistedMetadata = parseCompletedToolPartMetadata(
    "metadata" in part.state ? part.state.metadata : part.metadata,
  );
  push(
    SessionEventType.ToolCallScheduled,
    {
      toolCallId,
      assistantMessageId,
      toolName: part.tool,
      input: part.state.input,
      ...(persistedMetadata?.display ? { display: persistedMetadata.display } : {}),
      schedule: stableToolSchedule(toolCallId),
    },
    turnId,
    sourceTimestampMs,
  );

  const started =
    part.state.status === "running" ||
    part.state.status === "completed" ||
    part.state.status === "error";
  if (started) {
    push(
      SessionEventType.ToolCallStarted,
      {
        toolCallId,
        toolName: part.tool,
        ...(persistedMetadata?.display ? { display: persistedMetadata.display } : {}),
        startedAt: new Date(
          "time" in part.state && typeof part.state.time.start === "number"
            ? part.state.time.start
            : 0,
        ),
      },
      turnId,
      sourceTimestampMs,
    );
  }

  const subagentInfo = subagentInfoFromToolPart(part);
  if (subagentInfo && started) {
    synthesizeSubagentLifecycle(subagentInfo, subagentStatusFromToolPart(part), push, turnId);
  }

  if (part.state.status === "completed") {
    push(
      SessionEventType.ToolCallResult,
      {
        toolCallId,
        duration: Math.max(0, part.state.time.end - part.state.time.start),
        result: {
          success: true,
          content: part.state.output,
          ...(persistedMetadata?.display ? { display: persistedMetadata.display } : {}),
        },
      },
      turnId,
      sourceTimestampMs,
    );
    return { resultType: "success", toolCallCount: 1 };
  }

  if (part.state.status === "error" && isCancelledToolPartState(part.state)) {
    // Stopped by Stop (specs/stop.md "After a restart"): the row is Stopped and the turn interrupted,
    // as in the live projection.
    push(
      SessionEventType.ToolCallError,
      {
        toolCallId,
        error: { type: CoreErrorType.ToolCancelled, message: part.state.error },
      },
      turnId,
      sourceTimestampMs,
    );
    return { resultType: "cancelled", toolCallCount: 1 };
  }

  if (part.state.status === "error") {
    push(
      SessionEventType.ToolCallResult,
      {
        toolCallId,
        duration: Math.max(0, part.state.time.end - part.state.time.start),
        result: {
          success: false,
          content: part.state.error,
          error: {
            type: "fault.runtime.toolFailed",
            message: part.state.error,
          },
        },
      },
      turnId,
      sourceTimestampMs,
    );
    return { resultType: "success", toolCallCount: 1 };
  }

  // CLI History cannot be confirmed after reboot pending/running The tool is still running and cannot be
  // active work / stop The button is resuscitated; TurnComplete(cancelled) Read-only history.
  return { resultType: "cancelled", toolCallCount: 1 };
}

export function synthesizeCompactPart(
  part: MessagePart,
  emittedCompactOperations: Set<string>,
  durableCompactPartsByOperation: ReadonlyMap<string, Extract<MessagePart, { type: "compaction" }>>,
  push: PushEvent,
  turnId: string,
  messageCreatedMs?: number,
): boolean {
  let compact =
    part.type === "timeline"
      ? compactPayloadFromTimelinePart(part)
      : part.type === "compaction"
        ? compactPayloadFromLegacyCompactionPart(part)
        : null;
  if (!compact) return false;
  const operationId = String(compact.payload.operationId);
  const durablePart = durableCompactPartsByOperation.get(operationId);
  if (durablePart) {
    // same operation of timeline part Usually in line durable compaction part to the front.
    // The old “first to first” will be lost tail_start_id; Priority of the Belt coverage boundary of durable payload.
    const durablePayload = compactPayloadFromLegacyCompactionPart(durablePart);
    // Row 2422: the summary text lives on the timeline part only; keep it when the durable payload wins.
    const timelineSummaryText = (compact.payload as { summaryText?: string }).summaryText;
    compact = durablePayload
      ? {
          ...durablePayload,
          payload: { ...durablePayload.payload, ...(timelineSummaryText ? { summaryText: timelineSummaryText } : {}) },
        }
      : {
      ...compact,
      payload: {
        ...compact.payload,
        ...(durablePart.tail_start_id ? { tailStartMessageId: durablePart.tail_start_id } : {}),
        ...(durablePart.boundaryId ? { boundaryId: durablePart.boundaryId } : {}),
        ...(durablePart.summaryMessageId ? { summaryMessageId: durablePart.summaryMessageId } : {}),
      },
    };
  }
  if (emittedCompactOperations.has(operationId)) return true;
  emittedCompactOperations.add(operationId);
  // The source timestamp is the part's recorded completion (then start, then the containing
  // message): cold ordering compares event timestamps against real persisted facts, so a
  // synthesized sequence-offset timestamp would place this marker by event count, not time.
  const partTime = (part as { time?: { start?: number; end?: number } }).time;
  const sourceTimestampMs =
    finiteTimeMs(partTime?.end) ??
    finiteTimeMs(durablePart?.time?.end) ??
    finiteTimeMs(partTime?.start) ??
    finiteTimeMs(durablePart?.time?.start) ??
    messageCreatedMs;
  push(compactEventType(compact.status), compact.payload, turnId, sourceTimestampMs);
  return true;
}

export function synthesizeAssistantParts(
  message: MessageWithParts,
  emittedCompactOperations: Set<string>,
  durableCompactPartsByOperation: ReadonlyMap<string, Extract<MessagePart, { type: "compaction" }>>,
  emittedGoalVerifications: Set<string>,
  push: PushEvent,
  turnId: string,
): AssistantSynthesisState {
  let resultType: TurnResultForHydration =
    message.info.role === "assistant" && message.info.error
      ? isPersistedAssistantCancellation(message.info.error)
        ? "cancelled"
        : isPersistedStreamRecoveryDiscard(message.info.error)
          ? "success"
          : "error_during_execution"
      : message.info.role === "assistant" && message.info.time.completed === undefined
        ? // The process of withdrawal may only be permanent step-start/partial, But not assistant error;
          // previous cold hydration default success, Fake is normal TurnComplete and make unusual Worked was collected.
          "cancelled"
        : "success";
  let toolCallCount = 0;
  const recordedTaste = message.parts.find((part) => part.type === "step-start" && part.tasteAttribution);
  const taste = tasteReplyAttributionSchema.safeParse(recordedTaste?.type === "step-start" ? recordedTaste.tasteAttribution : undefined);
  for (const part of message.parts) {
    switch (part.type) {
      case "text":
        synthesizeTextPart(
          part,
          String(message.info.id),
          messageCreatedAtMs(message),
          push,
          turnId,
          taste.success ? taste.data : undefined,
        );
        break;
      case "reasoning":
        // cold hydration The past has not taken transcript assistant message Identity brought
        // reasoning_start, resulting in recovery ReasoningRow cannot be reused live projection of response The border.
        synthesizeReasoningPart(part, String(message.info.id), push, turnId);
        break;
      case "tool": {
        const state = synthesizeToolPart(
          part,
          String(message.info.id),
          push,
          turnId,
          messageCreatedAtMs(message),
        );
        toolCallCount += state.toolCallCount;
        resultType = normalizeTurnResult(resultType, state.resultType);
        break;
      }
      case "timeline":
        if (synthesizeGoalVerificationPart(part, emittedGoalVerifications, push, turnId)) {
          break;
        }
        synthesizeCompactPart(
          part,
          emittedCompactOperations,
          durableCompactPartsByOperation,
          push,
          turnId,
          messageCreatedAtMs(message),
        );
        break;
      case "compaction":
        synthesizeCompactPart(
          part,
          emittedCompactOperations,
          durableCompactPartsByOperation,
          push,
          turnId,
          messageCreatedAtMs(message),
        );
        break;
      case "subtask":
        synthesizeSubtaskPart(part, push, turnId);
        break;
      default:
        break;
    }
  }
  const assistantDisplay = message.info.metadata?.assistantDisplay as { text?: unknown; hidden?: unknown } | undefined;
  if (assistantDisplay?.hidden === true || typeof assistantDisplay?.text === "string") {
    push(
      SessionEventType.AssistantDisplayUpdated,
      {
        entityId: String(message.info.id),
        ...(assistantDisplay.hidden === true ? { hidden: true } : { text: assistantDisplay.text as string }),
      },
      turnId,
    );
  }
  const assistantFeedback = message.info.metadata?.assistantFeedback;
  if (assistantFeedback === "like" || assistantFeedback === "dislike") {
    push(
      SessionEventType.AssistantFeedbackUpdated,
      { entityId: String(message.info.id), feedback: assistantFeedback },
      turnId,
    );
  }
  return { resultType, toolCallCount };
}
