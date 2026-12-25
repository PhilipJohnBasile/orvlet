import {
  DEFAULT_ORVLET_MODEL_CONTEXT_BUDGET_STRATEGY as DEFAULT_BUDGET_STRATEGY,
  DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT,
  normalizeAutoCompactThresholdPercent,
} from "@orvlet/shared";
import type { CompactModelMessage } from "./manual.js";
import { estimateMessageTokens, hasEnoughMessagesToCompact } from "./manual.js";
import type { LocalMicrocompactPolicyConfig } from "./microcompact.js";

export const DEFAULT_COMPACT_CONTEXT_WINDOW = 200_000;
// Keep the fallback aligned with the normal model request output budget.
export const DEFAULT_AUTOCOMPACT_OUTPUT_RESERVE_TOKENS = 32_000;
export const PREFLIGHT_AUTOCOMPACT_OUTPUT_RESERVE_TOKENS = 21_000;
export const AUTOCOMPACT_OUTPUT_RESERVE_CONTEXT_WINDOW_RATIO = 0.08;
export const AUTOCOMPACT_REASONING_HEADROOM_TOKENS = 4_000;
const MAX_OUTPUT_RESERVE_CONTEXT_FRACTION = 1 / 4;
const MAX_BUFFER_CONTEXT_FRACTION = 1 / 8;
const SMALL_WINDOW_RESERVE_CEILING = 32_768;
export const MAX_OUTPUT_TOKENS_FOR_SUMMARY = 20_000;
export const AUTOCOMPACT_BUFFER_TOKENS = 13_000;
export const DEFAULT_AUTOCOMPACT_THRESHOLD_PERCENT = DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT;
export const MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3;
export const DEFAULT_AUTOCOMPACT_MAX_TOOL_IMAGES = 20;

export interface AutoCompactPolicyConfig {
  enabled?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  modelContextBudgetStrategy?: "legacy" | "preflight-v1";
  summaryReserveTokens?: number;
  /** True when the compacting model has reasoning/thinking enabled (adds headroom on >32K windows). */
  reasoningActive?: boolean;
  /** Explicit reasoning headroom tokens to add on >32K windows (still capped by maxOutputTokens and 1/4 window). */
  reasoningHeadroomTokens?: number;
  bufferTokens?: number;
  thresholdPercentOverride?: number;
  /**
   * A fixed threshold in tokens (a custom agent's `autoCompact: 40000`, specs/agent-profiles.md).
   * Wins over the percentage and is capped at the safe input budget.
   */
  thresholdTokensOverride?: number;
  /** What happens at the threshold (specs/model-context-compaction.md, "Compaction strategy"). */
  strategy?: import("@orvlet/shared").AutoCompactStrategy;
  /** Tokens for the text of files attached to one message (specs/model-context-compaction.md). */
  attachmentTokenBudget?: number;
  /** Characters of earlier conversation handed to a newly selected AI (specs/multi-ai-chat.md); clamped on use. */
  handoffMaxChars?: number;
  maxConsecutiveFailures?: number;
  /** Maximum active tool/user images before screenshot-overflow compaction triggers (default 20). */
  maxToolImages?: number;
  microcompact?: LocalMicrocompactPolicyConfig;
}

export type AutoCompactTokenSource = "estimate" | "provider_usage";

export interface AutoCompactTokenOverride {
  baseTokenCount?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  contextUsageTokenCount?: number;
  incrementalTokenCount?: number;
  outputTokens?: number;
  source: Extract<AutoCompactTokenSource, "provider_usage">;
  tokenCount: number;
}

export interface AutoCompactDecision {
  shouldCompact: boolean;
  tokenCount: number;
  tokenSource: AutoCompactTokenSource;
  estimatedTokenCount: number;
  providerCacheReadTokens?: number;
  providerCacheWriteTokens?: number;
  providerBaseTokenCount?: number;
  providerContextUsageTokenCount?: number;
  providerIncrementalTokenCount?: number;
  providerOutputTokens?: number;
  threshold: number;
  contextWindow: number;
  effectiveContextWindow: number;
  maxOutputTokens?: number;
  modelContextBudgetStrategy: "legacy" | "preflight-v1";
  outputReserveTokens: number;
  thresholdPercent: number;
  activeToolImageCount?: number;
  reason:
    | "disabled"
    | "not_enough_messages"
    | "circuit_breaker"
    | "recently_compacted"
    | "below_threshold"
    | "above_threshold"
    | "image_overflow";
}

export function getEffectiveContextWindowSize(config: AutoCompactPolicyConfig = {}): number {
  const contextWindow = getContextWindow(config);
  return contextWindow - getAutoCompactOutputReserveTokens(config);
}

export function getAutoCompactOutputReserveTokens(config: AutoCompactPolicyConfig = {}): number {
  const maxOutputTokens = positiveInt(config.maxOutputTokens);
  const contextWindow = getContextWindow(config);
  const smallWindowCap = Math.floor(contextWindow * MAX_OUTPUT_RESERVE_CONTEXT_FRACTION);
  // Small local models (<= 16K / <= 32K) share their window between input and output, so the
  // reserve stays strictly bounded by 1/4 of contextWindow. Large windows (> 262.5K) scale at 8%
  // of contextWindow (plus optional reasoning headroom above 32K) so long summaries and thinking
  // traces are not truncated at 20K/21K, while 128K/200K/256K defaults remain exactly 21,000.
  const windowReserve = Math.max(
    PREFLIGHT_AUTOCOMPACT_OUTPUT_RESERVE_TOKENS,
    Math.floor(contextWindow * AUTOCOMPACT_OUTPUT_RESERVE_CONTEXT_WINDOW_RATIO),
  );
  const configuredFloor = positiveInt(config.summaryReserveTokens) ?? 0;
  const reasoningHeadroom =
    contextWindow > SMALL_WINDOW_RESERVE_CEILING
      ? (positiveInt(config.reasoningHeadroomTokens) ??
          (config.reasoningActive ? AUTOCOMPACT_REASONING_HEADROOM_TOKENS : 0))
      : 0;
  const desiredReserve = Math.max(windowReserve, configuredFloor) + reasoningHeadroom;
  return Math.min(
    maxOutputTokens ?? DEFAULT_AUTOCOMPACT_OUTPUT_RESERVE_TOKENS,
    desiredReserve,
    smallWindowCap,
  );
}

export function getAutoCompactThreshold(config: AutoCompactPolicyConfig = {}): number {
  const effectiveContextWindow = getEffectiveContextWindowSize(config);
  const buffer = Math.min(
    positiveInt(config.bufferTokens) ?? AUTOCOMPACT_BUFFER_TOKENS,
    Math.floor(getContextWindow(config) * MAX_BUFFER_CONTEXT_FRACTION),
  );
  const safeBudget = effectiveContextWindow - buffer;
  const fixedTokens = positiveInt(config.thresholdTokensOverride);
  if (fixedTokens) return Math.max(1, Math.min(fixedTokens, safeBudget));
  const percent = normalizeAutoCompactThresholdPercent(config.thresholdPercentOverride);
  return Math.max(1, Math.floor((safeBudget * percent) / 100));
}

/** Tokens of recent history kept after compaction: half the trigger leaves room for the summary and overhead. */
export function getCompactKeptTailBudget(threshold: number): number {
  return Math.max(0, Math.floor(threshold / 2));
}

/** New content needed after a compaction before another one may run. */
export function getAutoCompactMinGrowthTokens(threshold: number): number {
  return Math.max(1, Math.floor(threshold / 4));
}

export function shouldAutoCompact(input: {
  messages: readonly CompactModelMessage[];
  config?: AutoCompactPolicyConfig;
  consecutiveFailures?: number;
  tokenOverride?: AutoCompactTokenOverride;
  /** Size after the last automatic compaction; the guard needs growth beyond it (specs/compaction-small-window.md). */
  lastCompactPostTokens?: number;
}): AutoCompactDecision {
  const config = input.config ?? {};
  const contextWindow = getContextWindow(config);
  const effectiveContextWindow = getEffectiveContextWindowSize(config);
  const outputReserveTokens = getAutoCompactOutputReserveTokens(config);
  const threshold = getAutoCompactThreshold(config);
  const thresholdPercent = normalizeAutoCompactThresholdPercent(config.thresholdPercentOverride);
  const estimatedTokenCount = estimateMessageTokens(input.messages);
  const activeToolImageCount = countActiveToolImages(input.messages);
  const maxToolImages = positiveInt(config.maxToolImages) ?? DEFAULT_AUTOCOMPACT_MAX_TOOL_IMAGES;
  const tokenCount = input.tokenOverride?.tokenCount ?? estimatedTokenCount;
  const tokenSource = input.tokenOverride?.source ?? "estimate";
  const common = {
    activeToolImageCount,
    contextWindow,
    effectiveContextWindow,
    estimatedTokenCount,
    providerCacheReadTokens: input.tokenOverride?.cacheReadTokens,
    providerCacheWriteTokens: input.tokenOverride?.cacheWriteTokens,
    maxOutputTokens: positiveInt(config.maxOutputTokens),
    modelContextBudgetStrategy: DEFAULT_BUDGET_STRATEGY,
    outputReserveTokens,
    providerBaseTokenCount: input.tokenOverride?.baseTokenCount,
    providerContextUsageTokenCount: input.tokenOverride?.contextUsageTokenCount,
    providerIncrementalTokenCount: input.tokenOverride?.incrementalTokenCount,
    providerOutputTokens: input.tokenOverride?.outputTokens,
    threshold,
    thresholdPercent,
    tokenCount,
    tokenSource,
  } satisfies Omit<AutoCompactDecision, "reason" | "shouldCompact">;

  if (config.enabled === false) {
    return { ...common, shouldCompact: false, reason: "disabled" };
  }

  if (!hasEnoughMessagesToCompact(input.messages)) {
    return {
      ...common,
      shouldCompact: false,
      reason: "not_enough_messages",
    };
  }

  const maxFailures =
    positiveInt(config.maxConsecutiveFailures) ?? MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES;
  if ((input.consecutiveFailures ?? 0) >= maxFailures) {
    return {
      ...common,
      shouldCompact: false,
      reason: "circuit_breaker",
    };
  }

  if (maxToolImages > 0 && activeToolImageCount > maxToolImages) {
    return { ...common, shouldCompact: true, reason: "image_overflow" };
  }

  if (tokenCount < threshold) {
    return {
      ...common,
      shouldCompact: false,
      reason: "below_threshold",
    };
  }

  if (
    input.lastCompactPostTokens !== undefined &&
    tokenCount < input.lastCompactPostTokens + getAutoCompactMinGrowthTokens(threshold)
  ) {
    return { ...common, shouldCompact: false, reason: "recently_compacted" };
  }

  return { ...common, shouldCompact: true, reason: "above_threshold" };
}

/**
 * A custom agent's run: its own threshold replaces the global one (a percentage replaces the
 * percentage; tokens fix the threshold), everything else stays the parent's policy.
 */
export function applyAgentAutoCompactThreshold(
  config: AutoCompactPolicyConfig | undefined,
  threshold: import("@orvlet/shared").AgentAutoCompactThreshold | undefined,
): AutoCompactPolicyConfig | undefined {
  if (!threshold) return config;
  const { thresholdPercentOverride: _percent, thresholdTokensOverride: _tokens, ...rest } = config ?? {};
  return threshold.kind === "percent"
    ? { ...rest, thresholdPercentOverride: threshold.value }
    : { ...rest, thresholdTokensOverride: threshold.value };
}

/** Counts image blocks across active conversation history (tool results and user attachments). */
export function countActiveToolImages(messages: readonly CompactModelMessage[]): number {
  let count = 0;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block && typeof block === "object" && "type" in block && block.type === "image") {
        count += 1;
      }
    }
  }
  return count;
}

function getContextWindow(config: AutoCompactPolicyConfig): number {
  return positiveInt(config.contextWindow) || DEFAULT_COMPACT_CONTEXT_WINDOW;
}

function positiveInt(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}
