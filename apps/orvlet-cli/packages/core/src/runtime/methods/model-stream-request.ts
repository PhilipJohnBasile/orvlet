import { reasoningFormatFromProviderMetadata } from "@orvlet/shared";
import {
  runWithModelInvocationContext,
  traceContextToLogContext,
  type ModelReasoningContentBlock,
  type ModelTextContentBlock,
  type ModelToolCall,
  type ModelUsage,
  type ToolCallId,
} from "../deps.js";
import { normalizeStreamError, normalizeModelToolCallsForRuntime } from "../helpers/index.js";
import type { RuntimeModelTextResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { createMcpToolDisplay } from "../../tool/executor/result-display.js";
import { createModelStreamingEventQueue } from "./model-streaming-event-queue.js";
import {
  createTextBlock,
  getOrCreateReasoningBlock,
  getOrCreateTextBlock,
} from "./reasoning-stream.js";
import type { ModelStreamRequest } from "./model-stream-contract.js";
import { finalizeRuntimeModelStream } from "./model-stream-result.js";
import { createProviderToolStreamTracker } from "../provider-tool-rounds/contract.js";

const TOOL_INPUT_STREAM_DELTA_FALLBACK_FLUSH_CHARS = 4096;

function hasToolInputLineBreak(value: string): boolean {
  return (
    value.includes("\n") || value.includes("\r") || value.includes("\\n") || value.includes("\\r")
  );
}

/** The MCP tool's display when it links an MCP App, so its row can offer the app while arguments stream (row 1960). */
function mcpAppDisplayForStreamingStart(
  runtime: AgentRuntimeInternal,
  toolName: string,
): { display: NonNullable<ReturnType<typeof createMcpToolDisplay>> } | Record<string, never> {
  const presentation = runtime.registry.getMetadata(toolName)?.mcpPresentation;
  if (!presentation?.appResourceUri) return {};
  const display = createMcpToolDisplay(presentation);
  return display ? { display } : {};
}

export async function runModelStream(this: AgentRuntimeInternal, request: ModelStreamRequest): Promise<RuntimeModelTextResult> {
  const { options, modelInvocationContext, modelRequest, executionModelSelection, stepSnapshot, contextUsageBreakdown, contextUsageDetail } = request;
  const model = options.model;
  let text = "";
  let finishReason = "unknown";
  let usage: ModelUsage = {};
  let providerMetadata: Record<string, unknown> | undefined;
  let appendedMessages: RuntimeModelTextResult["appendedMessages"];
  let signedReasoningReset: boolean | undefined;
  let nextBlockIndex = 0;
  let lastBlockIndex: number | undefined;
  const allocateBlockIndex = () => {
    const index = nextBlockIndex;
    nextBlockIndex += 1;
    lastBlockIndex = index;
    return index;
  };
  const lastAllocatedBlockIndex = () => lastBlockIndex;
  const reasoning: ModelReasoningContentBlock[] = [];
  const reasoningById = new Map<string, ModelReasoningContentBlock>();
  const textBlocks: ModelTextContentBlock[] = [];
  const textById = new Map<string, ModelTextContentBlock>();
  const toolCalls: ModelToolCall[] = [];
  const toolCallIds = new Set<string>();
  const toolCallBlockIndices = new Map<string, number>();
  const toolInputDeltaBuffers = new Map<ToolCallId, string>();
  const providerTools = createProviderToolStreamTracker(this, { assistantMessageId: options.assistantMessageId, events: options.events, traceContext: options.traceContext });
  // MCP App tool calls: a view follows their arguments, so every delta is published (row 1960).
  const appToolCallIds = new Set<ToolCallId>();
  const publishStreamSnapshot = () =>
    options.onStreamSnapshot?.({ ...(providerTools.rounds.length > 0 ? { providerToolRounds: providerTools.rounds } : {}), reasoning, text, textBlocks });
  const streamingEventQueue = createModelStreamingEventQueue({
    events: options.events, tasteAttribution: request.tasteAttribution, runtime: this, traceContext: options.traceContext,
  });
  const enqueueStreamingEvent = async (payload: Parameters<typeof streamingEventQueue.enqueue>[0]) => {
    streamingEventQueue.enqueue(payload);
    await streamingEventQueue.maybeApplyBackpressure();
  };
  const enqueueStreamingEventAndDrain = async (payload: Parameters<typeof streamingEventQueue.enqueue>[0]) => {
    streamingEventQueue.enqueue(payload);
    await streamingEventQueue.drain();
  };
  const flushToolInputDelta = async (toolCallId: ToolCallId) => {
    const delta = toolInputDeltaBuffers.get(toolCallId);
    if (!delta) return;
    toolInputDeltaBuffers.delete(toolCallId);
    this.logger?.debug("Model streaming tool input delta flushed", {
      ...traceContextToLogContext(options.traceContext),
      deltaLength: delta.length, event: "model.streaming.tool_input_delta.flush", module: "core.runtime", toolCallId,
    });
    await enqueueStreamingEvent({ assistantMessageId: options.assistantMessageId, delta, done: false, kind: "tool_input_delta", toolCallId });
  };
  const flushAllToolInputDeltas = async () => {
    for (const toolCallId of Array.from(toolInputDeltaBuffers.keys())) await flushToolInputDelta(toolCallId);
  };
  const appendToolInputDelta = async (toolCallId: ToolCallId, delta: string) => {
    if (!delta) return;
    const next = `${toolInputDeltaBuffers.get(toolCallId) ?? ""}${delta}`;
    toolInputDeltaBuffers.set(toolCallId, next);
    if (appToolCallIds.has(toolCallId) || hasToolInputLineBreak(next) || next.length >= TOOL_INPUT_STREAM_DELTA_FALLBACK_FLUSH_CHARS) {
      // The Experimental Reasons: Write/Edit The number of experiences depend content Change as soon as possible UI.
      // Here we meet the real/JSON Conversion to change flush, At the same time, the long-lasting one-way back,
      // Avoid the parameters that are not changed tool_input_end.
      await flushToolInputDelta(toolCallId);
    }
  };

  const modelStream = runWithModelInvocationContext(modelInvocationContext, () =>
    model.streamText(modelRequest),
  );
  try {
    for await (const event of modelStream) {
      switch (event.type) {
        case "start": {
          await enqueueStreamingEvent({ assistantMessageId: options.assistantMessageId, delta: "", done: false, kind: "start" });
          break;
        }

        case "text_start": {
          createTextBlock({ id: event.id, textBlocks, textById, allocateBlockIndex });
          await enqueueStreamingEvent({ assistantMessageId: options.assistantMessageId, delta: "", done: false, kind: "text_start" });
          break;
        }

        case "text_delta": {
          const { block } = getOrCreateTextBlock({
            id: event.id,
            textBlocks,
            textById,
            allocateBlockIndex,
            lastAllocatedBlockIndex,
          });
          block.text += event.text;
          text += event.text;
          const tokenMetrics = options.onStreamTextDelta?.(event.text);
          publishStreamSnapshot();
          await enqueueStreamingEvent({
            assistantMessageId: options.assistantMessageId,
            delta: event.text,
            done: false,
            kind: "text_delta",
            ...(tokenMetrics ? { tokenMetrics } : {}),
          });
          break;
        }

        case "text_end": {
          textById.delete(event.id);
          const tokenMetrics = options.onStreamTextDelta?.("", true);
          await enqueueStreamingEvent({
            assistantMessageId: options.assistantMessageId,
            delta: "",
            done: false,
            kind: "text_end",
            ...(tokenMetrics ? { tokenMetrics } : {}),
          });
          break;
        }

        case "reasoning_start": {
          const block = getOrCreateReasoningBlock({
            id: event.id,
            providerMetadata: event.providerMetadata,
            reasoning,
            reasoningById,
            allocateBlockIndex,
          });
          if (event.providerMetadata) {
            block.providerOptions = event.providerMetadata;
          }
          const reasoningFormat = reasoningFormatFromProviderMetadata(event.providerMetadata);
          await enqueueStreamingEvent({
            assistantMessageId: options.assistantMessageId,
            delta: "",
            done: false,
            kind: "reasoning_start",
            ...(reasoningFormat ? { reasoningFormat } : {}),
          });
          break;
        }

        case "reasoning_delta": {
          const block = getOrCreateReasoningBlock({
            id: event.id,
            providerMetadata: event.providerMetadata,
            reasoning,
            reasoningById,
            allocateBlockIndex,
          });
          block.text += event.text;
          options.onStreamReasoningDelta?.(event.text);
          if (event.providerMetadata) block.providerOptions = event.providerMetadata;
          publishStreamSnapshot();
          await enqueueStreamingEvent({
            assistantMessageId: options.assistantMessageId,
            delta: event.text,
            done: false,
            kind: "reasoning_delta",
          });
          break;
        }

        case "reasoning_end": {
          const block = reasoningById.get(event.id);
          if (block && event.providerMetadata) {
            block.providerOptions = event.providerMetadata;
          }
          reasoningById.delete(event.id);
          await enqueueStreamingEvent({
            assistantMessageId: options.assistantMessageId,
            delta: "",
            done: false,
            kind: "reasoning_end",
          });
          break;
        }

        case "tool_input_start": {
          const toolCallId = event.id as ToolCallId;
          if (!toolCallBlockIndices.has(toolCallId)) {
            toolCallBlockIndices.set(toolCallId, allocateBlockIndex());
          }
          toolInputDeltaBuffers.delete(toolCallId);
          const appDisplay = mcpAppDisplayForStreamingStart(this, event.toolName);
          if ("display" in appDisplay) appToolCallIds.add(toolCallId);
          this.logger?.debug("Model streaming tool input started", {
            ...traceContextToLogContext(options.traceContext),
            event: "model.streaming.tool_input_start",
            module: "core.runtime",
            providerExecuted: event.providerExecuted,
            toolCallId,
            toolName: event.toolName,
          });
          await enqueueStreamingEvent({
            assistantMessageId: options.assistantMessageId,
            delta: "",
            done: false,
            kind: "tool_input_start",
            providerExecuted: event.providerExecuted,
            toolCallId,
            toolName: event.toolName,
            ...appDisplay,
          });
          break;
        }

        case "tool_input_delta": {
          await appendToolInputDelta(event.id as ToolCallId, event.delta);
          break;
        }

        case "tool_input_end": {
          await flushToolInputDelta(event.id as ToolCallId);
          this.logger?.debug("Model streaming tool input ended", {
            ...traceContextToLogContext(options.traceContext),
            event: "model.streaming.tool_input_end",
            module: "core.runtime",
            toolCallId: event.id,
          });
          await enqueueStreamingEvent({
            assistantMessageId: options.assistantMessageId,
            delta: "",
            done: false,
            kind: "tool_input_end",
            toolCallId: event.id as ToolCallId,
          });
          break;
        }

        case "tool_call": {
          const [toolCall] =
            normalizeModelToolCallsForRuntime([event.toolCall], {
              logger: this.logger,
              model: executionModelSelection,
              source: "streamText",
              traceContext: options.traceContext,
            }) ?? [];
          if (!toolCall) {
            break;
          }
          await flushToolInputDelta(toolCall.id as ToolCallId);
          if (toolCallIds.has(toolCall.id)) {
            // Defense against providers or custom adapters emitting duplicate final tool_call ids.
            break;
          }
          const blockIndex = toolCallBlockIndices.get(toolCall.id) ?? allocateBlockIndex();
          toolCallBlockIndices.set(toolCall.id, blockIndex);
          const orderedToolCall: ModelToolCall = { ...toolCall, blockIndex };
          toolCallIds.add(orderedToolCall.id);
          toolCalls.push(orderedToolCall);
          this.logger?.debug("Model streaming tool call completed", {
            ...traceContextToLogContext(options.traceContext),
            event: "model.streaming.tool_call",
            inputKeys:
              typeof orderedToolCall.input === "object" &&
              orderedToolCall.input !== null &&
              !Array.isArray(orderedToolCall.input)
                ? Object.keys(orderedToolCall.input as Record<string, unknown>)
                : [],
            module: "core.runtime",
            toolCallId: orderedToolCall.id,
            toolName: orderedToolCall.name,
          });
          await enqueueStreamingEventAndDrain({
            assistantMessageId: options.assistantMessageId,
            delta: "",
            done: false,
            input: orderedToolCall.input,
            kind: "tool_call",
            toolCallId: orderedToolCall.id as ToolCallId,
            toolName: orderedToolCall.name,
          });
          stepSnapshot?.toolCallIds.add(String(orderedToolCall.id));
          if (orderedToolCall.providerExecuted === true) {
            const roundText = text;
            reasoningById.clear();
            textById.clear();
            text = "";
            await providerTools.recordToolCall({
              reasoning: reasoning.splice(0),
              text: roundText,
              textBlocks: textBlocks.splice(0),
              toolCall: orderedToolCall,
            });
            publishStreamSnapshot();
            break;
          }
          options.onStreamToolCall?.(orderedToolCall);
          break;
        }

        case "provider_tool_result": {
          if (await providerTools.recordToolResult(event)) publishStreamSnapshot();
          break;
        }

        case "finish": {
          finishReason = event.finishReason;
          usage = event.usage;
          if (stepSnapshot && event.usage.inputTokens !== undefined) stepSnapshot.reportedInputTokens = event.usage.inputTokens;
          providerMetadata = event.providerMetadata;
          appendedMessages = event.appendedMessages;
          if (event.signedReasoningReset === true) signedReasoningReset = true;
          const tokenMetrics = options.onStreamTextDelta?.("", true);
          await flushAllToolInputDeltas();
          await enqueueStreamingEventAndDrain({
            assistantMessageId: options.assistantMessageId,
            delta: "",
            done: true,
            kind: "finish",
            ...(tokenMetrics ? { tokenMetrics } : {}),
          });
          break;
        }

        case "error": {
          await flushAllToolInputDeltas();
          await enqueueStreamingEventAndDrain({
            assistantMessageId: options.assistantMessageId,
            delta: "",
            done: true,
            kind: "error",
          });
          // AI SDK error chunks are often a ProviderBusinessError flattened to a plain object; a bare
          // JSON.stringify would lose providerCode and the UI would show only a generic stream failure.
          throw normalizeStreamError(event.error);
        }
      }
    }
  } catch (error) {
    await streamingEventQueue.drain();
    if (await providerTools.settleUnfinished()) publishStreamSnapshot();
    throw error;
  }
  await streamingEventQueue.drain();
  if (await providerTools.settleUnfinished()) publishStreamSnapshot();

  return finalizeRuntimeModelStream.call(this, options, executionModelSelection, {
    contextUsageBreakdown,
    contextUsageDetail,
    finishReason,
    providerMetadata,
    ...(providerTools.rounds.length > 0 ? { providerToolRounds: providerTools.rounds } : {}),
    reasoning,
    appendedMessages,
    signedReasoningReset,
    text,
    textBlocks,
    toolCalls,
    usage,
  });
}
