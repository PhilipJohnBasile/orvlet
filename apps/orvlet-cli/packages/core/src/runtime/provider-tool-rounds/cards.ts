// Live tool-card events and stream-ordered persistence for server-executed provider built-in tools.
// Clients never execute these tools locally, but render them in the timeline (`Scheduled -> Started
// -> Result`) and persist each round's parts in arrival order for cold-resume parity.
import {
  SessionEventType,
  createPartId,
  type MessageId,
  type ModelReasoningContentBlock,
  type ModelTextContentBlock,
  type ModelToolCall,
  type SessionEvent,
  type ToolCallId,
  type TraceContext,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { hasAssistantReasoningContent } from "../../agent/message-history.js";
import {
  PROVIDER_EXECUTED_TOOL_PART_METADATA_KEY,
  providerToolOutputText,
  type ProviderToolRound,
} from "./rounds.js";

/** Display server name for MCP-rendered provider built-in tool cards. */
const PROVIDER_TOOL_DISPLAY_SERVER_NAME = "server";

/** Result persisted when a stream ends, fails, or is cancelled before a server tool result arrives. */
export const PROVIDER_TOOL_INTERRUPTED_RESULT =
  "[Server-side tool execution was interrupted before its result arrived]";

export interface ProviderToolCardContext {
  assistantMessageId: MessageId;
  events: SessionEvent[];
  traceContext: TraceContext;
}

export interface ProviderToolStreamTracker {
  readonly rounds: ProviderToolRound[];
  recordToolCall(input: {
    reasoning: ModelReasoningContentBlock[];
    text: string;
    textBlocks: ModelTextContentBlock[];
    toolCall: ModelToolCall;
  }): Promise<void>;
  recordToolResult(event: { toolCallId: string; output: unknown; isError: boolean }): Promise<boolean>;
  settleUnfinished(): Promise<boolean>;
}

export function createProviderToolStreamTracker(
  runtime: AgentRuntimeInternal,
  context: ProviderToolCardContext,
): ProviderToolStreamTracker {
  const rounds: ProviderToolRound[] = [];
  const roundsByCallId = new Map<string, ProviderToolRound>();
  const startedAtByCallId = new Map<string, number>();
  return {
    rounds,
    async recordToolCall(input) {
      const startedAt = Date.now();
      const round: ProviderToolRound = {
        messageId: String(context.assistantMessageId),
        reasoning: input.reasoning,
        text: input.text,
        textBlocks: input.textBlocks,
        toolCall: input.toolCall,
      };
      rounds.push(round);
      roundsByCallId.set(input.toolCall.id, round);
      startedAtByCallId.set(input.toolCall.id, startedAt);
      await persistProviderToolRoundContent(runtime, context, round, startedAt);
      await startProviderToolCard(runtime, context, input.toolCall, startedAt);
    },
    async recordToolResult(event) {
      const round = roundsByCallId.get(event.toolCallId);
      if (!round || round.result) return false;
      const result = { output: providerToolOutputText(event.output), isError: event.isError };
      round.result = result;
      await finishProviderToolCard(
        runtime,
        context,
        { ...round, result },
        startedAtByCallId.get(event.toolCallId) ?? Date.now(),
      );
      return true;
    },
    settleUnfinished() {
      return settleUnfinishedProviderToolCards(runtime, context, rounds, startedAtByCallId);
    },
  };
}

/**
 * Settles any server-executed rounds that never received a result as interrupted error outcomes so
 * live cards reach a terminal state and both live replay and cold resume pair `tool_use` with an
 * error tool result.
 */
export async function settleUnfinishedProviderToolCards(
  runtime: AgentRuntimeInternal,
  context: ProviderToolCardContext,
  rounds: readonly ProviderToolRound[],
  startedAtByCallId: ReadonlyMap<string, number>,
): Promise<boolean> {
  let settled = false;
  for (const round of rounds) {
    if (round.result) continue;
    const result = { output: PROVIDER_TOOL_INTERRUPTED_RESULT, isError: true };
    round.result = result;
    settled = true;
    await finishProviderToolCard(
      runtime,
      context,
      { ...round, result },
      startedAtByCallId.get(round.toolCall.id) ?? Date.now(),
    );
  }
  return settled;
}

export async function persistProviderToolRoundContent(
  runtime: AgentRuntimeInternal,
  context: ProviderToolCardContext,
  round: ProviderToolRound,
  startedAt: number,
): Promise<void> {
  const endedAt = Date.now();
  for (const reasoning of round.reasoning) {
    if (!hasAssistantReasoningContent(reasoning)) continue;
    await runtime.persistPart(
      {
        id: createPartId(),
        sessionID: runtime.sessionId,
        messageID: context.assistantMessageId,
        type: "reasoning",
        text: reasoning.text,
        ...(reasoning.blockIndex !== undefined ? { blockIndex: reasoning.blockIndex } : {}),
        metadata: reasoning.providerOptions,
        time: { start: startedAt, end: endedAt },
      },
      context.traceContext,
    );
  }
  const nonEmptyTextBlocks = (round.textBlocks ?? []).filter((block) => block.text.length > 0);
  if (nonEmptyTextBlocks.length > 0) {
    for (const block of nonEmptyTextBlocks) {
      await runtime.persistPart(
        {
          id: createPartId(),
          sessionID: runtime.sessionId,
          messageID: context.assistantMessageId,
          type: "text",
          text: block.text,
          ...(block.blockIndex !== undefined ? { blockIndex: block.blockIndex } : {}),
          time: { start: startedAt, end: endedAt },
        },
        context.traceContext,
      );
    }
    return;
  }
  if (round.text.length > 0) {
    await runtime.persistPart(
      {
        id: createPartId(),
        sessionID: runtime.sessionId,
        messageID: context.assistantMessageId,
        type: "text",
        text: round.text,
        time: { start: startedAt, end: endedAt },
      },
      context.traceContext,
    );
  }
}

export async function startProviderToolCard(
  runtime: AgentRuntimeInternal,
  context: ProviderToolCardContext,
  toolCall: ModelToolCall,
  startedAt: number,
): Promise<void> {
  const toolCallId = toolCall.id as ToolCallId;
  const display = providerToolDisplay(toolCall.name);
  await appendEvent(runtime, context, SessionEventType.ToolCallScheduled, {
    toolCallId,
    assistantMessageId: context.assistantMessageId,
    toolName: toolCall.name,
    input: toolCall.input,
    dependencies: [],
    canRunParallel: false,
    display,
    schedule: { parallelGroups: [[toolCallId]], executionOrder: [toolCallId] },
  });
  await appendEvent(runtime, context, SessionEventType.ToolCallStarted, {
    toolCallId,
    toolName: toolCall.name,
    startedAt: new Date(startedAt),
    display,
  });
}

export async function finishProviderToolCard(
  runtime: AgentRuntimeInternal,
  context: ProviderToolCardContext,
  round: ProviderToolRound & { result: NonNullable<ProviderToolRound["result"]> },
  startedAt: number,
): Promise<void> {
  const { toolCall, result } = round;
  const toolCallId = toolCall.id as ToolCallId;
  const endedAt = Date.now();
  const display = providerToolDisplay(toolCall.name);
  const input = toRecord(toolCall.input);
  await runtime.persistPart(
    {
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID: context.assistantMessageId,
      type: "tool",
      callID: toolCall.id,
      ...(toolCall.blockIndex !== undefined ? { blockIndex: toolCall.blockIndex } : {}),
      tool: toolCall.name,
      metadata: { [PROVIDER_EXECUTED_TOOL_PART_METADATA_KEY]: true },
      state: result.isError
        ? {
            status: "error",
            input,
            error: result.output,
            metadata: { schemaVersion: 1, display },
            time: { start: startedAt, end: endedAt },
          }
        : {
            status: "completed",
            input,
            output: result.output,
            title: toolCall.name,
            metadata: { schemaVersion: 1, display },
            time: { start: startedAt, end: endedAt },
          },
    },
    context.traceContext,
  );
  await appendEvent(runtime, context, SessionEventType.ToolCallResult, {
    toolCallId,
    result: result.isError
      ? {
          success: false,
          content: result.output,
          display,
          error: { type: "provider_tool_error", message: result.output },
        }
      : { success: true, content: result.output, display },
    duration: endedAt - startedAt,
  });
}

function providerToolDisplay(toolName: string) {
  return { kind: "mcp_tool" as const, serverName: PROVIDER_TOOL_DISPLAY_SERVER_NAME, toolName };
}

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function appendEvent(
  runtime: AgentRuntimeInternal,
  context: ProviderToolCardContext,
  type: SessionEventType,
  payload: unknown,
): Promise<void> {
  const event = runtime.createEvent(type, payload, context.traceContext);
  await runtime.appendEvent(event, context.traceContext);
  context.events.push(event);
}
