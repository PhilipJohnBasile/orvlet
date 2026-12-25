// Server-executed provider built-in tool rounds (such as `analyze_image` and `webReader`).
//
// When a provider executes built-in tools server-side and returns multiple internal rounds in one
// assistant response, this module splits the response at each server tool call into replay rounds:
// each round contains the reasoning/text before that tool call plus the tool call and its result,
// while the trailing round (local tool calls or final answer) stays as usual. Replaying each round
// as `assistant(text, toolCalls=[serverTool])` + `tool(result)` preserves exact turn structure.
import type {
  Model,
  ModelReasoningContentBlock,
  ModelTextContentBlock,
  ModelToolCall,
} from "@orvlet/contracts";
import {
  createRuntimeAssistantEntry,
  createRuntimeToolResultEntry,
  hasOrderedAssistantHistoryBlocks,
  type AssistantHistoryBlock,
  type RuntimeMessageEntry,
  type ToolCallInput,
} from "../../agent/message-history.js";

export interface ProviderToolRound {
  /**
   * Persisted assistant message ID for this response. Used as `compactGroupKey` because tool-call
   * IDs are only unique within a single response and may repeat across adjacent responses.
   */
  messageId: string;
  reasoning: ModelReasoningContentBlock[];
  text: string;
  /** Ordered text blocks received in this round; `text` is their direct concatenation. */
  textBlocks?: ModelTextContentBlock[];
  toolCall: ModelToolCall;
  /** Populated by `provider_tool_result` or interruption settlement; omitted rounds replay only text/reasoning. */
  result?: { output: string; isError: boolean };
}

/** Normalizes AI SDK provider tool outputs (often `[{ type: "text", text }]`) into plain text. */
export function providerToolOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output
      .map((item) =>
        item &&
        typeof item === "object" &&
        (item as { type?: unknown }).type === "text" &&
        typeof (item as { text?: unknown }).text === "string"
          ? (item as { text: string }).text
          : JSON.stringify(item),
      )
      .join("");
  }
  if (output instanceof Error) return output.message;
  return output === undefined ? "" : JSON.stringify(output);
}

export function createProviderToolRoundEntries(
  rounds: readonly ProviderToolRound[] | undefined,
  model?: Pick<Model, "providerId" | "modelId">,
  hasReasoningContent: (block: ModelReasoningContentBlock) => boolean = () => true,
): RuntimeMessageEntry[] {
  const entries: RuntimeMessageEntry[] = [];
  for (const round of rounds ?? []) {
    const reasoning = round.reasoning.filter(hasReasoningContent);
    const toolCalls = round.result
      ? [{ id: round.toolCall.id, name: round.toolCall.name, input: round.toolCall.input }]
      : undefined;
    if (round.text.length === 0 && reasoning.length === 0 && !toolCalls) continue;
    entries.push(
      createRuntimeAssistantEntry(
        round.text,
        toolCalls,
        reasoning.length > 0 ? reasoning : undefined,
        model,
      ),
    );
    if (round.result) {
      entries.push(
        createRuntimeToolResultEntry(
          round.toolCall.id,
          round.toolCall.name,
          round.result.output,
          round.result.isError,
        ),
      );
    }
  }
  return entries;
}

/**
 * Converts a model output (including server-executed provider tool rounds) into an ordered block
 * list when every block carries a valid `blockIndex`; returns `undefined` for legacy unnumbered steps.
 */
export function orderedAssistantHistoryBlocks(
  output: {
    reasoning?: readonly ModelReasoningContentBlock[];
    textBlocks?: readonly ModelTextContentBlock[];
    providerToolRounds?: readonly ProviderToolRound[];
  },
  localToolCalls?: readonly ToolCallInput[],
): AssistantHistoryBlock[] | undefined {
  if (!output.textBlocks) return undefined;
  const blocks: AssistantHistoryBlock[] = [];
  for (const round of output.providerToolRounds ?? []) {
    if (!round.textBlocks) return undefined;
    blocks.push(...contentHistoryBlocks(round.reasoning, round.textBlocks), {
      kind: "provider_tool",
      call: round.toolCall,
      ...(round.result ? { result: round.result } : {}),
    });
  }
  blocks.push(
    ...contentHistoryBlocks(output.reasoning ?? [], output.textBlocks),
    ...(localToolCalls ?? []).map((call): AssistantHistoryBlock => ({ kind: "tool", call })),
  );
  return blocks.length > 0 && hasOrderedAssistantHistoryBlocks(blocks) ? blocks : undefined;
}

function contentHistoryBlocks(
  reasoning: readonly ModelReasoningContentBlock[],
  textBlocks: readonly ModelTextContentBlock[],
): AssistantHistoryBlock[] {
  return [...reasoning, ...textBlocks].map((block) => ({ kind: "content", block }));
}

export function hasProviderToolRoundContent(
  rounds: readonly ProviderToolRound[] | undefined,
): boolean {
  return (rounds ?? []).some(
    (round) => round.text.length > 0 || round.reasoning.length > 0 || round.result !== undefined,
  );
}

/**
 * Returns the shared `compactGroupKey` (the persisted assistant message ID) when a response was
 * split into server-executed provider tool rounds, or `undefined` otherwise.
 */
export function providerToolRoundsCompactGroupKey(
  rounds: readonly ProviderToolRound[] | undefined,
): string | undefined {
  return rounds?.[0]?.messageId;
}

export {
  PROVIDER_EXECUTED_TOOL_PART_METADATA_KEY,
  isProviderExecutedToolPartMetadata,
} from "../../agent/message-history.js";
