import type { ModelPriceData } from "./model-config.js";

/**
 * Cost math for user-entered model prices (specs/model-cost-and-budgets.md). Pure functions only:
 * prices come from the user's own provider configuration and nothing here fetches or guesses one.
 */

const TOKENS_PER_MILLION = 1_000_000;

/** Token counts of one or more model requests. `inputTokens` includes cached prompt tokens. */
export interface CostTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Prompt tokens the server read from its cache; part of `inputTokens`. */
  readonly cachedInputTokens?: number;
  /** Prompt tokens written to the provider's cache; part of `inputTokens` (row 3118). */
  readonly cacheWriteInputTokens?: number;
}

/** True when the price has at least one field; a price with no field means "no price". */
export function hasModelPrice(price: ModelPriceData | null | undefined): price is ModelPriceData {
  if (!price) return false;
  return (
    price.inputPerMillion !== undefined ||
    price.outputPerMillion !== undefined ||
    price.cachedInputPerMillion !== undefined ||
    price.cacheWritePerMillion !== undefined
  );
}

function count(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * The cost in US dollars of the usage at the price, or `undefined` when the model has no price.
 * Cached prompt tokens use the cache-read price and cache-write tokens the cache-write price, each the
 * input price when none is set. A price
 * field left empty costs nothing for its tokens.
 */
export function computeUsageCostUsd(
  usage: CostTokenUsage,
  price: ModelPriceData | null | undefined,
): number | undefined {
  if (!hasModelPrice(price)) return undefined;
  const inputTokens = count(usage.inputTokens);
  const cachedTokens = Math.min(count(usage.cachedInputTokens), inputTokens);
  const writeTokens = Math.min(count(usage.cacheWriteInputTokens), inputTokens - cachedTokens);
  const uncachedTokens = inputTokens - cachedTokens - writeTokens;
  const inputPrice = price.inputPerMillion ?? 0;
  const cachedPrice = price.cachedInputPerMillion ?? inputPrice;
  const writePrice = price.cacheWritePerMillion ?? inputPrice;
  const outputPrice = price.outputPerMillion ?? 0;
  return (
    (uncachedTokens * inputPrice +
      cachedTokens * cachedPrice +
      writeTokens * writePrice +
      count(usage.outputTokens) * outputPrice) /
    TOKENS_PER_MILLION
  );
}

/** Usage of one model, as recorded (tokens) and priced (cost) when the model has a price. */
export interface ModelCostEntry extends CostTokenUsage {
  readonly providerId?: string;
  readonly modelId: string;
  readonly requestCount?: number;
  readonly price?: ModelPriceData | null;
}

export interface ModelCostLine {
  readonly providerId?: string;
  readonly modelId: string;
  readonly requestCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly totalTokens: number;
  /** Undefined when none of the model's requests had a price. */
  readonly costUsd: number | undefined;
  /** Tokens of the model's requests that had no price (a model can be priced for some requests only). */
  readonly unpricedTokens: number;
}

export interface CostSummary {
  readonly lines: readonly ModelCostLine[];
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly totalTokens: number;
  /** Sum over priced models; undefined when no model with tokens has a price. */
  readonly costUsd: number | undefined;
  /** Tokens used by models without a price; when positive, `costUsd` is a lower bound. */
  readonly unpricedTokens: number;
}

function lineKey(entry: { providerId?: string; modelId: string }): string {
  return `${entry.providerId ?? ""}\u0000${entry.modelId}`;
}

/** Groups entries by provider and model and prices each group (mixed-model tasks). */
export function summarizeModelCosts(entries: readonly ModelCostEntry[]): CostSummary {
  const grouped = new Map<string, ModelCostLine>();
  for (const entry of entries) {
    const inputTokens = count(entry.inputTokens);
    const outputTokens = count(entry.outputTokens);
    const cachedInputTokens = Math.min(count(entry.cachedInputTokens), inputTokens);
    const cost = computeUsageCostUsd({ inputTokens, outputTokens, cachedInputTokens }, entry.price);
    const key = lineKey(entry);
    const previous = grouped.get(key);
    grouped.set(key, {
      ...(entry.providerId === undefined ? {} : { providerId: entry.providerId }),
      modelId: entry.modelId,
      requestCount: (previous?.requestCount ?? 0) + count(entry.requestCount ?? 1),
      inputTokens: (previous?.inputTokens ?? 0) + inputTokens,
      outputTokens: (previous?.outputTokens ?? 0) + outputTokens,
      cachedInputTokens: (previous?.cachedInputTokens ?? 0) + cachedInputTokens,
      totalTokens: (previous?.totalTokens ?? 0) + inputTokens + outputTokens,
      unpricedTokens: (previous?.unpricedTokens ?? 0) + (cost === undefined ? inputTokens + outputTokens : 0),
      costUsd:
        cost === undefined
          ? previous?.costUsd
          : previous?.costUsd === undefined
            ? cost
            : previous.costUsd + cost,
    });
  }
  const lines = [...grouped.values()];
  let costUsd: number | undefined;
  let unpricedTokens = 0;
  for (const line of lines) {
    unpricedTokens += line.unpricedTokens;
    if (line.costUsd !== undefined) costUsd = (costUsd ?? 0) + line.costUsd;
  }
  return {
    lines,
    inputTokens: lines.reduce((sum, line) => sum + line.inputTokens, 0),
    outputTokens: lines.reduce((sum, line) => sum + line.outputTokens, 0),
    cachedInputTokens: lines.reduce((sum, line) => sum + line.cachedInputTokens, 0),
    totalTokens: lines.reduce((sum, line) => sum + line.totalTokens, 0),
    costUsd,
    unpricedTokens,
  };
}

/** One model's usage as recorded by the runtime, with the cost it priced at request time. */
export interface RecordedModelCost {
  readonly providerId?: string;
  readonly modelId: string;
  readonly requestCount: number;
  /** Prompt tokens of every request, including cached ones. */
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly outputTokens: number;
  /** Null or undefined when none of the model's requests had a price. */
  readonly costUsd?: number | null;
  /** Tokens of the model's requests that had no price. */
  readonly unpricedTokens: number;
}

/** Totals over recorded per-model usage (task, project and statistics views). */
export function summarizeRecordedCosts(
  rows: readonly RecordedModelCost[],
): Omit<CostSummary, "lines"> & { readonly requestCount: number } {
  let costUsd: number | undefined;
  let unpricedTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let requestCount = 0;
  for (const row of rows) {
    if (typeof row.costUsd === "number" && Number.isFinite(row.costUsd)) {
      costUsd = (costUsd ?? 0) + row.costUsd;
    }
    unpricedTokens += count(row.unpricedTokens);
    inputTokens += count(row.inputTokens);
    outputTokens += count(row.outputTokens);
    cachedInputTokens += Math.min(count(row.cacheReadTokens), count(row.inputTokens));
    requestCount += count(row.requestCount);
  }
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    totalTokens: inputTokens + outputTokens,
    costUsd,
    unpricedTokens,
    requestCount,
  };
}

/** One agent row of a task's usage: the task's own session (depth 0) or a subagent or workflow actor. */
export interface RecordedAgentCost {
  readonly depth: number;
  readonly requestCount: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly outputTokens: number;
  readonly costUsd?: number | null;
  readonly unpricedTokens: number;
}

/**
 * The task's total including its subagents and workflow actors (specs/model-cost-and-budgets.md,
 * "Showing cost"): the per-model usage of the task's own session plus every child row of the per-agent
 * ledger. Hosts that report no per-agent rows give the task's own session only. `subagentRequestCount`
 * is 0 then.
 */
export function summarizeTaskTotalCosts(usage: {
  readonly models?: readonly RecordedModelCost[] | undefined;
  readonly agents?: readonly RecordedAgentCost[] | undefined;
}): (Omit<CostSummary, "lines"> & { readonly requestCount: number; readonly subagentRequestCount: number }) | null {
  if (!usage.models) return null;
  const own = summarizeRecordedCosts(usage.models);
  const children = (usage.agents ?? []).filter((agent) => agent.depth >= 1);
  if (children.length === 0) return { ...own, subagentRequestCount: 0 };
  const childTotals = summarizeRecordedCosts(
    children.map((agent) => ({ modelId: "", ...agent })),
  );
  const costUsd =
    own.costUsd === undefined && childTotals.costUsd === undefined
      ? undefined
      : (own.costUsd ?? 0) + (childTotals.costUsd ?? 0);
  return {
    inputTokens: own.inputTokens + childTotals.inputTokens,
    outputTokens: own.outputTokens + childTotals.outputTokens,
    cachedInputTokens: own.cachedInputTokens + childTotals.cachedInputTokens,
    totalTokens: own.totalTokens + childTotals.totalTokens,
    costUsd,
    unpricedTokens: own.unpricedTokens + childTotals.unpricedTokens,
    requestCount: own.requestCount + childTotals.requestCount,
    subagentRequestCount: childTotals.requestCount,
  };
}

/** Placeholder shown for a cost that cannot be computed because no model has a price. */
export const NO_COST_TEXT = "—";

/**
 * Formats a cost in US dollars: `—` when unknown, `≥ $x` when some tokens came from a model
 * without a price, and up to four decimals below $100 so small costs stay visible.
 */
export function formatCostUsd(
  costUsd: number | undefined,
  options: { readonly partial?: boolean } = {},
): string {
  if (costUsd === undefined || !Number.isFinite(costUsd)) return NO_COST_TEXT;
  const maximumFractionDigits = costUsd === 0 || costUsd >= 100 ? 2 : 4;
  const text = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits,
  }).format(costUsd);
  return options.partial ? `≥ ${text}` : text;
}

/** Formats a summary's total cost, marking it as a lower bound when some models have no price. */
export function formatCostSummary(summary: Pick<CostSummary, "costUsd" | "unpricedTokens">): string {
  return formatCostUsd(summary.costUsd, {
    partial: summary.costUsd !== undefined && summary.unpricedTokens > 0,
  });
}

/** A run budget: stop once either limit is reached. Both are optional. */
export interface RunBudget {
  readonly tokenBudget?: number;
  readonly costBudgetUsd?: number;
}

export type RunBudgetExceeded =
  | { readonly kind: "tokens"; readonly used: number; readonly limit: number }
  | { readonly kind: "cost"; readonly used: number; readonly limit: number };

/**
 * Returns which limit the usage reached, or undefined. A cost budget only counts priced usage;
 * tokens of models without a price never count toward it.
 */
export function evaluateRunBudget(
  budget: RunBudget | null | undefined,
  usage: { readonly totalTokens: number; readonly costUsd: number | undefined },
): RunBudgetExceeded | undefined {
  if (!budget) return undefined;
  if (
    budget.tokenBudget !== undefined &&
    budget.tokenBudget > 0 &&
    usage.totalTokens >= budget.tokenBudget
  ) {
    return { kind: "tokens", used: usage.totalTokens, limit: budget.tokenBudget };
  }
  if (
    budget.costBudgetUsd !== undefined &&
    budget.costBudgetUsd > 0 &&
    usage.costUsd !== undefined &&
    usage.costUsd >= budget.costBudgetUsd
  ) {
    return { kind: "cost", used: usage.costUsd, limit: budget.costBudgetUsd };
  }
  return undefined;
}

/** The message shown when a run stops at its budget. */
export function formatRunBudgetExceededMessage(exceeded: RunBudgetExceeded): string {
  if (exceeded.kind === "tokens") {
    const format = new Intl.NumberFormat("en-US");
    return `Stopped: token budget reached (${format.format(exceeded.used)} of ${format.format(exceeded.limit)} tokens).`;
  }
  return `Stopped: cost budget reached (${formatCostUsd(exceeded.used)} of ${formatCostUsd(exceeded.limit)}).`;
}

export const GOAL_BUDGET_USAGE = "Usage: /goal [--tokens 200k] [--cost 2.50] <objective>";

export type GoalBudgetFlagsResult =
  | {
      readonly ok: true;
      readonly objective: string;
      readonly tokenBudget?: number;
      readonly costBudgetUsd?: number;
    }
  | { readonly ok: false; readonly message: string };

/** Parses a token amount such as `200000`, `200k` or `1.5m`; undefined when invalid or not positive. */
export function parseTokenAmount(text: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([km])?$/i.exec(text.replace(/[,_]/g, ""));
  if (!match) return undefined;
  const multiplier =
    match[2]?.toLowerCase() === "m" ? 1_000_000 : match[2]?.toLowerCase() === "k" ? 1_000 : 1;
  const value = Math.round(Number(match[1]) * multiplier);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Parses a US dollar amount such as `2.50` or `$2.50`; undefined when invalid or not positive. */
export function parseUsdAmount(text: string): number | undefined {
  const match = /^\$?(\d+(?:\.\d+)?|\.\d+)$/.exec(text.replace(/,/g, ""));
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 && value <= 1_000_000 ? value : undefined;
}

/**
 * Reads leading budget flags of a goal (specs/model-cost-and-budgets.md "Goal budget"):
 * `--tokens 200k` (k and m suffixes) and `--cost 2.50` (US dollars, `$` optional), each also as
 * `--flag=value`. Text without leading flags is returned unchanged as the objective.
 */
export function parseGoalBudgetFlags(text: string): GoalBudgetFlagsResult {
  let rest = text.trim();
  let tokenBudget: number | undefined;
  let costBudgetUsd: number | undefined;
  for (;;) {
    const match = /^--(tokens|cost)(?:=(\S+)|\s+(\S+))?(?:\s+|$)/i.exec(rest);
    if (!match) break;
    const flag = match[1]!.toLowerCase();
    const value = match[2] ?? match[3];
    if (value === undefined) return { ok: false, message: GOAL_BUDGET_USAGE };
    if (flag === "tokens") {
      tokenBudget = parseTokenAmount(value);
      if (tokenBudget === undefined) {
        return { ok: false, message: `Invalid token budget "${value}". ${GOAL_BUDGET_USAGE}` };
      }
    } else {
      costBudgetUsd = parseUsdAmount(value);
      if (costBudgetUsd === undefined) {
        return { ok: false, message: `Invalid cost budget "${value}". ${GOAL_BUDGET_USAGE}` };
      }
    }
    rest = rest.slice(match[0].length).trimStart();
  }
  if (!rest) return { ok: false, message: GOAL_BUDGET_USAGE };
  return {
    ok: true,
    objective: rest,
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
    ...(costBudgetUsd === undefined ? {} : { costBudgetUsd }),
  };
}
