// SPDX-License-Identifier: Apache-2.0
// Runtime-entry progressive shedding helper (specs/dec-2026-audit-council-upgrades.md, row 3454):
// bridges `planAndApplyProgressiveShedding` (which delegates to `shedContextBeforeCompaction`) onto
// copy-on-write `RuntimeMessageEntry[]` while keeping subsequent provider token baselines accurate.
import { MicrocompactStrategy, MicrocompactTrigger, type ModelMessageContent } from "@orvlet/contracts";
import {
  DEFAULT_MICROCOMPACT_MIN_TOKEN_SAVINGS,
  estimateMessageTokens,
  planAndApplyProgressiveShedding,
  type LocalMicrocompactBoundaryPayload,
  type TokenUsageInfo,
} from "../deps.js";
import {
  cloneModelMessageContent,
  invalidateRuntimeTokenUsage,
  isRuntimeAttachmentEntry,
  type ModelInputMessage,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { persistedTokenUsageBaseline } from "../../agent/message-history-usage.js";

export function reduceRuntimeTokenUsageAfterMicrocompact(
  tokens: TokenUsageInfo,
  tokensSaved: number,
): TokenUsageInfo {
  const baseline = persistedTokenUsageBaseline(tokens);
  if (!baseline) return tokens;
  const adjustedInput = baseline.inputTokens - tokensSaved;
  if (adjustedInput <= 0) {
    return invalidateRuntimeTokenUsage(tokens);
  }
  return {
    ...tokens,
    input: adjustedInput,
    total:
      tokens.total !== undefined && tokens.total > 0
        ? Math.max(adjustedInput + baseline.outputTokens, tokens.total - tokensSaved)
        : tokens.total,
    cache: {
      read: Math.min(baseline.cacheReadTokens, adjustedInput),
      write: Math.min(baseline.cacheWriteTokens, adjustedInput),
    },
  };
}

export interface RuntimeProgressiveSheddingResult {
  readonly applied: boolean;
  readonly entries: readonly RuntimeMessageEntry[];
  readonly thinkingBlocksDropped: number;
  readonly mediaBlobsSpilled: number;
  readonly tokensSaved: number;
  readonly payload?: LocalMicrocompactBoundaryPayload;
}

/**
 * Runs deterministic two-stage progressive context shedding (`shedContextBeforeCompaction`) before
 * heavy auto-compaction triggers. Commits copy-on-write updates ONLY when shedding brings context
 * strictly below `thresholdTokens` (and saves at least `minTokenSavings`), so heavy compaction
 * still receives intact history when shedding alone cannot avoid it.
 */
export function shedRuntimeEntriesBeforeAutoCompact(input: {
  readonly entries: readonly RuntimeMessageEntry[];
  readonly messages: readonly ModelInputMessage[];
  readonly sourceEntries: readonly (RuntimeMessageEntry | undefined)[];
  readonly currentTokenCount: number;
  readonly thresholdTokens: number;
  readonly latestRealUserMessageIndex?: number;
  readonly minTokenSavings?: number;
}): RuntimeProgressiveSheddingResult {
  const targetMaxTokens = Math.max(0, Math.floor(input.thresholdTokens) - 1);
  const minSavings = input.minTokenSavings ?? DEFAULT_MICROCOMPACT_MIN_TOKEN_SAVINGS;
  const shed = planAndApplyProgressiveShedding({
    messages: input.messages,
    maxTokens: targetMaxTokens,
    currentTokenCount: input.currentTokenCount,
    latestRealUserMessageIndex: input.latestRealUserMessageIndex,
  });
  if (shed.messagesTouched === 0 || shed.stillExceedsBudget || shed.tokensSaved < minSavings) {
    return {
      applied: false,
      entries: input.entries,
      thinkingBlocksDropped: 0,
      mediaBlobsSpilled: 0,
      tokensSaved: 0,
    };
  }

  const updatedByEntry = new Map<
    RuntimeMessageEntry,
    { readonly content: ModelMessageContent; readonly savedTokens: number }
  >();
  for (const msgIndex of shed.shedMessageIndices) {
    const sourceEntry = input.sourceEntries[msgIndex];
    const before = input.messages[msgIndex];
    const after = shed.messages[msgIndex];
    if (!sourceEntry || isRuntimeAttachmentEntry(sourceEntry) || !before || !after) continue;
    const textDelta = Math.max(0, estimateMessageTokens([before]) - estimateMessageTokens([after]));
    const mediaDelta = shed.mediaTokensSavedByMessageIndex.get(msgIndex) ?? 0;
    updatedByEntry.set(sourceEntry, {
      content: cloneModelMessageContent(after.content),
      savedTokens: textDelta + mediaDelta,
    });
  }
  if (updatedByEntry.size === 0) {
    return {
      applied: false,
      entries: input.entries,
      thinkingBlocksDropped: 0,
      mediaBlobsSpilled: 0,
      tokensSaved: 0,
    };
  }

  const entries = [...input.entries];
  let cumulativeSavedTokens = 0;

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (isRuntimeAttachmentEntry(entry)) continue;
    const update = updatedByEntry.get(entry);
    if (update) {
      const adjustedTokens =
        entry.tokens && cumulativeSavedTokens > 0
          ? reduceRuntimeTokenUsageAfterMicrocompact(entry.tokens, cumulativeSavedTokens)
          : entry.tokens;
      entries[index] = {
        ...entry,
        message: { ...entry.message, content: update.content },
        ...(adjustedTokens ? { tokens: adjustedTokens } : {}),
      };
      cumulativeSavedTokens += update.savedTokens;
      continue;
    }
    if (entry.message.role === "assistant" && entry.tokens && cumulativeSavedTokens > 0) {
      entries[index] = {
        ...entry,
        tokens: reduceRuntimeTokenUsageAfterMicrocompact(entry.tokens, cumulativeSavedTokens),
      };
    }
  }

  return {
    applied: true,
    entries,
    thinkingBlocksDropped: shed.thinkingBlocksDropped,
    mediaBlobsSpilled: shed.mediaBlobsSpilled,
    tokensSaved: shed.tokensSaved,
    payload: {
      clearedMessageCount: updatedByEntry.size,
      clearedToolCallIds: [],
      keptToolCallIds: [],
      postMicrocompactTokenCount: shed.postTokenCount,
      preMicrocompactTokenCount: shed.preTokenCount,
      strategy: MicrocompactStrategy.LocalToolResultClear,
      tokensSaved: shed.tokensSaved,
      trigger: MicrocompactTrigger.TokenPressure,
    },
  };
}
