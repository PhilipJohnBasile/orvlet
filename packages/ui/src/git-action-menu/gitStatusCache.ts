// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 JetBrains s.r.o.
// Modified by Orvlet: adapted from ThinkRail apps/web/src/panels/gitStatusCache.ts (JetBrains/thinkrail at
// ebf5b9611c02aafb43cca936fe4e8d05d7f8997f, Apache-2.0). Generic over the cached value, keyed by Orvlet
// workspace identity, with an explicit forget instead of a store subscription.
// Bounded cache of review-scope reads (specs/pr-follow-up-actions.md, "Status cache"): reopening a scope
// already read in this window can paint its sections at once from the last answer, then refresh it.

export const GIT_STATUS_CACHE_SIZE = 32;

interface Entry<T> {
  workspaceKey: string;
  value: T;
  requested: number;
}

export interface GitStatusCache<T> {
  /** The cached answer, marking it most recently used; null when none. */
  peek(workspaceKey: string, scopeKey: string, targetRef: string): T | null;
  /** Runs `read`, stores the answer unless a newer request already stored one, and returns it. */
  read(workspaceKey: string, scopeKey: string, targetRef: string, read: () => Promise<T>, isVanishedCommit?: (error: unknown) => boolean): Promise<T>;
  /** Drops every entry of a workspace that was removed. */
  forgetWorkspace(workspaceKey: string): void;
  readonly size: number;
}

export function createGitStatusCache<T>(maxEntries = GIT_STATUS_CACHE_SIZE): GitStatusCache<T> {
  const entries = new Map<string, Entry<T>>();
  let requests = 0;
  const keyOf = (workspaceKey: string, scopeKey: string, targetRef: string) => `${workspaceKey}\u0000${scopeKey}\u0000${targetRef}`;

  return {
    get size() {
      return entries.size;
    },
    peek(workspaceKey, scopeKey, targetRef) {
      const key = keyOf(workspaceKey, scopeKey, targetRef);
      const entry = entries.get(key);
      if (!entry) return null;
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    async read(workspaceKey, scopeKey, targetRef, read, isVanishedCommit) {
      const key = keyOf(workspaceKey, scopeKey, targetRef);
      const requested = ++requests;
      try {
        const value = await read();
        const current = entries.get(key);
        if (!current || current.requested <= requested) {
          entries.delete(key);
          entries.set(key, { workspaceKey, value, requested });
          for (const oldest of entries.keys()) {
            if (entries.size <= maxEntries) break;
            entries.delete(oldest);
          }
        }
        return value;
      } catch (error) {
        if (isVanishedCommit?.(error)) entries.delete(key);
        throw error;
      }
    },
    forgetWorkspace(workspaceKey) {
      for (const [key, entry] of entries) if (entry.workspaceKey === workspaceKey) entries.delete(key);
    },
  };
}
