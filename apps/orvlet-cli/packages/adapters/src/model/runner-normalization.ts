import type { LanguageModelUsage, TextStreamPart, ToolSet } from "ai";
import type {
  Logger,
  ModelReasoningContentBlock,
  ModelSource,
  ModelStreamEvent,
  ModelTextContentBlock,
  ModelTextResult,
  ModelToolResult,
  ModelUsage,
} from "@orvlet/contracts";
import { normalizeModelToolInput } from "./tool-input-normalization.js";
import type { AiSdkGenerateTextResult } from "./runner-runtime.js";
import { asRecord, isRecord, numberProperty, stringProperty } from "./runner-record.js";
import { normalizeModelToolName } from "./tool-call-validation.js";
import type { ModelToolWirePlan } from "@orvlet/provider";
import { projectInboundToolCall } from "./native-tool-wire.js";

export function normalizeUsage(usage?: Partial<LanguageModelUsage>): ModelUsage {
  const rawUsage = isRecord(usage?.raw) ? usage.raw : undefined;
  const rawServerToolUse = isRecord(rawUsage?.server_tool_use)
    ? rawUsage.server_tool_use
    : undefined;
  const webSearchRequests = numberProperty(rawServerToolUse, "web_search_requests");
  const webFetchRequests = numberProperty(rawServerToolUse, "web_fetch_requests");

  return {
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
    totalTokens: usage?.totalTokens,
    cacheReadTokens: usage?.inputTokenDetails?.cacheReadTokens,
    cacheWriteTokens: usage?.inputTokenDetails?.cacheWriteTokens,
    reasoningTokens: usage?.outputTokenDetails?.reasoningTokens,
    ...(webSearchRequests !== undefined || webFetchRequests !== undefined
      ? {
          serverToolUse: {
            webFetchRequests,
            webSearchRequests,
          },
        }
      : {}),
  };
}

export function normalizeReasoning(
  reasoning?: readonly {
    providerMetadata?: unknown;
    text?: string;
    type?: string;
  }[],
): ModelReasoningContentBlock[] | undefined {
  if (!reasoning || reasoning.length === 0) {
    return undefined;
  }

  return reasoning
    .filter((part) => part.type === "reasoning" && typeof part.text === "string")
    .map((part) => ({
      type: "reasoning",
      text: part.text!,
      providerOptions: isRecord(part.providerMetadata) ? part.providerMetadata : undefined,
    }));
}

/**
 * Assigns shared monotonic `blockIndex` values across reasoning, text, and tool-call parts from
 * AI SDK's non-streamed `result.content` array (skipping tool-result/source/file items).
 * Leaves blocks unnumbered and returns `undefined` if `result.content` does not match the
 * normalized fields so callers fall back cleanly to legacy ordering.
 */
export function orderGeneratedContent(
  result: AiSdkGenerateTextResult,
  normalized: {
    text: string;
    reasoning?: ModelReasoningContentBlock[];
    toolCalls?: ModelTextResult["toolCalls"];
  },
): ModelTextContentBlock[] | undefined {
  const content = (result as unknown as { content?: unknown[] }).content;
  if (!Array.isArray(content)) return undefined;
  const reasoning = normalized.reasoning ?? [];
  const toolCallById = new Map((normalized.toolCalls ?? []).map((call) => [call.id, call]));
  const textBlocks: ModelTextContentBlock[] = [];
  const reasoningIndices: number[] = [];
  const toolIndices = new Map<string, number>();
  let nextBlockIndex = 0;
  for (const part of content) {
    const record = asRecord(part);
    const type = stringProperty(record, "type");
    if (type === "reasoning" && typeof record?.text === "string") {
      reasoningIndices.push(nextBlockIndex++);
    } else if (type === "text" && typeof record?.text === "string") {
      textBlocks.push({ type: "text", text: record.text, blockIndex: nextBlockIndex++ });
    } else if (type === "tool-call") {
      const toolCallId = stringProperty(record, "toolCallId");
      if (toolCallId) toolIndices.set(toolCallId, nextBlockIndex);
      nextBlockIndex++;
    }
  }
  if (
    reasoningIndices.length !== reasoning.length ||
    textBlocks.map((block) => block.text).join("") !== normalized.text ||
    toolIndices.size !== toolCallById.size ||
    [...toolCallById.keys()].some((id) => !toolIndices.has(id))
  ) {
    return undefined;
  }
  reasoning.forEach((block, index) => {
    block.blockIndex = reasoningIndices[index];
  });
  for (const [id, blockIndex] of toolIndices) {
    toolCallById.get(id)!.blockIndex = blockIndex;
  }
  return textBlocks;
}

export function toModelStreamEvent(chunk: TextStreamPart<ToolSet>): ModelStreamEvent | undefined {
  switch (chunk.type) {
    case "start":
      return {
        type: "start",
      };

    case "text-start":
      return {
        type: "text_start",
        id: chunk.id,
      };

    case "text-delta":
      return {
        type: "text_delta",
        id: chunk.id,
        text: chunk.text,
      };

    case "text-end":
      return {
        type: "text_end",
        id: chunk.id,
      };

    case "reasoning-start":
      return {
        type: "reasoning_start",
        id: chunk.id,
        providerMetadata: isRecord(chunk.providerMetadata) ? chunk.providerMetadata : undefined,
      };

    case "reasoning-delta":
      return {
        type: "reasoning_delta",
        id: chunk.id,
        text:
          stringProperty(asRecord(chunk), "delta") ?? stringProperty(asRecord(chunk), "text") ?? "",
        providerMetadata: isRecord(chunk.providerMetadata) ? chunk.providerMetadata : undefined,
      };

    case "reasoning-end":
      return {
        type: "reasoning_end",
        id: chunk.id,
        providerMetadata: isRecord(chunk.providerMetadata) ? chunk.providerMetadata : undefined,
      };

    case "tool-input-start": {
      const inputStartToolName = normalizeModelToolName(chunk.toolName, {
        providerExecuted: chunk.providerExecuted,
        source: "streamText",
        streamChunkType: chunk.type,
        toolCallId: chunk.id,
      });
      return {
        type: "tool_input_start",
        id: chunk.id,
        providerExecuted: chunk.providerExecuted,
        toolName: inputStartToolName,
      };
    }

    case "tool-input-delta":
      return {
        type: "tool_input_delta",
        id: chunk.id,
        delta: chunk.delta,
      };

    case "tool-input-end":
      return {
        type: "tool_input_end",
        id: chunk.id,
      };

    case "tool-call": {
      return {
        type: "tool_call",
        toolCall: {
          id: chunk.toolCallId,
          // The final tool-call's name/input is normalized by the assembler.
          name: chunk.toolName,
          providerExecuted: chunk.providerExecuted,
          // Execution parameters use only the AI SDK's final tool-call, avoiding relying on displayed deltas to guess the entry point,
          // This also avoids repeated policies in stream/model-io.
          input: chunk.input,
        },
      };
    }

    // Forward only provider-executed server tool results; local tools are executed by core.
    case "tool-result":
      return chunk.providerExecuted
        ? {
            type: "provider_tool_result",
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolName,
            output: chunk.output,
            isError: false,
          }
        : undefined;

    case "tool-error":
      return chunk.providerExecuted
        ? {
            type: "provider_tool_result",
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolName,
            output: chunk.error,
            isError: true,
          }
        : undefined;

    case "finish":
      return {
        type: "finish",
        finishReason: chunk.finishReason,
        providerMetadata: buildFinishProviderMetadata(chunk),
        usage: normalizeUsage(chunk.totalUsage),
      };

    case "error":
      return {
        type: "error",
        error: chunk.error,
      };

    default:
      return undefined;
  }
}

export function normalizeToolCalls(
  result: AiSdkGenerateTextResult,
  logger?: Logger,
  toolWire?: ModelToolWirePlan,
): ModelTextResult["toolCalls"] {
  const toolCalls = (result as unknown as { toolCalls?: unknown[] }).toolCalls;
  if (!Array.isArray(toolCalls)) return undefined;

  return toolCalls.map((toolCall, index) => {
    const value = toolCall as {
      toolCallId?: string;
      id?: string;
      toolName?: string;
      name?: string;
      input?: unknown;
      args?: unknown;
      providerExecuted?: boolean;
    };
    const id = value.toolCallId ?? value.id ?? crypto.randomUUID();
    // Native and grammar forms become the Orvlet tool they stand for (specs/model-capability-lifecycle.md).
    const rawName = value.toolName ?? value.name;
    const rawInput = value.input !== undefined ? value.input : value.args;
    const projected =
      typeof rawName === "string"
        ? projectInboundToolCall(
            {
              id,
              name: rawName,
              input: rawInput,
              ...(value.providerExecuted === undefined ? {} : { providerExecuted: value.providerExecuted }),
            },
            toolWire,
          )
        : undefined;
    const name = normalizeModelToolName(projected ? projected.name : rawName, {
      providerExecuted: value.providerExecuted,
      source: "generateText",
      toolCallId: id,
      toolCallIndex: index,
    });

    return {
      id,
      name,
      providerExecuted: value.providerExecuted,
      // The stream converts JSON "null" into primitive null; an explicit null cannot be
      // Nullish fallback: wrap the old-version args; otherwise let the runtime and provider-visible input through.
      input: normalizeModelToolInput(projected ? projected.input : rawInput, {
        logger,
        source: "generateText",
        toolName: name,
      }),
    };
  });
}

export function normalizeToolResults(
  result: AiSdkGenerateTextResult,
  normalizedToolCalls?: ModelTextResult["toolCalls"],
): ModelToolResult[] | undefined {
  const toolResults = (result as unknown as { toolResults?: unknown[] }).toolResults;
  if (!Array.isArray(toolResults)) return undefined;
  const normalizedInputByToolCallId = new Map(
    (normalizedToolCalls ?? []).map((toolCall) => [toolCall.id, toolCall.input]),
  );

  const normalized = toolResults.map((toolResult) => {
    const value = toolResult as {
      toolCallId?: string;
      id?: string;
      toolName?: string;
      name?: string;
      input?: unknown;
      output?: unknown;
      result?: unknown;
      providerExecuted?: boolean;
      providerMetadata?: unknown;
    };

    const id = value.toolCallId ?? value.id ?? crypto.randomUUID();
    return {
      id,
      name: value.toolName ?? value.name ?? "unknown",
      // AI SDK will be for invalid tool-call Create the original input of tool-error.
      // Reconcile by id the final call result, to avoid malformed string/null from toolResults going missing.
      input: normalizedInputByToolCallId.has(id)
        ? normalizedInputByToolCallId.get(id)
        : value.input,
      output: value.output ?? value.result,
      providerExecuted: value.providerExecuted,
      providerMetadata: isRecord(value.providerMetadata)
        ? (value.providerMetadata as Record<string, unknown>)
        : undefined,
    };
  });

  return normalized.length > 0 ? normalized : undefined;
}

export function normalizeSources(result: AiSdkGenerateTextResult): ModelSource[] | undefined {
  const sources = (result as unknown as { sources?: unknown[] }).sources;
  if (!Array.isArray(sources)) return undefined;

  const normalized = sources
    .map((source): ModelSource | undefined => {
      if (!isRecord(source)) return undefined;
      const sourceType = stringProperty(source, "sourceType");
      if (sourceType !== "url" && sourceType !== "document") return undefined;

      return {
        type: "source",
        sourceType,
        id: stringProperty(source, "id"),
        url: stringProperty(source, "url"),
        title: stringProperty(source, "title"),
        mediaType: stringProperty(source, "mediaType"),
        filename: stringProperty(source, "filename"),
        providerMetadata: isRecord(source.providerMetadata)
          ? (source.providerMetadata as Record<string, unknown>)
          : undefined,
      };
    })
    .filter((source): source is ModelSource => source !== undefined);

  return normalized.length > 0 ? normalized : undefined;
}

function buildFinishProviderMetadata(
  chunk: TextStreamPart<ToolSet>,
): Record<string, unknown> | undefined {
  if (chunk.type !== "finish") return undefined;

  const record = asRecord(chunk);
  const providerMetadata = isRecord(record.providerMetadata) ? { ...record.providerMetadata } : {};
  const response = isRecord(record.response) ? record.response : undefined;
  const responseBody = response && isRecord(response.body) ? response.body : undefined;

  const merged = {
    ...providerMetadata,
    ...(response ? { response } : {}),
    ...responseBody,
    ...(record.rawFinishReason === undefined ? {} : { rawFinishReason: record.rawFinishReason }),
  };

  return Object.keys(merged).length > 0 ? merged : undefined;
}
