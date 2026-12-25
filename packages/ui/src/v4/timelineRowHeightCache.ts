// Virtual scrolling core: v4 timeline row height cache (pure data structure, no DOM/React dependency).
//
// Why is it needed: @tanstack/react-virtual's own measurementsCache caches by itemKey,
// On unmount/remount it does not lose the measurement; but as the thread continues to grow, the virtualizer resets
// (recycling row components, mounting components under StrictMode, error state ↔ timeline — all would clear the cache
// estimateSize is a fixed value, which causes jitter when scrolling the thread to the bottom, affecting render unit stability.
// key (turnId): the key that gives a layer of the component a permanent cache within the instance, ensuring a high cache hit rate when rows are removed and re-rendered.
//

/** Fallback estimated height for unmeasured rows (consistent with old ConversationTimeline's ROW_ESTIMATE_PX). */
export const DEFAULT_ROW_HEIGHT_ESTIMATE_PX = 72;

/** Cache eviction: prevents memory growth in very long sessions; evicts the rows that have gone longest without a write (in write order) ≈ oldest first. */
const MAX_ROW_HEIGHT_CACHE_ENTRIES = 4000;

type TimelineRowHeightCacheKey = string | number;

export class TimelineRowHeightCache {
  private readonly sizes = new Map<TimelineRowHeightCacheKey, number>();

  constructor(private readonly maxEntries: number = MAX_ROW_HEIGHT_CACHE_ENTRIES) {}

  get size(): number {
    return this.sizes.size;
  }

  /** Record one real measurement. Rewriting updates the eviction order (active rows are not evicted). */
  set(key: TimelineRowHeightCacheKey, heightPx: number): void {
    if (!Number.isFinite(heightPx) || heightPx <= 0) {
      return;
    }
    // Map iteration order = insertion order; delete then re-insert to move the row to the "most recent" end.
    this.sizes.delete(key);
    this.sizes.set(key, heightPx);
    while (this.sizes.size > this.maxEntries) {
      const oldest = this.sizes.keys().next();
      if (oldest.done) break;
      this.sizes.delete(oldest.value);
    }
  }

  get(key: TimelineRowHeightCacheKey): number | undefined {
    return this.sizes.get(key);
  }

  /** estimateSize entry point: return the measurement if present, otherwise the estimated value. */
  estimate(
    key: TimelineRowHeightCacheKey | undefined,
    fallbackPx: number = DEFAULT_ROW_HEIGHT_ESTIMATE_PX,
  ): number {
    if (key === undefined) return fallbackPx;
    return this.sizes.get(key) ?? fallbackPx;
  }

  /** Replacement for session; turnId cannot be assumed globally unique across different sessions. */
  clear(): void {
    this.sizes.clear();
  }
}
