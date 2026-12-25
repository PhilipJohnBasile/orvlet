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
import type { AssistantErrorInfo, MessagePart, MessageWithParts } from "@orvlet/contracts";
import { CoreErrorType, ModelErrorCode, STREAM_RECOVERY_DISCARDED_ERROR_NAME } from "@orvlet/contracts";
import { getConversationMessageProjectionPolicy, isConversationRealUserTurnStarter } from "@orvlet/shared";
import { errorAttributionSchema, workflowLaunchMetaSchema, type ErrorAttribution, type WorkflowLaunchMeta } from "@orvlet/shared/orvlet-protocol-v4";
import type {
  TurnResultForHydration,
} from "./transcript-hydration-types.js";

export const LEGACY_MODEL_REQUEST_CANCELLED_MESSAGE = "Model request was cancelled.";
export const LEGACY_PROTOCOL_SESSION_STOPPED_MESSAGE = "Orvlet Protocol session stopped";
export const PERSISTED_CANCELLATION_CODES = new Set<string>([
  CoreErrorType.TurnCancelled,
  ModelErrorCode.ModelRequestCancelled,
  "MODEL_REQUEST_CANCELLED",
  "ABORT_ERR",
]);

export function isRealUserTurnStarter(message: MessageWithParts): boolean {
  return isConversationRealUserTurnStarter(message);
}

/**
 * The hub directly starts the workflow's launch cycle. Core persistence writes
 * `source: "workflow_launch"` + `metadata.workflowLaunch` (the source of authority for cold recovery) synthetic,
 * but it literally belongs to the visible message of the user's real action; the shared projection policy marks synthetic users as hiddenSynthetic,
 * so `isConversationRealUserTurnStarter` does not recognize it, and the cold path, judging by this, is a real-user branch replacement made first,
 * similar to live projections controlOnly starting the turn ( TurnStarted{inputSource, workflowLaunch, executionKind} +
 * TurnComplete), not as a hidden synthetic crossing and deformation / missing data null (the return is already overwhelming).
 */
export function workflowLaunchOfMessage(message: MessageWithParts): WorkflowLaunchMeta | null {
  if (message.info.role !== "user") return null;
  if (message.info.source !== "workflow_launch") return null;
  const metadata = message.info.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const parsed = workflowLaunchMetaSchema.safeParse(
    (metadata as Record<string, unknown>).workflowLaunch,
  );
  return parsed.success ? parsed.data : null;
}

export function isProviderContextOnlyAssistant(message: MessageWithParts): boolean {
  return (
    message.info.role === "assistant" &&
    getConversationMessageProjectionPolicy(message) === "providerContextOnly"
  );
}

export function textOfMessage(parts: readonly MessagePart[]): string {
  return parts
    .filter(
      (part): part is Extract<MessagePart, { type: "text" }> =>
        part.type === "text" && part.ignored !== true,
    )
    .map((part) => part.text)
    .join("");
}

export function finiteTimeMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function messageCreatedAtMs(message: MessageWithParts): number | undefined {
  return finiteTimeMs(message.info.time.created);
}

export function intervalEndOrStartMs(time: { start: number } & Partial<{ end: number }>) {
  return finiteTimeMs(time.end) ?? finiteTimeMs(time.start);
}

export function partEndAtMs(part: MessagePart): number | undefined {
  if (part.type === "reasoning") {
    return finiteTimeMs(part.time?.end) ?? finiteTimeMs(part.time?.start);
  }
  if (part.type === "tool" && "time" in part.state) {
    return intervalEndOrStartMs(part.state.time);
  }
  return undefined;
}

export function messageEndAtMs(message: MessageWithParts): number | undefined {
  const time = message.info.time;
  // Cold recovery processes both user and assistant messages; the user message is only created,
  // the assistant message may already be complete, so the finish-time fields must be truncated after the fact.
  let end =
    ("completed" in time ? finiteTimeMs(time.completed) : undefined) ?? finiteTimeMs(time.created);
  for (const part of message.parts) {
    const partEnd = partEndAtMs(part);
    if (partEnd !== undefined) {
      end = end === undefined ? partEnd : Math.max(end, partEnd);
    }
  }
  return end;
}

export function normalizeTurnResult(
  current: TurnResultForHydration,
  next: TurnResultForHydration,
): TurnResultForHydration {
  if (current === "cancelled" || next === "cancelled") {
    return "cancelled";
  }
  if (current === "error_during_execution" || next === "error_during_execution") {
    return "error_during_execution";
  }
  return "success";
}

export function assistantErrorData(error: AssistantErrorInfo): Record<string, unknown> | undefined {
  return error.data && typeof error.data === "object" && !Array.isArray(error.data)
    ? error.data
    : undefined;
}

export function persistedErrorAttribution(
  data: Record<string, unknown> | undefined,
): ErrorAttribution | undefined {
  const parsed = errorAttributionSchema.safeParse(data?.attribution);
  return parsed.success ? parsed.data : undefined;
}

export function isPersistedAssistantCancellation(error: AssistantErrorInfo): boolean {
  const data = assistantErrorData(error);
  const code = typeof data?.code === "string" ? data.code : undefined;
  if (
    data?.turnResult === "cancelled" ||
    data?.resultType === "cancelled" ||
    (code !== undefined && PERSISTED_CANCELLATION_CODES.has(code)) ||
    error.name === "AbortError"
  ) {
    return true;
  }

  if (
    code === undefined &&
    error.name === "Error" &&
    data?.message === LEGACY_PROTOCOL_SESSION_STOPPED_MESSAGE
  ) {
    // previous session/stop Use of ordinary Error as AbortSignal.reason, transcript Not yet persistence
    // cancelled result; Cold recovery if only AbortError, The user will stop reintegrating TurnError and errors Banner.
    return true;
  }

  // previous transcript of AiSdkModelAdapterError No sustainability model error code,
  // Only to use Orvlet Standards created by themselves name/message binary compatibility recovery; no general matching provider The document.
  return (
    code === undefined &&
    error.name === "AiSdkModelAdapterError" &&
    data?.message === LEGACY_MODEL_REQUEST_CANCELLED_MESSAGE
  );
}

/**
 * stream recovery Half the elimination assistant Persistence error The news, then from the point
 * Repeated and completed normally; live Projects only take it into account interrupted Not to produce TurnError. The old cold restored
 * Any Belt error of assistant When the wheel fails, the session is reopened and then it pops up empty.” Partial assistant output
 * was discarded"The mistake Banner. This sign is only a service compression/fork Border isolation, the result of this round must be transparent.
 */
export function isPersistedStreamRecoveryDiscard(error: AssistantErrorInfo): boolean {
  return error.name === STREAM_RECOVERY_DISCARDED_ERROR_NAME;
}

export function stableToolSchedule(toolCallId: string) {
  return {
    executionOrder: [toolCallId],
    parallelGroups: [[toolCallId]],
  };
}
