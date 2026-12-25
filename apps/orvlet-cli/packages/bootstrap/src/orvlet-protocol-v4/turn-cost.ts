// Pure fold of main-session model_complete costs into the turn header
// (specs/model-cost-and-budgets.md "Showing cost"). Display only; nothing leaves the machine.
import type { ModelCompletePayload } from "@orvlet/contracts";
import type { TurnCost } from "@orvlet/shared/orvlet-protocol-v4";

/** Returns the previous value unchanged for events written before costs were recorded. */
export function accumulateTurnCost(
  previous: TurnCost | undefined,
  payload: Pick<ModelCompletePayload, "cost" | "usage">,
): TurnCost | undefined {
  if (!payload.cost) return previous;
  const costUsd = payload.cost.costUsd;
  const next: TurnCost = { unpricedTokens: previous?.unpricedTokens ?? 0 };
  if (typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0) {
    next.costUsd = (previous?.costUsd ?? 0) + costUsd;
  } else {
    if (previous?.costUsd !== undefined) next.costUsd = previous.costUsd;
    next.unpricedTokens += requestTokens(payload.usage);
  }
  return next;
}

function requestTokens(usage: ModelCompletePayload["usage"] | undefined): number {
  const value = (usage ?? {}) as {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
  const input =
    count(value.inputTokens) ?? (count(value.cacheReadTokens) ?? 0) + (count(value.cacheWriteTokens) ?? 0);
  return input + (count(value.outputTokens) ?? 0);
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}
