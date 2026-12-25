// A lightweight snapshot cache for GitHub reads (specs/pull-request-breakdown.md, ledger row 3211). Pull request lists
// and the branch's pull request are read often (every list open, every poll tick) and each read spawns Git
// and `gh`. A successful read is served for a few seconds; any write through the same service forgets everything,
// so the user never sees their own change missing. Only successful results are kept, and a cached value is
// returned as a copy so callers cannot change it.
import type { GitHubResult } from "@orvlet/shared";

export const GITHUB_READ_CACHE_TTL_MS = 15_000;
export const GITHUB_READ_CACHE_MAX_ENTRIES = 64;

export class GitHubReadCache {
  private readonly entries = new Map<string, { at: number; value: unknown }>();
  hits = 0;
  misses = 0;

  constructor(
    private readonly ttlMs = GITHUB_READ_CACHE_TTL_MS,
    private readonly now: () => number = Date.now,
    private readonly maxEntries = GITHUB_READ_CACHE_MAX_ENTRIES,
  ) {}

  /** Serves `key` while fresh, else runs `read` and keeps an `ok` result. */
  async read<T>(key: string, read: () => Promise<GitHubResult<T>>): Promise<GitHubResult<T>> {
    const found = this.entries.get(key);
    if (found && this.now() - found.at < this.ttlMs) {
      this.hits += 1;
      return { ok: true, value: structuredClone(found.value) as T };
    }
    this.misses += 1;
    const result = await read();
    if (result.ok) {
      this.entries.delete(key);
      this.entries.set(key, { at: this.now(), value: structuredClone(result.value) });
      while (this.entries.size > this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    return result;
  }

  clear(): void {
    this.entries.clear();
  }
}
