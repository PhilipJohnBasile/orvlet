// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Scoped read-only Git subprocess TTL cache (specs/runtime-scaling.md, row 3302).
// Keyed strictly by `workspaceIdentity?.trim() || workspacePath` + repoRoot + cacheKey so remote
// workspace identities sharing a path string never collide, and writes invalidate immediately.

export interface GitSubprocessCacheScope {
  workspacePath: string;
  workspaceIdentity?: string;
  repoRoot: string;
}

export interface GitSubprocessWorkspaceTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  repoRoot?: string;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  identityRealm: string;
  repoRoot: string;
}

interface InFlightEntry {
  promise: Promise<unknown>;
  identityRealm: string;
  repoRoot: string;
}

export class GitSubprocessCache {
  private readonly entries = new Map<string, CacheEntry<unknown>>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private readonly defaultTtlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: { defaultTtlMs?: number; maxEntries?: number; now?: () => number } = {}) {
    this.defaultTtlMs = options.defaultTtlMs ?? 5_000;
    this.maxEntries = options.maxEntries ?? 256;
    this.now = options.now ?? (() => Date.now());
  }

  private scopePrefix(scope: GitSubprocessCacheScope): string {
    const workspaceKey = scope.workspaceIdentity?.trim() || scope.workspacePath;
    return `${workspaceKey}\u0000${scope.repoRoot}\u0000`;
  }

  private evictOldestIfNeeded(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  async getOrLoad<T>(
    scope: GitSubprocessCacheScope,
    operationKey: string,
    loader: () => Promise<T>,
    ttlMs = this.defaultTtlMs,
  ): Promise<T> {
    const fullKey = `${this.scopePrefix(scope)}${operationKey}`;
    const current = this.now();
    const cached = this.entries.get(fullKey);
    if (cached && cached.expiresAt > current) {
      // Refresh LRU insertion order.
      this.entries.delete(fullKey);
      this.entries.set(fullKey, cached);
      return cached.value as T;
    }
    if (cached) this.entries.delete(fullKey);

    const pending = this.inFlight.get(fullKey);
    if (pending) return pending.promise as Promise<T>;

    const identityRealm = scope.workspaceIdentity?.trim() || "";
    const promise = loader()
      .then((value) => {
        if (ttlMs > 0 && this.inFlight.get(fullKey)?.promise === promise) {
          this.entries.set(fullKey, {
            value,
            expiresAt: this.now() + ttlMs,
            identityRealm,
            repoRoot: scope.repoRoot,
          });
          this.evictOldestIfNeeded();
        }
        return value;
      })
      .finally(() => {
        if (this.inFlight.get(fullKey)?.promise === promise) {
          this.inFlight.delete(fullKey);
        }
      });

    this.inFlight.set(fullKey, { promise, identityRealm, repoRoot: scope.repoRoot });
    return promise;
  }

  /** Stores a freshly loaded read-only value into the scoped cache (e.g., after an explicit refresh). */
  put<T>(
    scope: GitSubprocessCacheScope,
    operationKey: string,
    value: T,
    ttlMs = this.defaultTtlMs,
  ): void {
    if (ttlMs <= 0) return;
    const fullKey = `${this.scopePrefix(scope)}${operationKey}`;
    this.entries.delete(fullKey);
    this.entries.set(fullKey, {
      value,
      expiresAt: this.now() + ttlMs,
      identityRealm: scope.workspaceIdentity?.trim() || "",
      repoRoot: scope.repoRoot,
    });
    this.evictOldestIfNeeded();
  }

  /** Invalidates every cached entry for one scoped workspace repository (e.g., after a write/checkout). */
  invalidateScope(scope: GitSubprocessCacheScope): number {
    const prefix = this.scopePrefix(scope);
    let removed = 0;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    for (const key of [...this.inFlight.keys()]) {
      if (key.startsWith(prefix)) {
        this.inFlight.delete(key);
      }
    }
    return removed;
  }

  /**
   * Invalidates cached entries matching a workspace key (and, for local workspaces without a remote
   * `workspaceIdentity`, any sibling subdirectory workspace sharing the same local `repoRoot`).
   * Remote identities never cross-invalidate local or other remote entries sharing a path string.
   */
  invalidateWorkspace(target: GitSubprocessWorkspaceTarget): number {
    const identityRealm = target.workspaceIdentity?.trim() || "";
    const workspaceKey = identityRealm || target.workspacePath;
    const workspacePrefix = `${workspaceKey}\u0000`;
    const matchLocalRepoRoot = identityRealm === "" && Boolean(target.repoRoot);
    let removed = 0;

    for (const [key, entry] of [...this.entries.entries()]) {
      if (
        key.startsWith(workspacePrefix) ||
        (matchLocalRepoRoot && entry.identityRealm === "" && entry.repoRoot === target.repoRoot)
      ) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    for (const [key, pending] of [...this.inFlight.entries()]) {
      if (
        key.startsWith(workspacePrefix) ||
        (matchLocalRepoRoot && pending.identityRealm === "" && pending.repoRoot === target.repoRoot)
      ) {
        this.inFlight.delete(key);
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
