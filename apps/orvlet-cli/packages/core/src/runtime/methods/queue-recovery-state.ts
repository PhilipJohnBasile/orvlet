// Durable facts a resumed runtime needs to restore its queue as the user left it
// (specs/session-auto-reconnect.md, row 3134). The session event store lives in memory, so the hold
// and a reorder would otherwise die with the process. The runtime stays the only queue owner: these
// entries record its state and are read once, by the resume sweep.

import type { QueuePauseReason } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";

export const SESSION_ENTRY_QUEUE_HOLD = "runtime/queue_hold";
export const SESSION_ENTRY_QUEUE_ORDER = "runtime/queue_order";

export type DurableQueueHold = { held: true; reason: QueuePauseReason } | { held: false };

type QueueRecoveryRuntime = Pick<AgentRuntimeInternal, "sessionStore" | "sessionId" | "logger">;

function parsePauseReason(value: unknown): QueuePauseReason {
  return value === "stopped" || value === "error" ? value : "manual";
}

async function saveEntry(
  runtime: QueueRecoveryRuntime,
  type: string,
  data: Record<string, unknown>,
): Promise<void> {
  const store = runtime.sessionStore;
  if (!store?.saveSessionEntry) return;
  const timestamp = Date.now();
  try {
    await store.saveSessionEntry({
      id: `${runtime.sessionId}:${type.replace("/", ":")}`,
      sessionID: runtime.sessionId,
      type,
      touchSession: false,
      time: { created: timestamp, updated: timestamp },
      data,
    });
  } catch (error) {
    // The live gate is already correct; only recovery after a later restart is affected.
    runtime.logger?.warn("Queue recovery state could not be saved", {
      event: "session_input.queue_recovery_save_failed",
      module: "core.runtime",
      entryType: type,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function persistQueueHold(
  runtime: QueueRecoveryRuntime,
  hold: DurableQueueHold,
): Promise<void> {
  await saveEntry(runtime, SESSION_ENTRY_QUEUE_HOLD, hold.held ? { held: true, reason: hold.reason } : { held: false });
}

export async function persistQueueOrder(
  runtime: QueueRecoveryRuntime,
  orderedIds: readonly string[],
): Promise<void> {
  await saveEntry(runtime, SESSION_ENTRY_QUEUE_ORDER, { orderedIds: [...orderedIds] });
}

/** The saved hold, or null when none was saved. A hold that cannot be read counts as held. */
export async function readQueueHold(runtime: QueueRecoveryRuntime): Promise<DurableQueueHold | null> {
  const store = runtime.sessionStore;
  if (!store?.sessionEntries) return null;
  try {
    const entries = await store.sessionEntries({
      sessionID: runtime.sessionId,
      type: SESSION_ENTRY_QUEUE_HOLD,
    });
    const data = entries.at(-1)?.data as { held?: unknown; reason?: unknown } | undefined;
    if (!data) return null;
    return data.held === false ? { held: false } : { held: true, reason: parsePauseReason(data.reason) };
  } catch (error) {
    runtime.logger?.warn("Queue hold could not be read; the restored queue stays held", {
      event: "session_input.queue_hold_read_failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
    return { held: true, reason: "manual" };
  }
}

export async function readQueueOrder(runtime: QueueRecoveryRuntime): Promise<string[]> {
  const store = runtime.sessionStore;
  if (!store?.sessionEntries) return [];
  try {
    const entries = await store.sessionEntries({
      sessionID: runtime.sessionId,
      type: SESSION_ENTRY_QUEUE_ORDER,
    });
    const orderedIds = (entries.at(-1)?.data as { orderedIds?: unknown } | undefined)?.orderedIds;
    return Array.isArray(orderedIds)
      ? orderedIds.filter((id): id is string => typeof id === "string")
      : [];
  } catch (error) {
    runtime.logger?.warn("Queue order could not be read; admitted order is used", {
      event: "session_input.queue_order_read_failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/**
 * The last reorder's inputs in that order, then the rest as given (admitted order): the rule the
 * live projection applies to `TurnSteerReordered`. Anything admitted after that reorder is in the rest.
 */
export function orderRestoredInputs<T extends { id: string }>(
  admittedOrder: readonly T[],
  savedOrder: readonly string[],
): T[] {
  const byId = new Map(admittedOrder.map((input) => [input.id, input]));
  const listed = new Set<string>();
  const ordered: T[] = [];
  for (const id of savedOrder) {
    const input = byId.get(id);
    if (!input || listed.has(id)) continue;
    listed.add(id);
    ordered.push(input);
  }
  return [...ordered, ...admittedOrder.filter((input) => !listed.has(input.id))];
}

/**
 * Why a restored queue must be held, or null for a reconnect inside the running application. A saved
 * hold always wins. Otherwise every restored input must carry the current, known run id; anything
 * else is an application restart or an unknown boundary, and both fail closed.
 */
export function restoredQueueHoldReason(input: {
  durableHold: DurableQueueHold | null;
  currentRunId: string | undefined;
  restoredRunIds: ReadonlyArray<string | undefined>;
}): QueuePauseReason | null {
  if (input.durableHold?.held) return input.durableHold.reason;
  const sameRun =
    input.currentRunId !== undefined &&
    input.restoredRunIds.every((runId) => runId === input.currentRunId);
  return sameRun ? null : "manual";
}
