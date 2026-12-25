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
import type { MessagePart } from "@orvlet/contracts";
import { SessionEventType } from "@orvlet/contracts";
import { reasoningFormatFromProviderMetadata } from "@orvlet/shared";
import type {
  PushEvent,
} from "./transcript-hydration-types.js";
import {
  synthesizeSubagentLifecycle,
} from "./transcript-hydration-subagent.js";


export function synthesizeTextPart(
  part: Extract<MessagePart, { type: "text" }>,
  assistantMessageId: string,
  assistantMessageCreatedAtMs: number | undefined,
  push: PushEvent,
  turnId: string,
  tasteAttribution?: import("@orvlet/shared").TasteReplyAttribution,
): void {
  if (part.ignored === true || part.text.length === 0) return;
  push(
    SessionEventType.ModelStreaming,
    {
      kind: "text_start",
      ...(tasteAttribution ? { tasteAttribution } : {}),
      delta: "",
      done: false,
      assistantMessageId,
      partId: part.id,
    },
    turnId,
    // Preserves original assistant message creation timestamps during hydration.
    assistantMessageCreatedAtMs,
    assistantMessageCreatedAtMs,
  );
  push(
    SessionEventType.ModelStreaming,
    {
      kind: "text_delta",
      delta: part.text,
      done: false,
      assistantMessageId,
      partId: part.id,
    },
    turnId,
  );
  push(
    SessionEventType.ModelStreaming,
    { kind: "text_end", delta: "", done: false, partId: part.id },
    turnId,
  );
}

export function synthesizeReasoningPart(
  part: Extract<MessagePart, { type: "reasoning" }>,
  assistantMessageId: string,
  push: PushEvent,
  turnId: string,
): void {
  if (part.text.length === 0) return;
  // A stored summary stays a summary after a restart (specs/transcript-views.md).
  const reasoningFormat = reasoningFormatFromProviderMetadata(part.metadata);
  push(
    SessionEventType.ModelStreaming,
    {
      kind: "reasoning_start",
      delta: "",
      done: false,
      assistantMessageId,
      partId: part.id,
      ...(reasoningFormat ? { reasoningFormat } : {}),
    },
    turnId,
  );
  push(
    SessionEventType.ModelStreaming,
    {
      kind: "reasoning_delta",
      delta: part.text,
      done: false,
      partId: part.id,
    },
    turnId,
  );
  push(
    SessionEventType.ModelStreaming,
    { kind: "reasoning_end", delta: "", done: false, partId: part.id },
    turnId,
  );
}

export function synthesizeSubtaskPart(
  part: Extract<MessagePart, { type: "subtask" }>,
  push: PushEvent,
  turnId: string,
): void {
  synthesizeSubagentLifecycle(
    {
      agentId: String(part.id),
      agentType: part.agent,
      description: part.description,
      prompt: part.prompt,
      summaryText: part.description,
    },
    "completed",
    push,
    turnId,
  );
}
