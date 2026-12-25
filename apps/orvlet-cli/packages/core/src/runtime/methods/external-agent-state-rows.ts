// Helpers for AG-UI state/interrupt, ACP plan, and generic tool-row lifecycle operations,
// extracted from ExternalAgentTimeline so each timeline module stays concise and focused.
import { SessionEventType, createPartId } from "../deps.js";
import type { ExternalAgentPlanEntry } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import type {
  AssistantStep,
  ExternalAgentTimelineContext,
  ToolRow,
} from "./external-agent-timeline-types.js";
import { externalAgentToolCallId, type ExternalAgentToolOutcome } from "./external-agent-tool-mapping.js";
import { persistExternalAgentToolRow } from "./external-agent-tool-row.js";
import { externalTasteAttribution } from "./taste-reply-attribution.js";

export function externalAgentStreamingPayload(assistantMessageId: AssistantStep["messageId"] | undefined, kind: string, delta: string) {
  return {
    assistantMessageId,
    ...(kind === "text_start" ? { tasteAttribution: externalTasteAttribution() } : {}),
    delta,
    done: false,
    kind,
  };
}

const AGUI_STATE_CHARS = 4000;
const AGUI_INTERRUPT_CHARS = 500;
export const AGUI_INTERRUPT_LINES = 10;

export function buildExternalAgentPlanInput(entries: readonly ExternalAgentPlanEntry[]): Record<string, unknown> {
  return {
    todos: entries.map((entry, index) => ({
      id: String(index + 1),
      content: entry.content,
      status: entry.status,
      priority: entry.priority,
    })),
  };
}

/** Long interrupt prompts are trimmed; they are agent data, not conversation text. */
export function boundedExternalAgentInterruptLine(text: string): string {
  return text.length > AGUI_INTERRUPT_CHARS ? `${text.slice(0, AGUI_INTERRUPT_CHARS)}…` : text;
}

/** State documents are rendered as one bounded line of JSON inside the synthetic row. */
export function boundedExternalAgentState(state: unknown): { json: string; truncated: boolean } {
  let json: string;
  try {
    json = JSON.stringify(state) ?? String(state);
  } catch {
    json = "[unserializable state]";
  }
  if (json.length > AGUI_STATE_CHARS) {
    return { json: `${json.slice(0, AGUI_STATE_CHARS)}…`, truncated: true };
  }
  return { json, truncated: false };
}

export async function scheduleExternalAgentToolRow(
  runtime: AgentRuntimeInternal,
  context: ExternalAgentTimelineContext,
  step: AssistantStep,
  agentToolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
  emit: (type: SessionEventType, payload: unknown) => Promise<void>,
): Promise<ToolRow> {
  step.hasTools = true;
  const row: ToolRow = {
    id: externalAgentToolCallId(String(context.turnId), agentToolCallId),
    partId: createPartId(),
    messageId: step.messageId,
    declarationIndex: step.declarationIndex++,
    toolName,
    input,
    done: false,
  };
  await runtime.persistPart(
    {
      id: row.partId,
      sessionID: runtime.sessionId,
      messageID: row.messageId,
      type: "tool",
      callID: row.id,
      declarationIndex: row.declarationIndex,
      tool: row.toolName,
      state: { status: "pending", input: row.input, raw: "" },
    },
    context.traceContext,
  );
  await emit(SessionEventType.ToolCallScheduled, {
    toolCallId: row.id,
    assistantMessageId: row.messageId,
    toolName: row.toolName,
    input: row.input,
    schedule: { parallelGroups: [[row.id]], executionOrder: [row.id] },
  });
  return row;
}

export async function startExternalAgentToolRow(
  runtime: AgentRuntimeInternal,
  context: ExternalAgentTimelineContext,
  row: ToolRow,
  emit: (type: SessionEventType, payload: unknown) => Promise<void>,
): Promise<void> {
  if (row.startedAt !== undefined) return;
  row.startedAt = Date.now();
  await runtime.persistPart(
    {
      id: row.partId,
      sessionID: runtime.sessionId,
      messageID: row.messageId,
      type: "tool",
      callID: row.id,
      declarationIndex: row.declarationIndex,
      tool: row.toolName,
      state: {
        status: "running",
        input: row.input,
        title: row.toolName,
        metadata: {},
        time: { start: row.startedAt },
      },
    },
    context.traceContext,
  );
  await emit(SessionEventType.ToolCallStarted, {
    toolCallId: row.id,
    toolName: row.toolName,
    startedAt: new Date(row.startedAt),
  });
}

export async function completeExternalAgentToolRow(
  runtime: AgentRuntimeInternal,
  context: ExternalAgentTimelineContext,
  row: ToolRow,
  outcome: ExternalAgentToolOutcome,
  emit: (type: SessionEventType, payload: unknown) => Promise<void>,
): Promise<void> {
  if (row.done) return;
  await startExternalAgentToolRow(runtime, context, row, emit);
  row.done = true;
  await emit(SessionEventType.ToolCallResult, {
    toolCallId: row.id,
    duration: Date.now() - (row.startedAt ?? Date.now()),
    result: {
      success: outcome.success,
      content: outcome.output,
      ...(outcome.display ? { display: outcome.display } : {}),
      ...(outcome.success ? {} : { error: { type: "fault.runtime.toolFailed", message: outcome.output } }),
    },
  });
  await persistExternalAgentToolRow(runtime, context, row, outcome);
}
