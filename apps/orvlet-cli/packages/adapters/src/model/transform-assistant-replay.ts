import type { ModelMessage as AiSdkModelMessage } from "ai";
import {
  isBlockIndex,
  type ModelInputMessage,
  type ModelMessageContentBlock,
} from "@orvlet/contracts";
import type { AiSdkMessageTransformOptions } from "./transform-options.js";

type AiSdkAssistantMessage = Extract<AiSdkModelMessage, { role: "assistant" }>;
type AiSdkAssistantContent = AiSdkAssistantMessage["content"];
type ModelInputToolCall = NonNullable<ModelInputMessage["toolCalls"]>[number];

/** One item in an ordered assistant message: either a content block or a tool call, with its blockIndex. */
export type OrderedAssistantItem =
  | { kind: "content"; block: ModelMessageContentBlock; blockIndex: number }
  | { kind: "tool"; call: ModelInputToolCall; blockIndex: number };

/**
 * Returns items sorted stably by `blockIndex` when every content block and tool call carries a valid
 * non-negative integer `blockIndex` (content blocks sort before tool calls on ties); otherwise returns
 * `undefined` so callers fall back cleanly to legacy ordering.
 */
export function orderedAssistantItems(
  content: readonly ModelMessageContentBlock[],
  toolCalls: ModelInputMessage["toolCalls"],
): OrderedAssistantItem[] | undefined {
  const items: OrderedAssistantItem[] = [];
  for (const block of content) {
    const blockIndex = "blockIndex" in block ? block.blockIndex : undefined;
    if (!isBlockIndex(blockIndex)) return undefined;
    items.push({ kind: "content", block, blockIndex });
  }
  for (const call of toolCalls ?? []) {
    if (!isBlockIndex(call.blockIndex)) return undefined;
    items.push({ kind: "tool", call, blockIndex: call.blockIndex });
  }
  return items.sort((left, right) => left.blockIndex - right.blockIndex);
}

export function isOpenAiResponsesStatelessReplayBoundary(
  options: AiSdkMessageTransformOptions,
): boolean {
  if (options.providerKind !== "openai") return false;
  if (resolveApiFormat(options) !== "openai-responses") return false;
  const openaiOptions = objectRecord(options.providerOptions?.openai);
  if (typeof openaiOptions.previousResponseId === "string") return false;
  if (typeof openaiOptions.conversation === "string") return false;
  return true;
}

/**
 * Applies OpenAI Responses stateless replay rules to ordered assistant parts:
 * 1. Retain reasoning parts by `itemId`: when `store === false` and any segment sharing an `itemId`
 *    carries non-empty encrypted content, keep all segments for that `itemId`; otherwise drop all
 *    segments carrying an `itemId` so broken `item_reference` or empty encrypted payloads never ship.
 * 2. Strip dangling trailing `reasoning` items with no following output or tool-call item.
 */
export function toOpenAiResponsesReplayContent(
  content: AiSdkAssistantContent,
  options: AiSdkMessageTransformOptions,
): AiSdkAssistantContent {
  if (typeof content === "string") return content;
  const replayableItemIds = new Set<string>();
  if (objectRecord(options.providerOptions?.openai).store === false) {
    for (const part of content) {
      if (part.type !== "reasoning" || !hasOpenAiEncryptedReasoning(part)) continue;
      const itemId = openAiReasoningItemId(part.providerOptions);
      if (itemId !== undefined) replayableItemIds.add(itemId);
    }
  }
  const kept = content.filter((part) => {
    if (part.type !== "reasoning") return true;
    const itemId = openAiReasoningItemId(part.providerOptions);
    return itemId === undefined || replayableItemIds.has(itemId);
  });
  let end = kept.length;
  while (end > 0 && kept[end - 1]?.type === "reasoning") end -= 1;
  return kept.slice(0, end);
}

/** Returns true when a reasoning block or wire part carries non-empty OpenAI encrypted reasoning content. */
export function hasOpenAiEncryptedReasoning(block: { providerOptions?: unknown }): boolean {
  const encrypted = objectRecord(
    objectRecord(block.providerOptions).openai,
  ).reasoningEncryptedContent;
  return typeof encrypted === "string" && encrypted.length > 0;
}

export function resolveApiFormat(options: AiSdkMessageTransformOptions): string | undefined {
  if (typeof options.apiFormat === "string") return options.apiFormat;
  const apiFormat = options.providerOptions?.apiFormat;
  return typeof apiFormat === "string" ? apiFormat : undefined;
}

function openAiReasoningItemId(providerOptions: unknown): string | undefined {
  const openaiOptions = objectRecord(objectRecord(providerOptions).openai);
  return typeof openaiOptions.itemId === "string" && openaiOptions.itemId.length > 0
    ? openaiOptions.itemId
    : undefined;
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
