// Manual task order per project (specs/sidebar-organization.md, "Manual" sort mode). A
// presentation preference in local storage, keyed by project identity
// (`workspaceIdentity?.trim() || workspacePath`); never a merge key and never sent to a Host.
import { create } from "zustand";
import type { BrowserStorageLike } from "@/lib/browserEnvironment.js";
import { getSafeLocalStorage } from "@/lib/browserEnvironment.js";

export const SIDEBAR_TASK_MANUAL_ORDER_KEY = "orvlet-sidebar-task-manual-order";
export const MAX_MANUAL_ORDER_TASKS_PER_SCOPE = 500;
const MAX_MANUAL_ORDER_SCOPES = 200;

export interface ManualTaskOrder {
  ids: string[];
  /** When the order was written; unplaced tasks created later are new and go first. */
  writtenAt: number;
}

export type ManualTaskOrders = Record<string, ManualTaskOrder>;

/** Project identity used as the manual-order scope (the workspace identity rule). */
export function buildManualOrderScopeKey(workspacePath: string, workspaceIdentity?: string): string {
  return workspaceIdentity?.trim() || workspacePath;
}

/**
 * Tasks with a stored position follow it. Tasks without one keep the given (time) order: those sent
 * or active after the order was written are new and come first; older ones (for example loaded by
 * "Show more") come after the placed tasks. Unknown stored ids are ignored.
 *
 * A task's `createdAt` is when its draft was opened, which can be long before its first message was
 * sent. The last activity (`updatedAt`) is never earlier than the first send, so a task first sent
 * after the order was written counts as new however early its draft was opened.
 */
export function applyManualTaskOrder<
  T extends { taskId: string; createdAt: number; updatedAt?: number },
>(tasks: readonly T[], order: ManualTaskOrder | null | undefined): T[] {
  if (!order || order.ids.length === 0) return [...tasks];
  const position = new Map(order.ids.map((taskId, index) => [taskId, index]));
  const unplaced = tasks.filter((task) => !position.has(task.taskId));
  const placed = tasks
    .filter((task) => position.has(task.taskId))
    .sort((left, right) => (position.get(left.taskId) ?? 0) - (position.get(right.taskId) ?? 0));
  const isNew = (task: T) => Math.max(task.createdAt, task.updatedAt ?? 0) > order.writtenAt;
  return [
    ...unplaced.filter(isNew),
    ...placed,
    ...unplaced.filter((task) => !isNew(task)),
  ];
}

/**
 * Moves `taskId` directly before or after `targetTaskId` in the full arranged order, so tasks the
 * attention filter hides keep their positions.
 */
export function moveTaskRelative(
  arrangedTaskIds: readonly string[],
  taskId: string,
  targetTaskId: string,
  placement: "before" | "after",
): string[] {
  if (taskId === targetTaskId || !arrangedTaskIds.includes(taskId)) return [...arrangedTaskIds];
  const next = arrangedTaskIds.filter((id) => id !== taskId);
  const targetIndex = next.indexOf(targetTaskId);
  if (targetIndex < 0) return [...arrangedTaskIds];
  next.splice(placement === "before" ? targetIndex : targetIndex + 1, 0, taskId);
  return next;
}

function sanitizeOrders(value: unknown): ManualTaskOrders {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const orders: ManualTaskOrders = {};
  for (const [scope, entry] of Object.entries(value as Record<string, unknown>).slice(
    -MAX_MANUAL_ORDER_SCOPES,
  )) {
    const candidate = entry as Partial<ManualTaskOrder> | null;
    if (!scope || !candidate || !Array.isArray(candidate.ids)) continue;
    const ids = [
      ...new Set(
        candidate.ids.filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    ].slice(0, MAX_MANUAL_ORDER_TASKS_PER_SCOPE);
    const writtenAt =
      typeof candidate.writtenAt === "number" && Number.isFinite(candidate.writtenAt)
        ? candidate.writtenAt
        : 0;
    orders[scope] = { ids, writtenAt };
  }
  return orders;
}

export function readManualTaskOrders(
  storage: BrowserStorageLike | null = getSafeLocalStorage(),
): ManualTaskOrders {
  try {
    const raw = storage?.getItem(SIDEBAR_TASK_MANUAL_ORDER_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { version?: unknown; scopes?: unknown };
    return parsed?.version === 1 ? sanitizeOrders(parsed.scopes) : {};
  } catch {
    return {};
  }
}

export function persistManualTaskOrders(
  orders: ManualTaskOrders,
  storage: BrowserStorageLike | null = getSafeLocalStorage(),
): void {
  try {
    storage?.setItem(
      SIDEBAR_TASK_MANUAL_ORDER_KEY,
      JSON.stringify({ version: 1, scopes: sanitizeOrders(orders) }),
    );
  } catch {
    // A preference write failure must not block sidebar interaction.
  }
}

interface ManualTaskOrderState {
  orders: ManualTaskOrders;
  /** Replaces a project's order with the full arranged order after a move. */
  setScopeOrder: (scopeKey: string, taskIds: readonly string[], now?: number) => void;
}

export const useManualTaskOrderStore = create<ManualTaskOrderState>((set, get) => ({
  orders: readManualTaskOrders(),
  setScopeOrder: (scopeKey, taskIds, now = Date.now()) => {
    const orders = {
      ...get().orders,
      [scopeKey]: {
        ids: [...new Set(taskIds)].slice(0, MAX_MANUAL_ORDER_TASKS_PER_SCOPE),
        writtenAt: now,
      },
    };
    set({ orders });
    persistManualTaskOrders(orders);
  },
}));

export function selectManualOrder(
  state: Pick<ManualTaskOrderState, "orders">,
  scopeKey: string,
): ManualTaskOrder | null {
  return state.orders[scopeKey] ?? null;
}
