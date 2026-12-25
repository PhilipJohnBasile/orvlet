import type { Logger, ModelStreamEvent, ModelToolCall } from "@orvlet/contracts";
import { normalizeModelToolInput } from "./tool-input-normalization.js";
import { normalizeModelToolName } from "./tool-call-validation.js";
import type { ModelToolWirePlan } from "@orvlet/provider";
import { projectInboundStreamEvent } from "./native-tool-wire.js";
import { recoverQwenXmlToolCalls } from "./xml-tool-call-recovery.js";

interface StreamingToolCallAssemblerOptions {
  logger?: Logger;
  /** Native or grammar tool forms projected back to Orvlet tools (specs/model-capability-lifecycle.md). */
  toolWire?: ModelToolWirePlan;
  /** Offered tool names for fallback Qwen `<function=NAME>` XML recovery when no native tool calls arrived. */
  xmlRecoveryToolNames?: readonly string[];
}

export class StreamingToolCallAssembler {
  private readonly completedStreamingInputIds = new Set<string>();
  private readonly logger?: Logger;
  private readonly normalizedToolCalls = new Map<string, ModelToolCall>();
  private readonly providerExecutedById = new Map<string, boolean>();
  private readonly streamingDeltaBuffers = new Map<string, string>();
  private readonly streamingInputIds = new Set<string>();
  private readonly toolWire?: ModelToolWirePlan;
  private readonly nativeInputIds = new Set<string>();
  private readonly xmlRecoveryToolNames?: readonly string[];
  private streamedTextBuffer = "";

  constructor(options: StreamingToolCallAssemblerOptions = {}) {
    this.logger = options.logger;
    if (options.toolWire) this.toolWire = options.toolWire;
    if (options.xmlRecoveryToolNames && options.xmlRecoveryToolNames.length > 0) {
      this.xmlRecoveryToolNames = options.xmlRecoveryToolNames;
    }
  }

  snapshotNormalizedToolCalls(): ModelToolCall[] {
    return Array.from(this.normalizedToolCalls.values(), (toolCall) => ({ ...toolCall }));
  }

  handle(event: ModelStreamEvent): ModelStreamEvent[] {
    if (!this.toolWire) return this.handleProjected(event);
    return projectInboundStreamEvent(event, this.toolWire, this.nativeInputIds).flatMap((projected) =>
      this.handleProjected(projected),
    );
  }

  private handleProjected(event: ModelStreamEvent): ModelStreamEvent[] {
    switch (event.type) {
      case "tool_input_start":
        return this.handleToolInputStart(event);
      case "tool_input_delta":
        return this.handleToolInputDelta(event);
      case "tool_input_end":
        return this.handleToolInputEnd(event);
      case "text_delta":
        if (this.xmlRecoveryToolNames && this.normalizedToolCalls.size === 0) {
          this.streamedTextBuffer += event.text;
        }
        return [event];
      case "tool_call":
        return this.handleToolCall(event.toolCall);
      case "finish": {
        const recovered = this.recoverStreamedXmlCalls(event);
        const flushed = this.flush();
        if (recovered.length > 0) {
          return [...flushed, ...recovered, { ...event, finishReason: "tool-calls" }];
        }
        return [...flushed, event];
      }
      default:
        return [event];
    }
  }

  flush(): ModelStreamEvent[] {
    this.completedStreamingInputIds.clear();
    this.providerExecutedById.clear();
    this.streamingDeltaBuffers.clear();
    this.streamingInputIds.clear();
    this.streamedTextBuffer = "";
    return [];
  }

  private recoverStreamedXmlCalls(
    event: Extract<ModelStreamEvent, { type: "finish" }>,
  ): ModelStreamEvent[] {
    if (
      !this.xmlRecoveryToolNames ||
      this.normalizedToolCalls.size > 0 ||
      event.finishReason === "length" ||
      !this.streamedTextBuffer.includes("<function=")
    ) {
      return [];
    }
    const recovered = recoverQwenXmlToolCalls(this.streamedTextBuffer, this.xmlRecoveryToolNames);
    if (recovered.kind !== "calls" || recovered.calls.length === 0) {
      return [];
    }
    const emitted: ModelStreamEvent[] = [];
    for (const call of recovered.calls) {
      const toolCall: ModelToolCall = {
        id: `call_${crypto.randomUUID().replace(/-/g, "")}`,
        name: call.name,
        input: call.input,
      };
      this.normalizedToolCalls.set(toolCall.id, toolCall);
      emitted.push({ type: "tool_call", toolCall });
    }
    return emitted;
  }

  private handleToolInputDelta(
    event: Extract<ModelStreamEvent, { type: "tool_input_delta" }>,
  ): ModelStreamEvent[] {
    if (this.normalizedToolCalls.has(event.id)) {
      return [];
    }
    const previous = this.streamingDeltaBuffers.get(event.id) ?? "";
    if (previous.length > 0 && event.delta.startsWith(previous)) {
      const incremental = event.delta.slice(previous.length);
      this.streamingDeltaBuffers.set(event.id, event.delta);
      return incremental.length > 0 ? [{ ...event, delta: incremental }] : [];
    }
    this.streamingDeltaBuffers.set(event.id, previous + event.delta);
    return [event];
  }

  private handleToolInputStart(
    event: Extract<ModelStreamEvent, { type: "tool_input_start" }>,
  ): ModelStreamEvent[] {
    if (this.normalizedToolCalls.has(event.id)) {
      return [];
    }

    const toolName = normalizeModelToolName(event.toolName, {
      providerExecuted: event.providerExecuted,
      source: "streamText",
      streamEventType: event.type,
      toolCallId: event.id,
    });
    if (event.providerExecuted !== undefined) {
      this.providerExecutedById.set(event.id, event.providerExecuted);
    }
    this.streamingInputIds.add(event.id);
    return [{ ...event, toolName }];
  }

  private handleToolInputEnd(
    event: Extract<ModelStreamEvent, { type: "tool_input_end" }>,
  ): ModelStreamEvent[] {
    if (this.normalizedToolCalls.has(event.id)) {
      return [];
    }
    this.completedStreamingInputIds.add(event.id);
    return [event];
  }

  private handleToolCall(toolCall: ModelToolCall): ModelStreamEvent[] {
    if (this.normalizedToolCalls.has(toolCall.id)) {
      return [];
    }
    if (
      this.streamingInputIds.has(toolCall.id) &&
      !this.completedStreamingInputIds.has(toolCall.id)
    ) {
      // Once the streaming input lifecycle has begun, final call can no longer be replaced or omitted.
      // tool-input-end; removal of the "first" JSON "synthesis" can be parsed and does not change the end gate.
      return [];
    }

    const providerExecuted =
      toolCall.providerExecuted ?? this.providerExecutedById.get(toolCall.id);
    const toolName = normalizeModelToolName(toolCall.name, {
      providerExecuted,
      source: "streamText",
      streamEventType: "tool_call",
      toolCallId: toolCall.id,
    });
    const normalizedToolCall = {
      ...toolCall,
      input: normalizeModelToolInput(toolCall.input, {
        logger: this.logger,
        source: "streamText",
        toolName,
      }),
      name: toolName,
      // The stream start may carry a final call marker that the provider ignores.
      // This only replaces the original metadata and does not change the wording of the submitted, re-tested, or executed tool call.
      providerExecuted,
    };
    this.completedStreamingInputIds.delete(toolCall.id);
    this.providerExecutedById.delete(toolCall.id);
    this.streamingDeltaBuffers.delete(toolCall.id);
    this.streamingInputIds.delete(toolCall.id);
    this.normalizedToolCalls.set(normalizedToolCall.id, normalizedToolCall);
    return [{ type: "tool_call", toolCall: normalizedToolCall }];
  }
}
