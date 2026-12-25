// Cost of this TUI session's model requests (specs/tui.md, "Status line"), summed from the
// `model_complete` events of the main session since the screen opened or resumed. Each event counts
// once (both the per-turn and the persistent event sinks see it). Pure.
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { formatCostUsd } from "@orvlet/shared/model-cost";

export interface TuiSessionCost {
  costUsd?: number;
  /** Requests whose model had no price. */
  unpricedRequests: number;
  seenEventIds: ReadonlySet<string>;
}

export const EMPTY_TUI_SESSION_COST: TuiSessionCost = { unpricedRequests: 0, seenEventIds: new Set() };
const MAX_REMEMBERED_EVENT_IDS = 2_048;

export function accumulateTuiSessionCost(
  current: TuiSessionCost,
  event: SessionEvent,
  mainSessionId: string | undefined,
): TuiSessionCost {
  if (event.type !== SessionEventType.ModelComplete) return current;
  if (mainSessionId && typeof event.sessionId === "string" && event.sessionId !== mainSessionId) return current;
  const id = String(event.id);
  if (current.seenEventIds.has(id)) return current;
  const seen = new Set(current.seenEventIds);
  seen.add(id);
  if (seen.size > MAX_REMEMBERED_EVENT_IDS) seen.delete(seen.values().next().value as string);
  const payload = (event.payload ?? {}) as { cost?: { costUsd?: unknown } };
  const cost = payload.cost?.costUsd;
  if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
    return { ...current, costUsd: (current.costUsd ?? 0) + cost, seenEventIds: seen };
  }
  return { ...current, unpricedRequests: current.unpricedRequests + 1, seenEventIds: seen };
}

/** `—` when no request had a price; `≥ $x` when some requests had none. */
export function formatTuiSessionCost(cost: TuiSessionCost): string {
  return formatCostUsd(cost.costUsd, { partial: cost.costUsd !== undefined && cost.unpricedRequests > 0 });
}
