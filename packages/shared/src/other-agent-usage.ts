/**
 * Usage read from other coding agents' local session histories (row 3117; specs/other-agent-usage.md).
 * Types and pure helpers; the files are read by `other-agent-usage-node.ts`.
 */
import { computeUsageCostUsd } from "./model-cost.js";

export const OTHER_AGENTS = ["claude-code", "codex", "opencode", "pi"] as const;
export type OtherAgentId = (typeof OTHER_AGENTS)[number];

export const OTHER_AGENT_LABELS: Record<OtherAgentId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  pi: "Pi",
};

/** Tokens of one agent and model. `inputTokens` includes the cache read and write tokens. */
export interface OtherAgentModelUsage {
  agent: OtherAgentId;
  providerId?: string;
  modelId: string;
  requestCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Cost the agent itself recorded, when its history carries one (OpenCode, Pi). Never invented. */
  reportedCostUsd?: number;
}

export interface OtherAgentScanSource {
  agent: OtherAgentId;
  /** Where Orvlet looked (home folder, honoring the agent's own environment variable). */
  location: string;
  found: boolean;
  /** Files or rows read. */
  filesRead: number;
  /** Plain reason when the history could not be read. */
  problem?: string;
}

export interface OtherAgentScanResult {
  scannedAt: number;
  sinceMs: number | null;
  sources: OtherAgentScanSource[];
  usage: OtherAgentModelUsage[];
}

export interface OtherAgentUsageRow extends OtherAgentModelUsage {
  /** Estimated from the user's own Orvlet price, or the agent's reported cost; undefined when neither exists. */
  costUsd?: number;
  costSource: "reported" | "estimated" | "none";
}

/** Prices the scanned usage: the agent's own recorded cost wins, then the user's price for the model id. */
export function priceOtherAgentUsage(
  usage: readonly OtherAgentModelUsage[],
  computeCost: (row: OtherAgentModelUsage) => number | undefined,
): OtherAgentUsageRow[] {
  return usage.map((row) => {
    if (row.reportedCostUsd !== undefined && row.reportedCostUsd > 0) return { ...row, costUsd: row.reportedCostUsd, costSource: "reported" as const };
    const estimated = computeCost(row);
    if (estimated !== undefined) return { ...row, costUsd: estimated, costSource: "estimated" as const };
    return { ...row, costSource: "none" as const };
  });
}

/** Share of the model's input tokens that came from its cache; undefined when it read none. */
export function otherAgentCacheHitRate(row: Pick<OtherAgentModelUsage, "inputTokens" | "cacheReadTokens">): number | undefined {
  if (row.inputTokens <= 0 || row.cacheReadTokens <= 0) return undefined;
  return Math.min(1, row.cacheReadTokens / row.inputTokens);
}

/**
 * What the cache reads saved against the user's own full input price. Undefined when there is no
 * price or no cache read: Orvlet never invents a saving. A cache write costs more, so only the read
 * side is counted.
 */
export function otherAgentCacheSavingsUsd(
  row: Pick<OtherAgentModelUsage, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">,
  price: import("./model-config.js").ModelPriceData | null | undefined,
): number | undefined {
  if (!price || row.cacheReadTokens <= 0) return undefined;
  const actual = computeUsageCostUsd(
    { inputTokens: row.inputTokens, outputTokens: row.outputTokens, cachedInputTokens: row.cacheReadTokens, cacheWriteInputTokens: row.cacheWriteTokens },
    price,
  );
  const withoutCache = computeUsageCostUsd(
    { inputTokens: row.inputTokens, outputTokens: row.outputTokens, cachedInputTokens: 0, cacheWriteInputTokens: row.cacheWriteTokens },
    price,
  );
  if (actual === undefined || withoutCache === undefined) return undefined;
  return Math.max(0, withoutCache - actual);
}
