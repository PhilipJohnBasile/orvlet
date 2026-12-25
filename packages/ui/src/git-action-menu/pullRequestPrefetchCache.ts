// Bounded LRU+TTL read-only pull request prefetch cache and debounced hover hook
// (specs/runtime-and-ui-performance.md §4).
import { useCallback, useEffect, useRef } from "react";
import type {
  ForgeCapability,
  ForgePullRequest,
  GitHubCheck,
  GitHubPullRequest,
  GitHubPullRequestDetails,
  GitHubPullRequestReviewFile,
  GitHubStatus,
} from "@orvlet/shared";

export const PR_HOVER_PREFETCH_DELAY_MS = 150;
export const PR_PREFETCH_TTL_MS = 30_000;
export const PR_PREFETCH_MAX_ENTRIES = 64;

export interface PrefetchedPullRequestBundle {
  status?: GitHubStatus | null;
  pullRequest: GitHubPullRequest | null;
  details?: GitHubPullRequestDetails | null;
  checks?: readonly GitHubCheck[];
  reviewFiles?: readonly GitHubPullRequestReviewFile[];
  fetchedAt: number;
}

export interface PrefetchedForgePullRequestBundle {
  pr: ForgePullRequest;
  actions: ForgeCapability[];
  fetchedAt: number;
}

interface CacheEntry<T> {
  value: T;
  storedAt: number;
}

export interface PullRequestPrefetchCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

export interface PrefetchCallOptions {
  offlineMode?: boolean;
}

export interface ScheduleHoverPrefetchOptions extends PrefetchCallOptions {
  delayMs?: number;
}

export function buildPullRequestPrefetchKey(
  workspaceKey: string,
  target: number | "branch",
): string {
  return `${workspaceKey.trim()}\u0000${target === "branch" ? "branch" : `pr:${target}`}`;
}

export class PullRequestPrefetchCache<T> {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly inFlight = new Map<string, Promise<T | undefined>>();

  constructor(options: PullRequestPrefetchCacheOptions = {}) {
    this.ttlMs = Math.max(0, options.ttlMs ?? PR_PREFETCH_TTL_MS);
    this.maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? PR_PREFETCH_MAX_ENTRIES));
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() - entry.storedAt > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    // Promote recently read entry to most-recently-used position.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, { value, storedAt: this.now() });
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  invalidate(key: string): void {
    this.entries.delete(key);
  }

  invalidateWorkspace(workspaceKey: string): void {
    const prefix = `${workspaceKey.trim()}\u0000`;
    for (const key of Array.from(this.entries.keys())) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
      }
    }
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }

  prefetch(
    key: string,
    fetcher: () => Promise<T>,
    options: PrefetchCallOptions = {},
  ): Promise<T | undefined> {
    if (options.offlineMode) {
      return Promise.resolve(undefined);
    }
    const cached = this.get(key);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }
    const promise = Promise.resolve()
      .then(() => fetcher())
      .then((value) => {
        this.set(key, value);
        return value;
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key);
        }
      });
    this.inFlight.set(key, promise);
    return promise;
  }

  scheduleHoverPrefetch(
    key: string,
    fetcher: () => Promise<T>,
    options: ScheduleHoverPrefetchOptions = {},
  ): () => void {
    if (options.offlineMode) {
      return () => undefined;
    }
    if (this.get(key) !== undefined || this.inFlight.has(key)) {
      return () => undefined;
    }
    const delayMs = Math.max(0, options.delayMs ?? PR_HOVER_PREFETCH_DELAY_MS);
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      void this.prefetch(key, fetcher, { offlineMode: options.offlineMode });
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }
}

export const sharedPullRequestPrefetchCache = new PullRequestPrefetchCache<PrefetchedPullRequestBundle>();
export const sharedForgePullRequestPrefetchCache = new PullRequestPrefetchCache<PrefetchedForgePullRequestBundle>();

export interface UsePullRequestHoverPrefetchOptions {
  offlineMode?: boolean;
  delayMs?: number;
}

/**
 * Manages debounced hover/focus prefetch timers for a component and guarantees every pending
 * timer is cancelled on mouse-leave, blur, or component unmount.
 */
export function usePullRequestHoverPrefetch<T>(
  cache: PullRequestPrefetchCache<T>,
  options: UsePullRequestHoverPrefetchOptions = {},
): {
  schedule: (key: string, fetcher: () => Promise<T>) => void;
  cancel: (key: string) => void;
  cancelAll: () => void;
} {
  const { offlineMode = false, delayMs = PR_HOVER_PREFETCH_DELAY_MS } = options;
  const cancelByKeyRef = useRef<Map<string, () => void>>(new Map());

  const cancel = useCallback((key: string) => {
    const stop = cancelByKeyRef.current.get(key);
    if (!stop) return;
    stop();
    cancelByKeyRef.current.delete(key);
  }, []);

  const cancelAll = useCallback(() => {
    for (const stop of cancelByKeyRef.current.values()) {
      stop();
    }
    cancelByKeyRef.current.clear();
  }, []);

  const schedule = useCallback(
    (key: string, fetcher: () => Promise<T>) => {
      if (offlineMode) return;
      cancel(key);
      const stop = cache.scheduleHoverPrefetch(key, fetcher, { offlineMode, delayMs });
      cancelByKeyRef.current.set(key, () => {
        stop();
        cancelByKeyRef.current.delete(key);
      });
    },
    [cache, cancel, delayMs, offlineMode],
  );

  useEffect(() => {
    if (offlineMode) {
      cancelAll();
    }
  }, [cancelAll, offlineMode]);

  useEffect(() => cancelAll, [cancelAll]);

  return { schedule, cancel, cancelAll };
}
