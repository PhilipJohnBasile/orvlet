// Provider-usage token counts for compaction decisions: the latest committed assistant usage plus
// an estimate of what was added after it (specs/model-context-compaction.md).

import { estimateMessageTokens } from "../deps.js";
import type { AutoCompactTokenOverride } from "../deps.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import type { RunModelTextRequestOptions } from "../types.js";
import { findLatestCommittedAssistantUsage } from "./turn-model-step-usage.js";

export function buildProviderUsageTokenOverride(
  messages: RunModelTextRequestOptions["messages"],
  sourceEntries: readonly (RuntimeMessageEntry | undefined)[],
): AutoCompactTokenOverride | undefined {
  const latestUsage = findLatestCommittedAssistantUsage(sourceEntries);
  if (!latestUsage || latestUsage.messageIndex >= messages.length) {
    return undefined;
  }

  const { baseline, messageIndex } = latestUsage;
  const incrementalStartIndex =
    baseline.contextUsageTokens === undefined ? messageIndex : messageIndex + 1;
  const incrementalTokenCount = estimateMessageTokens(messages.slice(incrementalStartIndex));
  // usage has already been submitted as assistant; the reverse scan can naturally proceed with history replacement,
  // No longer depend on the absolute message cursor that may fail. If the output exists, it has already been unified by history.
  // and the provider input only covered the previous assistant request; the assistant keeps growing locally.
  const providerBaseTokenCount = baseline.contextUsageTokens ?? baseline.inputTokens;
  return {
    baseTokenCount: providerBaseTokenCount,
    cacheReadTokens: baseline.cacheReadTokens,
    cacheWriteTokens: baseline.cacheWriteTokens,
    contextUsageTokenCount: baseline.contextUsageTokens,
    incrementalTokenCount,
    outputTokens: baseline.outputTokens,
    source: "provider_usage",
    tokenCount: providerBaseTokenCount + incrementalTokenCount,
  };
}

export function estimateCurrentModelInputTokens(
  messages: RunModelTextRequestOptions["messages"],
  sourceEntries: readonly (RuntimeMessageEntry | undefined)[] = [],
): number {
  return (
    buildProviderUsageTokenOverride(messages, sourceEntries)?.tokenCount ??
    estimateMessageTokens(messages)
  );
}
