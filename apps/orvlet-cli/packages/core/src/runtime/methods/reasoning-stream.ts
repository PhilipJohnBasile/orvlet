import type { ModelReasoningContentBlock, ModelTextContentBlock } from "../deps.js";

const DEFAULT_REASONING_STREAM_ID = "__orvlet_default_reasoning__";
const DEFAULT_TEXT_STREAM_ID = "__orvlet_default_text__";

export function getOrCreateReasoningBlock(input: {
  id?: string;
  providerMetadata?: Record<string, unknown>;
  reasoning: ModelReasoningContentBlock[];
  reasoningById: Map<string, ModelReasoningContentBlock>;
  allocateBlockIndex: () => number;
}): ModelReasoningContentBlock {
  const id = input.id ?? DEFAULT_REASONING_STREAM_ID;
  const existing = input.reasoningById.get(id);
  if (existing) {
    return existing;
  }

  // Anthropic-compatible providers can emit thinking deltas without a distinct start event.
  // Preserve the block with its arrival blockIndex so later tool_result requests replay
  // assistant thinking in exact interleaved order.
  const block: ModelReasoningContentBlock = {
    type: "reasoning",
    text: "",
    providerOptions: input.providerMetadata,
    blockIndex: input.allocateBlockIndex(),
  };
  input.reasoningById.set(id, block);
  input.reasoning.push(block);
  return block;
}

/**
 * Retrieves or opens a text block with shared monotonic `blockIndex`.
 * OpenAI-compatible providers can reuse the same text id (e.g. `txt-0`) after emitting a tool
 * call without sending a new `text_start`; if another block was allocated since this id opened,
 * open a fresh text block so the exact interleaved stream order is preserved.
 */
export function getOrCreateTextBlock(input: {
  id?: string;
  textBlocks: ModelTextContentBlock[];
  textById: Map<string, ModelTextContentBlock>;
  allocateBlockIndex: () => number;
  lastAllocatedBlockIndex: () => number | undefined;
}): { block: ModelTextContentBlock; created: boolean } {
  const id = input.id ?? DEFAULT_TEXT_STREAM_ID;
  const existing = input.textById.get(id);
  if (existing && existing.blockIndex === input.lastAllocatedBlockIndex()) {
    return { block: existing, created: false };
  }
  return { block: createTextBlock({ ...input, id }), created: true };
}

export function createTextBlock(input: {
  id?: string;
  textBlocks: ModelTextContentBlock[];
  textById: Map<string, ModelTextContentBlock>;
  allocateBlockIndex: () => number;
}): ModelTextContentBlock {
  const block: ModelTextContentBlock = {
    type: "text",
    text: "",
    blockIndex: input.allocateBlockIndex(),
  };
  input.textById.set(input.id ?? DEFAULT_TEXT_STREAM_ID, block);
  input.textBlocks.push(block);
  return block;
}
