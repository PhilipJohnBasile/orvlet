import {
  isBlockIndex,
  type MessagePart,
  type Model,
  type ModelReasoningContentBlock,
  type ModelTextContentBlock,
  type TokenUsageInfo,
  type ToolPart,
} from "@orvlet/contracts";
import type {
  RuntimeMessageEntry,
  RuntimeMessageMessageEntry,
  ToolCallInput,
} from "./message-history-types.js";

export const OUTPUT_TOKEN_CONTINUATION_SOURCE = "output_token_continuation" as const;

export function hasAssistantReasoningContent(reasoning: ModelReasoningContentBlock): boolean {
  return reasoning.text.length > 0 || Object.keys(reasoning.providerOptions ?? {}).length > 0;
}

/** One block of an ordered assistant step (reasoning, text, local tool call, or server-executed provider tool) with its `blockIndex`. */
export type AssistantHistoryBlock =
  | { kind: "content"; block: ModelReasoningContentBlock | ModelTextContentBlock }
  | { kind: "tool"; call: ToolCallInput }
  | {
      kind: "provider_tool";
      call: ToolCallInput;
      /** When omitted, replay only this round's content without leaving an unmatched tool call. */
      result?: { output: string; isError: boolean };
    };

function assistantHistoryBlockIndex(block: AssistantHistoryBlock): number | undefined {
  return block.kind === "content" ? block.block.blockIndex : block.call.blockIndex;
}

/** Returns true when every block in an assistant history block list carries a valid `blockIndex`. */
export function hasOrderedAssistantHistoryBlocks(
  blocks: readonly AssistantHistoryBlock[],
): boolean {
  return blocks.every((block) => isBlockIndex(assistantHistoryBlockIndex(block)));
}

/** Metadata flag on persisted `ToolPart` entries marking server-executed provider built-in tools. */
export const PROVIDER_EXECUTED_TOOL_PART_METADATA_KEY = "providerExecuted";

export function isProviderExecutedToolPartMetadata(
  metadata: Record<string, unknown> | undefined,
): boolean {
  return metadata?.[PROVIDER_EXECUTED_TOOL_PART_METADATA_KEY] === true;
}

/**
 * Assigns a shared `compactGroupKey` to every assistant entry in `entries` so multiple runtime
 * assistant entries split from one persisted assistant message count as one compaction round.
 */
export function withCompactGroupKey<T extends RuntimeMessageEntry>(
  entries: readonly T[],
  key: string | undefined,
): T[] {
  if (!key) return [...entries];
  return entries.map((entry) =>
    entry.kind !== "attachment" && entry.message.role === "assistant"
      ? { ...entry, compactGroupKey: key }
      : entry,
  );
}

/**
 * Stamps `signedReasoningReset: true` on the first assistant entry produced by a model step that
 * succeeded after repairing rejected Anthropic thinking signatures.
 */
export function withSignedReasoningReset(
  entries: readonly RuntimeMessageEntry[],
): RuntimeMessageEntry[] {
  const index = entries.findIndex(
    (entry) => entry.kind !== "attachment" && entry.message.role === "assistant",
  );
  const marked = [...entries];
  const entry = marked[index];
  if (!entry || entry.kind === "attachment") return marked;
  marked[index] = { ...entry, message: { ...entry.message, signedReasoningReset: true } };
  return marked;
}

/**
 * Single builder shared by live turns and cold-resume hydration to construct ordered assistant
 * history entries, guaranteeing byte-identical replay prefixes across live runs and restarts.
 *
 * - Sorts blocks stably by `blockIndex`, dropping empty reasoning/text blocks without merging text.
 * - Splits on each `provider_tool` block into `assistant(content, [providerTool])` + `tool(result)`.
 * - Keeps local tool calls on the final assistant entry and omits aggregate `tokens` whenever
 *   provider tool rounds are present so multi-round aggregate usage never anchors context estimation.
 */
export function buildAssistantEntries(input: {
  blocks: readonly AssistantHistoryBlock[];
  model?: Pick<Model, "providerId" | "modelId">;
  tokens?: TokenUsageInfo;
  /** Shared compaction group key stamped when provider tool rounds split one persisted assistant message. */
  groupKey?: string;
  keepEmptyFinal?: boolean;
}): RuntimeMessageMessageEntry[] {
  const sorted = [...input.blocks].sort(
    (left, right) => assistantHistoryBlockIndex(left)! - assistantHistoryBlockIndex(right)!,
  );
  const entries: RuntimeMessageMessageEntry[] = [];
  let content: Array<ModelReasoningContentBlock | ModelTextContentBlock> = [];
  const localToolCalls: ToolCallInput[] = [];
  let hasProviderTool = false;
  for (const block of sorted) {
    if (block.kind === "content") {
      const keep =
        block.block.type === "reasoning"
          ? hasAssistantReasoningContent(block.block)
          : block.block.text.length > 0;
      if (keep) content.push(cloneOrderedContentBlock(block.block));
      continue;
    }
    if (block.kind === "tool") {
      localToolCalls.push(cloneOrderedToolCall(block.call));
      continue;
    }
    hasProviderTool = true;
    const toolCalls = block.result ? [cloneOrderedToolCall(block.call)] : undefined;
    if (content.length === 0 && !toolCalls) continue;
    entries.push(createOrderedAssistantEntry(content, toolCalls, input.model));
    if (block.result) {
      entries.push({
        message: {
          role: "tool",
          content: block.result.output,
          toolCallId: block.call.id,
          toolName: block.call.name,
          isError: block.result.isError,
        },
      });
    }
    content = [];
  }
  // When provider tool rounds are present, provider usage is an aggregate across internal server
  // rounds and must not anchor context estimation or retain an empty assistant shell.
  if (
    content.length > 0 ||
    localToolCalls.length > 0 ||
    (input.keepEmptyFinal && !hasProviderTool)
  ) {
    entries.push(
      createOrderedAssistantEntry(
        content,
        localToolCalls.length > 0 ? localToolCalls : undefined,
        input.model,
        hasProviderTool ? undefined : input.tokens,
      ),
    );
  }
  return withCompactGroupKey(entries, hasProviderTool ? input.groupKey : undefined);
}

function createOrderedAssistantEntry(
  content: Array<ModelReasoningContentBlock | ModelTextContentBlock>,
  toolCalls: ToolCallInput[] | undefined,
  model: Pick<Model, "providerId" | "modelId"> | undefined,
  tokens?: TokenUsageInfo,
): RuntimeMessageMessageEntry {
  return {
    message: {
      role: "assistant",
      // Keep empty-content shape as "" to match legacy entries when no content blocks exist.
      content: content.length > 0 ? content : "",
      ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
      ...(model ? { providerId: model.providerId, modelId: model.modelId } : {}),
    },
    ...(tokens ? { tokens: { ...tokens, cache: { ...tokens.cache } } } : {}),
  };
}

function cloneOrderedToolCall(call: ToolCallInput): ToolCallInput {
  return {
    id: call.id,
    name: call.name,
    input: call.input,
    blockIndex: call.blockIndex,
  };
}

export function providerToolResultFromPart(
  part: ToolPart,
  interruptedResult: string,
): { output: string; isError: boolean; interrupted: boolean } {
  if (part.state.status === "completed") {
    return { output: part.state.output, isError: false, interrupted: false };
  }
  if (part.state.status === "error") {
    const persistedModelContent = part.state.metadata?.modelContent;
    return {
      output: typeof persistedModelContent === "string" ? persistedModelContent : part.state.error,
      isError: true,
      interrupted: false,
    };
  }
  return { output: interruptedResult, isError: true, interrupted: true };
}

export function hydrateLegacyProviderToolRounds(input: {
  parts: readonly MessagePart[];
  providerToolParts: readonly ToolPart[];
  localToolParts: readonly ToolPart[];
  model?: Pick<Model, "providerId" | "modelId">;
  groupKey: string;
  interruptedResult: string;
}): { entries: RuntimeMessageEntry[]; interruptedCount: number } {
  const providerPartById = new Map(input.providerToolParts.map((part) => [part.id, part]));
  const entries: RuntimeMessageEntry[] = [];
  let interruptedCount = 0;
  let roundParts: MessagePart[] = [];
  const toolNameOf = (part: ToolPart): string =>
    typeof part.metadata?.providerToolName === "string" ? part.metadata.providerToolName : part.tool;
  const contentFromParts = (slice: readonly MessagePart[]) => {
    const text = slice
      .filter((p): p is Extract<MessagePart, { type: "text" }> => p.type === "text" && !p.ignored)
      .map((p) => p.text)
      .join("\n\n");
    const reasoning: ModelReasoningContentBlock[] = slice
      .filter((p): p is Extract<MessagePart, { type: "reasoning" }> => p.type === "reasoning")
      .map((p) => ({
        type: "reasoning",
        text: p.text,
        ...(p.metadata ? { providerOptions: { ...p.metadata } } : {}),
      }));
    const blocks: Array<ModelReasoningContentBlock | ModelTextContentBlock> = [
      ...reasoning,
      ...(text.length > 0 ? [{ type: "text" as const, text }] : []),
    ];
    return { text, reasoning, blocks };
  };

  for (const part of input.parts) {
    const providerPart = providerPartById.get(part.id);
    if (!providerPart) {
      roundParts.push(part);
      continue;
    }
    const { blocks } = contentFromParts(roundParts);
    const name = toolNameOf(providerPart);
    const outcome = providerToolResultFromPart(providerPart, input.interruptedResult);
    if (outcome.interrupted) interruptedCount++;
    entries.push(
      createOrderedAssistantEntry(
        blocks,
        [{ id: providerPart.callID, input: providerPart.state.input, name }],
        input.model,
      ),
      {
        message: {
          role: "tool",
          content: outcome.output,
          toolCallId: providerPart.callID,
          toolName: name,
          isError: outcome.isError,
        },
      },
    );
    roundParts = [];
  }

  const trailing = contentFromParts(roundParts);
  const localCalls: ToolCallInput[] = input.localToolParts.map((part) => ({
    id: part.callID,
    input: part.state.input,
    name: toolNameOf(part),
  }));
  if (trailing.text.trim().length > 0 || trailing.reasoning.length > 0 || localCalls.length > 0) {
    entries.push(
      createOrderedAssistantEntry(
        trailing.blocks,
        localCalls.length > 0 ? localCalls : undefined,
        input.model,
      ),
    );
  }
  return { entries: withCompactGroupKey(entries, input.groupKey), interruptedCount };
}

function cloneOrderedContentBlock(
  block: ModelReasoningContentBlock | ModelTextContentBlock,
): ModelReasoningContentBlock | ModelTextContentBlock {
  return block.type === "reasoning"
    ? {
        ...block,
        providerOptions: block.providerOptions ? { ...block.providerOptions } : undefined,
      }
    : { type: "text", text: block.text, blockIndex: block.blockIndex };
}
