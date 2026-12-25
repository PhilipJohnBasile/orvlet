import {
  createPartId,
  TurnMachineImpl,
  type MessageId,
  type ModelToolCall,
  type ToolCallId,
  type TraceContext,
  type ToolCall,
  type ToolExecutionResult,
} from "../deps.js";
import { emitStreamingToolLedgerUpdate, toRecordInput } from "../helpers/index.js";
import type { RuntimeModelTextResult, StreamedToolExecutionResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { emitSyntheticStreamedToolError } from "./streaming-tool-synthetic-result.js";
import { persistPendingToolPart, projectToolNameForNonEmptyBoundary } from "./tool-part-persistence.js";
import { mcpToolPartMetadata } from "./tool-part-metadata.js";
import { emitNestedModelUsageEvents } from "./turn-nested-model-usage.js";
import { type RegularTurnLoopState, isAutomationMutationRestrictedTurn } from "./turn-loop-state.js";
import { recordBrowserTurnToolResult } from "../../repl/browser-turn-state.js";
import { createReplyLateBindingWaitBudget, waitForLateBindingMcpTool } from "./mcp.js";
import { commitModelToolResults } from "./turn-tool-result-commit.js";

export async function executeToolCallsForModelStep(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: {
    assistantCreatedAt: number;
    assistantMessageId: MessageId;
    modelTraceContext: TraceContext;
    result: RuntimeModelTextResult;
    streamedToolResults?: StreamedToolExecutionResult[];
    toolCalls: ModelToolCall[];
  },
): Promise<"continue" | "break"> {
  const model = state.model;
  if (!model) {
    throw new Error("Model-backed tool execution requires the loop Model");
  }
  const blockIndexByCallId = new Map(
    options.toolCalls.map((tc) => [tc.id, tc.blockIndex] as const),
  );
  const coreToolCalls: ToolCall[] = options.toolCalls.map((tc) => ({
    id: tc.id as ToolCallId,
    // The model step admission type is completed/ID tests; here the originally empty name can be restored,
    // lets the executor be forced into a registry miss, rather than taking the stored value as a real tool.
    name: tc.name,
    input: tc.input,
  }));
  const streamedResultsById = new Map(
    (options.streamedToolResults ?? []).map((entry) => [entry.toolCallId, entry]),
  );
  const toolCallById = new Map(coreToolCalls.map((toolCall) => [toolCall.id, toolCall]));
  const toolParts = new Map<
    string,
    {
      partID: ReturnType<typeof createPartId>;
      blockIndex?: number;
      declarationIndex: number;
      input: Record<string, unknown>;
      startedAt: number;
    }
  >();
  for (const [declarationIndex, toolCall] of coreToolCalls.entries()) {
    const blockIndex = blockIndexByCallId.get(toolCall.id);
    const streamed = streamedResultsById.get(toolCall.id as ToolCallId);
    if (streamed) {
      toolParts.set(toolCall.id, {
        ...(blockIndex !== undefined ? { blockIndex } : {}),
        declarationIndex,
        partID: streamed.partID,
        input: streamed.input,
        startedAt: streamed.result.startedAt.getTime(),
      });
      if (streamed.ledgerRecorded === false) {
        await persistPendingToolPart(this, {
          assistantMessageId: options.assistantMessageId,
          ...(blockIndex !== undefined ? { blockIndex } : {}),
          declarationIndex,
          input: streamed.input,
          partID: streamed.partID,
          toolCall,
          traceContext: options.modelTraceContext,
          model,
          metadata: mcpToolPartMetadata(this.registry.getMetadata(toolCall.name)?.mcpPresentation),
        });
        await emitStreamingToolLedgerUpdate(this, state.events, options.modelTraceContext, {
          assistantMessageId: options.assistantMessageId,
          toolCall,
          status: "tool_call_closed",
          executionTiming: "during_stream",
          input: streamed.input,
        });
        await emitSyntheticStreamedToolError(
          this,
          state.events,
          options.modelTraceContext,
          streamed.result,
        );
      }
      continue;
    }
    const partID = createPartId();
    const normalizedInput = toRecordInput(toolCall.input);
    toolParts.set(toolCall.id, {
      ...(blockIndex !== undefined ? { blockIndex } : {}),
      declarationIndex,
      partID,
      input: normalizedInput,
      startedAt: Date.now(),
    });
    await persistPendingToolPart(this, {
      assistantMessageId: options.assistantMessageId,
      ...(blockIndex !== undefined ? { blockIndex } : {}),
      declarationIndex,
      input: normalizedInput,
      partID,
      toolCall,
      traceContext: options.modelTraceContext,
      model,
      metadata: mcpToolPartMetadata(this.registry.getMetadata(toolCall.name)?.mcpPresentation),
    });
    await emitStreamingToolLedgerUpdate(this, state.events, options.modelTraceContext, {
      assistantMessageId: options.assistantMessageId,
      toolCall,
      status: "tool_call_closed",
      input: normalizedInput,
    });
  }

  // after the assistant tool_use has entered history, a stop cannot be a tool result
  // an aborted signal is given to the executor before it is created; the existing cancellation route
  // each tool call produces a ToolCancelled result, which the turn loop again perceives as an abort.
  // A missing tool cannot stream. All missing MCP calls from this reply use one deadline.
  // A late registration does not widen the offered names frozen for this provider request.
  if (this.config.mcp?.asyncStartup && this.config.taskType === "interactive" && !state.turnAbortSignal?.aborted) {
    const names = new Set(coreToolCalls.filter((call) => call.name.startsWith("mcp__") &&
      !streamedResultsById.has(call.id as ToolCallId) && !this.registry.has(call.name)).map((call) => call.name));
    const budget = createReplyLateBindingWaitBudget();
    await Promise.all([...names].map((toolName) => waitForLateBindingMcpTool({
      runtime: this, toolName, budget, signal: state.turnAbortSignal, traceContext: options.modelTraceContext,
    }).catch(() => undefined)));
  }
  const schedule = await this.scheduleTools(coreToolCalls);
  state.turnMachine = new TurnMachineImpl(
    state.turnMachine.scheduleTools(coreToolCalls, this.toScheduleState(schedule)),
  );
  const pendingToolCalls = coreToolCalls.filter(
    (toolCall) => !streamedResultsById.has(toolCall.id as ToolCallId),
  );
  let pendingExecutionResults: ToolExecutionResult[] = [];
  state.turnMachine = new TurnMachineImpl(state.turnMachine.startToolExecution());
  if (pendingToolCalls.length > 0) {
    const pendingSchedule =
      pendingToolCalls.length === coreToolCalls.length
        ? schedule
        : await this.scheduleTools(pendingToolCalls);
    const scheduledEvents = await this.emitToolScheduledEvents(
      pendingToolCalls,
      pendingSchedule,
      options.assistantMessageId,
      options.modelTraceContext,
    );
    state.events.push(...scheduledEvents);
    for (const toolCall of pendingToolCalls) {
      await emitStreamingToolLedgerUpdate(this, state.events, options.modelTraceContext, {
        assistantMessageId: options.assistantMessageId,
        toolCall,
        status: "tool_queued",
        input: toolParts.get(toolCall.id)?.input,
      });
    }

    this.logger?.debug("Executing tools", {
      streamedToolCallCount: streamedResultsById.size,
      toolCallCount: pendingToolCalls.length,
      tools: pendingToolCalls.map((tc) => tc.name),
    });
    const execution = await this.executeTools(pendingToolCalls, pendingSchedule, {
      automationTurn: isAutomationMutationRestrictedTurn(state),
      ...(state.turnOrigin ? { turnOrigin: state.turnOrigin } : {}),
      signal: state.turnAbortSignal,
      traceContext: options.modelTraceContext,
      subagentModelOverride: state.subagentModelOverride,
      model: state.model,
      offeredToolNames: state.offeredToolNames,
      onBatchStart: async (toolCallIds) => {
        // an already cancelled batch still returns cancelled results from the executor; it can never enter
        // Handler for tool parts; error flags are running.
        if (state.turnAbortSignal?.aborted) return;
        for (const toolCallId of toolCallIds) {
          const toolCall = toolCallById.get(toolCallId as ToolCallId);
          if (!toolCall) continue;
          const persisted = toolParts.get(toolCall.id);
          if (!persisted) continue;
          persisted.startedAt = Date.now();
          const projectedToolName = projectToolNameForNonEmptyBoundary(toolCall.name);
          await this.persistPart(
            {
              id: persisted.partID,
              sessionID: this.sessionId,
              messageID: options.assistantMessageId,
              type: "tool",
              callID: toolCall.id,
              ...(persisted.blockIndex !== undefined ? { blockIndex: persisted.blockIndex } : {}),
              declarationIndex: persisted.declarationIndex,
              tool: projectedToolName.toolName,
              metadata: projectedToolName.metadata,
              state: {
                status: "running",
                input: persisted.input,
                title: projectedToolName.toolName,
                metadata:
                  mcpToolPartMetadata(this.registry.getMetadata(toolCall.name)?.mcpPresentation) ??
                  {},
                time: {
                  start: persisted.startedAt,
                },
              },
            },
            options.modelTraceContext,
          );
          await emitStreamingToolLedgerUpdate(this, state.events, options.modelTraceContext, {
            assistantMessageId: options.assistantMessageId,
            toolCall,
            status: "tool_started",
            input: persisted.input,
            startedAt: new Date(persisted.startedAt),
          });
        }
      },
    });
    pendingExecutionResults = execution.results;
    state.events.push(...execution.events);
  }
  const resultById = new Map<string, ToolExecutionResult>();
  for (const streamed of streamedResultsById.values()) {
    resultById.set(streamed.result.toolCallId, streamed.result);
  }
  for (const pending of pendingExecutionResults) {
    resultById.set(pending.toolCallId, pending);
  }
  const results = coreToolCalls
    .map((toolCall) => resultById.get(toolCall.id))
    .filter((result): result is ToolExecutionResult => result !== undefined);
  for (const result of results) {
    recordBrowserTurnToolResult({
      output: result.output,
      sessionId: this.sessionId,
      toolName: result.toolName,
      turnId: state.turnId,
    });
  }
  await emitNestedModelUsageEvents(this, {
    events: state.events,
    results,
    traceContext: options.modelTraceContext,
  });
  return commitModelToolResults.call(this, state, options, {
    streamedResultsById,
    toolCallById,
    toolParts,
    results,
  });
}
