// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

export interface BatchedNotification {
  taskId: string;
}

export interface NotificationBatcherOptions<T extends BatchedNotification> {
  /** Collection window; attention edges arriving within it flush together. */
  windowMs?: number;
  /** Rechecked at flush time: false when the task was answered or seen before the flush. */
  stillLit: (notification: T) => boolean;
  deliver: (batch: readonly T[]) => void;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface NotificationBatcher<T extends BatchedNotification> {
  push(notification: T): void;
  /** Flush now (also used by the timer). */
  flush(): void;
  dispose(): void;
}

export const NOTIFICATION_COLLECTION_WINDOW_MS = 1000;

/**
 * Which request ids are still pending per session, fed by every notification source (the open
 * conversation snapshot and the sessions indexes). The batcher's still-lit recheck reads it, so a
 * background task's approval is delivered while one answered before the flush is dropped.
 */
export interface PendingRequestTracker {
  note(sessionId: string, requestIds: Iterable<string>): void;
  forget(sessionId: string): void;
  isStillLit(payload: { taskId: string; requestId?: string }): boolean;
}

export function createPendingRequestTracker(): PendingRequestTracker {
  const pendingBySession = new Map<string, ReadonlySet<string>>();
  return {
    note(sessionId, requestIds) {
      pendingBySession.set(sessionId, new Set(requestIds));
    },
    forget(sessionId) {
      pendingBySession.delete(sessionId);
    },
    isStillLit(payload) {
      if (!payload.requestId) return true;
      return pendingBySession.get(payload.taskId)?.has(payload.requestId) ?? false;
    },
  };
}

/**
 * One-second collection window: edges within it flush as a single batch, the latest event per task wins,
 * and an edge whose task is no longer lit at flush time is dropped instead of notifying.
 */
export function createNotificationBatcher<T extends BatchedNotification>(
  options: NotificationBatcherOptions<T>,
): NotificationBatcher<T> {
  const windowMs = options.windowMs ?? NOTIFICATION_COLLECTION_WINDOW_MS;
  const setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const latestByTask = new Map<string, T>();
  let handle: unknown = null;

  const flush = () => {
    if (handle !== null) {
      clearTimer(handle);
      handle = null;
    }
    const batch = [...latestByTask.values()].filter((n) => options.stillLit(n));
    latestByTask.clear();
    if (batch.length > 0) options.deliver(batch);
  };

  return {
    push(notification) {
      // Map re-insertion keeps "latest event per task wins" and orders by most recent edge.
      latestByTask.delete(notification.taskId);
      latestByTask.set(notification.taskId, notification);
      if (handle === null) handle = setTimer(flush, windowMs);
    },
    flush,
    dispose() {
      if (handle !== null) clearTimer(handle);
      handle = null;
      latestByTask.clear();
    },
  };
}
