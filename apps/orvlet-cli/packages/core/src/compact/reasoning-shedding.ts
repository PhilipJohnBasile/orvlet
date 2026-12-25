// SPDX-License-Identifier: Apache-2.0
import type { ModelMessageContent } from "@orvlet/contracts";
import type { CompactModelMessage } from "./manual.js";
import { estimateMessageTokens } from "./manual.js";

/** Number of trailing completed/active assistant turns whose reasoning blocks are preserved verbatim. */
export const DEFAULT_KEEP_RECENT_REASONING_TURNS = 2;

export interface ReasoningSheddingResult {
  readonly blocksDropped: number;
  readonly messagesTouched: number;
  readonly tokensSaved: number;
}

/**
 * Stage-1 progressive context shedding (specs/dec-2026-audit-council-upgrades.md, row 3454):
 * strips stale `reasoning` blocks from older completed assistant turns before clearing tool results
 * or invoking lossy LLM summarization. Preserves the last `keepRecentTurns` assistant turns and
 * never touches opaque provider-bound reasoning items in the active turn.
 */
export function shedStaleAssistantReasoning<T extends CompactModelMessage>(
  messages: T[],
  options: {
    readonly keepRecentTurns?: number;
    readonly protectedFromIndex?: number;
    readonly targetTokens?: number;
    readonly overheadTokenCount?: number;
  } = {},
): ReasoningSheddingResult {
  const keepRecent = Math.max(1, options.keepRecentTurns ?? DEFAULT_KEEP_RECENT_REASONING_TURNS);
  const assistantIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === "assistant") assistantIndices.push(i);
  }
  const cutoffAssistantCount = Math.max(0, assistantIndices.length - keepRecent);
  if (cutoffAssistantCount === 0) {
    return { blocksDropped: 0, messagesTouched: 0, tokensSaved: 0 };
  }
  const candidateIndices = assistantIndices.slice(0, cutoffAssistantCount);
  const beforeTokens = estimateMessageTokens(messages);
  const overhead = options.overheadTokenCount ?? 0;
  let currentTotal = beforeTokens + overhead;
  let blocksDropped = 0;
  let messagesTouched = 0;

  for (const idx of candidateIndices) {
    if (options.targetTokens !== undefined && currentTotal < options.targetTokens) break;
    if (options.protectedFromIndex !== undefined && idx > options.protectedFromIndex) continue;
    const message = messages[idx];
    if (!message || !Array.isArray(message.content)) continue;
    let droppedHere = 0;
    const kept = message.content.filter((block) => {
      if (block && typeof block === "object" && "type" in block && block.type === "reasoning") {
        // Preserve opaque provider-bound reasoning items whose server state is pinned.
        const orvletOpts = (block as { providerOptions?: { orvlet?: { openaiReasoningBinding?: unknown } } })
          .providerOptions?.orvlet;
        if (orvletOpts?.openaiReasoningBinding && typeof orvletOpts.openaiReasoningBinding === "object") {
          return true;
        }
        droppedHere += 1;
        return false;
      }
      return true;
    });
    if (droppedHere === 0 || kept.length === 0) continue;
    const prevMsgTokens = estimateMessageTokens([message]);
    const nextMessage = {
      ...message,
      content: kept as ModelMessageContent,
    };
    const nextMsgTokens = estimateMessageTokens([nextMessage]);
    messages[idx] = nextMessage;
    blocksDropped += droppedHere;
    messagesTouched += 1;
    currentTotal -= Math.max(0, prevMsgTokens - nextMsgTokens);
  }

  const afterTokens = blocksDropped > 0 ? estimateMessageTokens(messages) : beforeTokens;
  return {
    blocksDropped,
    messagesTouched,
    tokensSaved: Math.max(0, beforeTokens - afterTokens),
  };
}
