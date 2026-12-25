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
import { createSessionId, SessionEventType } from "@orvlet/contracts";
import type {
  ParsedSubagentOutput,
  PushEvent,
} from "./transcript-hydration-types.js";
import {
  parseJsonObject,
  stringField,
} from "./transcript-hydration-input.js";


import { isExternalAgentChildRecordInput } from "@orvlet/shared/external-agent-children";

export const SUBAGENT_TOOL_NAMES = new Set(["Agent", "Task", "subagent"]);

export function contentBlocksToText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const chunks = value
    .map((block) => {
      if (!block || typeof block !== "object") return "";
      const text = (block as Record<string, unknown>).text;
      return typeof text === "string" ? text : "";
    })
    .filter((text) => text.length > 0);
  return chunks.length > 0 ? chunks.join("\n\n") : undefined;
}

export function subagentInfoFromToolPart(
  part: Extract<MessagePart, { type: "tool" }>,
): ParsedSubagentOutput | null {
  // External-agent tool parts (`ext_*` or `externalChild: true`) are read-only parent timeline
  // records and never create Orvlet subagent sessions on cold hydration (row 3103).
  if (part.callID.startsWith("ext_") || isExternalAgentChildRecordInput(part.state.input)) {
    return null;
  }
  if (!SUBAGENT_TOOL_NAMES.has(part.tool)) return null;
  const input =
    part.state.input && typeof part.state.input === "object"
      ? (part.state.input as Record<string, unknown>)
      : {};
  const output = part.state.status === "completed" ? parseJsonObject(part.state.output) : null;
  const metadata = part.metadata && typeof part.metadata === "object" ? part.metadata : {};
  const explicitAgentId =
    stringField(output, "agentId") ??
    stringField(metadata, "agentId") ??
    agentIdFromToolOutput(part.state.status === "completed" ? part.state.output : undefined);
  const agentId = explicitAgentId ?? part.callID;
  return {
    agentId,
    agentType:
      stringField(output, "agentType") ??
      stringField(metadata, "agentType") ??
      stringField(input, "agent") ??
      stringField(input, "agentType") ??
      "subagent",
    childSessionId:
      stringField(output, "childSessionId") ??
      stringField(metadata, "childSessionId") ??
      // The Background Agent ♪ The persistence ♪ tool output It is human to read text JSON; cold merge
      // It prevents repetition durable spawned, If not stable agentId The recovery child session, The side bar entrance will be lost.
      (explicitAgentId ? createSessionId(`subagent_${agentId}`) : undefined),
    description:
      stringField(output, "description") ??
      stringField(input, "description") ??
      stringField(metadata, "description"),
    parentToolCallId: part.callID,
    prompt: stringField(output, "prompt") ?? stringField(input, "prompt"),
    summaryText:
      contentBlocksToText(output?.content) ??
      stringField(output, "result") ??
      stringField(output, "summary") ??
      stringField(input, "description") ??
      stringField(input, "prompt"),
  };
}

export function agentIdFromToolOutput(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return /(?:^|\r?\n)agentId:\s*([^\s(]+)/u.exec(value)?.[1];
}

export function subagentStatusFromToolPart(
  part: Extract<MessagePart, { type: "tool" }>,
): "completed" | "failed" | "cancelled" {
  switch (part.state.status) {
    case "completed":
      return "completed";
    case "error":
      return "failed";
    default:
      return "cancelled";
  }
}

export function synthesizeSubagentLifecycle(
  info: ParsedSubagentOutput,
  status: "completed" | "failed" | "cancelled",
  push: PushEvent,
  turnId: string,
): void {
  const agentId = info.agentId ?? `subagent-${turnId}`;
  push(
    SessionEventType.SubagentSpawned,
    {
      agentId,
      agentType: info.agentType ?? "subagent",
      childSessionId: info.childSessionId,
      description: info.description ?? info.summaryText ?? info.prompt ?? agentId,
      parentToolCallId: info.parentToolCallId,
      prompt: info.prompt,
      status: "running",
    },
    turnId,
  );
  push(
    SessionEventType.SubagentStopped,
    {
      agentId,
      agentType: info.agentType ?? "subagent",
      childSessionId: info.childSessionId,
      description: info.description,
      parentToolCallId: info.parentToolCallId,
      prompt: info.prompt,
      summaryText: info.summaryText,
      status,
    },
    turnId,
  );
}
