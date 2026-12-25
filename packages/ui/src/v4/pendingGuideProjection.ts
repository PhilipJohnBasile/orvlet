import type { QueueItem, QueueState } from "@orvlet/shared/orvlet-protocol-v4";

interface PendingGuideQueueProjection {
  pendingGuides: readonly QueueItem[];
  visibleQueue: QueueState;
}

/**
 * The CLI reliably carries guide and future queue as the same queue fact; the previous UI rendered
 * queue.items directly, causing a guide injected while waiting at a model step to be misplaced into the next round's message. Here only the delivery
 * admitted under authority is distributed for display; it is not copied and does not rewrite the accepted input state.
 */
export function projectPendingGuideQueue(queue: QueueState): PendingGuideQueueProjection {
  const pendingGuides: QueueItem[] = [];
  const visibleItems: QueueItem[] = [];
  for (const item of queue.items) {
    if (item.delivery.admitted === "guide") {
      pendingGuides.push(item);
    } else {
      visibleItems.push(item);
    }
  }
  return {
    pendingGuides,
    visibleQueue:
      visibleItems.length === queue.items.length ? queue : { ...queue, items: visibleItems },
  };
}
