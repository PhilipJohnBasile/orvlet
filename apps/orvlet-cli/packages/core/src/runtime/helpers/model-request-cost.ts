import type { Model, ModelRequestCost, ModelUsage } from "@orvlet/contracts";
import { computeUsageCostUsd } from "@orvlet/shared/model-cost";

function count(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * Prices one model request with the serving model's user-entered price
 * (specs/model-cost-and-budgets.md). `inputTokens` already includes cached prompt tokens; a usage
 * without it falls back to the cache counts, as the usage summary does.
 */
export function modelRequestCostUsd(
  model: Pick<Model, "properties">,
  usage: ModelUsage | undefined,
): number | undefined {
  if (!usage) return undefined;
  const cacheReadTokens = count(usage.cacheReadTokens);
  const inputTokens =
    usage.inputTokens !== undefined
      ? count(usage.inputTokens)
      : cacheReadTokens + count(usage.cacheWriteTokens);
  // A request that reported no tokens has an unknown cost, never $0: a priced model that omits
  // usage must not look free to cost budgets.
  if (inputTokens === 0 && count(usage.outputTokens) === 0) return undefined;
  return computeUsageCostUsd(
    {
      inputTokens,
      outputTokens: count(usage.outputTokens),
      cachedInputTokens: cacheReadTokens,
      cacheWriteInputTokens: count(usage.cacheWriteTokens),
    },
    model.properties.price,
  );
}

/** The `cost` field of a request's `model_complete` event. */
export function modelRequestCost(
  model: Pick<Model, "properties" | "providerId" | "modelId">,
  usage: ModelUsage | undefined,
): ModelRequestCost {
  const costUsd = modelRequestCostUsd(model, usage);
  return {
    providerId: String(model.providerId),
    modelId: String(model.modelId),
    ...(costUsd === undefined ? {} : { costUsd }),
  };
}
