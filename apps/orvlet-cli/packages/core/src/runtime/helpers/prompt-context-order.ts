// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Wire-only prompt context ordering (`specs/qwen-execution-hardening.md` §14): moves trailing
// harness reminder / hook / memory-catalog blocks AHEAD of the user's real prompt parts on
// outbound wire copies only (never mutating stored MessageHistory) so the user's real task is
// always the final text read by the model.

import type { ModelMessageContentBlock } from "@orvlet/contracts";
import type { ModelInputMessage } from "../../agent/message-history.js";

const HARNESS_CONTEXT_TAG_PREFIX =
  /^\s*<(?:system-reminder|hook-output|memory-catalog|available-memories|workspace-context)\b/iu;
const HARNESS_CONTEXT_TAG_SUFFIX =
  /<\/(?:system-reminder|hook-output|memory-catalog|available-memories|workspace-context)>\s*$/iu;

export function isHarnessContextBlock(block: ModelMessageContentBlock): boolean {
  if (block.type !== "text") return false;
  const trimmed = block.text.trim();
  if (!trimmed) return false;
  return HARNESS_CONTEXT_TAG_PREFIX.test(trimmed) && HARNESS_CONTEXT_TAG_SUFFIX.test(trimmed);
}

/**
 * Reorders blocks within a single multi-part user message so any trailing harness reminder /
 * hook / memory-catalog blocks appear BEFORE the user's own prompt parts. Preserves relative
 * order within harness blocks and within user blocks, and never mutates the input message.
 */
export function reorderUserMessageBlocksForWire(message: ModelInputMessage): {
  readonly message: ModelInputMessage;
  readonly reordered: boolean;
} {
  if (message.role !== "user" || !Array.isArray(message.content) || message.content.length < 2) {
    return { message, reordered: false };
  }
  const blocks = message.content;
  let lastNonHarnessIndex = -1;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    if (!isHarnessContextBlock(blocks[i]!)) {
      lastNonHarnessIndex = i;
      break;
    }
  }
  // Only reorder when there is at least one real user block AND trailing harness block(s) after it.
  if (lastNonHarnessIndex < 0 || lastNonHarnessIndex === blocks.length - 1) {
    return { message, reordered: false };
  }
  const prefixBlocks = blocks.slice(0, lastNonHarnessIndex + 1);
  const trailingHarnessBlocks = blocks.slice(lastNonHarnessIndex + 1);
  if (!trailingHarnessBlocks.every(isHarnessContextBlock)) {
    return { message, reordered: false };
  }
  return {
    message: {
      ...message,
      content: [...trailingHarnessBlocks, ...prefixBlocks],
    },
    reordered: true,
  };
}

/**
 * Applies wire-only prompt context ordering across outbound provider request messages without
 * mutating the caller's array or stored `MessageHistory`.
 */
export function reorderPromptContextForWire(messages: readonly ModelInputMessage[]): {
  readonly messages: ModelInputMessage[];
  readonly reorderedCount: number;
} {
  let reorderedCount = 0;
  const next = messages.map((message) => {
    const result = reorderUserMessageBlocksForWire(message);
    if (result.reordered) reorderedCount += 1;
    return result.message;
  });
  return {
    messages: reorderedCount > 0 ? next : [...messages],
    reorderedCount,
  };
}
