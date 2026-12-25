// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Live host PATH watcher (specs/runtime-scaling.md, row 3302): watches normalized PATH
// directories and explicit PATH changes so newly installed external-agent CLIs become ready
// without restarting the Local Host.
import { watch, type FSWatcher } from "node:fs";
import { delimiter, isAbsolute, resolve } from "node:path";

const MAX_WATCHED_DIRS = 32;
const DEFAULT_DEBOUNCE_MS = 150;

export interface ProviderHostPathWatcherOptions {
  initialPath?: string;
  /** Desktop Host only. Re-read the local PATH string and retry absent watch roots, never probe commands on a timer. */
  readHostPath?: () => string;
  debounceMs?: number;
  maxWatchedDirs?: number;
  watchDir?: (dir: string, listener: (eventType: string, filename: string | Buffer | null) => void) => FSWatcher;
  onRefresh: (reason: { kind: "path-updated" | "dir-changed"; detail: string }) => Promise<void> | void;
}

export function normalizePathEntries(rawPath: string | undefined, maxDirs = MAX_WATCHED_DIRS): string[] {
  if (!rawPath || maxDirs <= 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of rawPath.split(delimiter)) {
    // Match findExecutableOnPath: the current project is never an implicit command source.
    if (!isAbsolute(part)) continue;
    const normalized = resolve(part);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= maxDirs) break;
  }
  return out;
}

export class ProviderHostPathWatcher {
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly debounceMs: number;
  private readonly maxWatchedDirs: number;
  private readonly watchDir: NonNullable<ProviderHostPathWatcherOptions["watchDir"]>;
  private readonly onRefresh: ProviderHostPathWatcherOptions["onRefresh"];
  private currentPath = "";
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private pathTimer?: ReturnType<typeof setInterval>;

  constructor(options: ProviderHostPathWatcherOptions) {
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.maxWatchedDirs = options.maxWatchedDirs ?? MAX_WATCHED_DIRS;
    this.watchDir = options.watchDir ?? ((dir, listener) => watch(dir, { persistent: false }, listener));
    this.onRefresh = options.onRefresh;
    if (options.initialPath) this.syncWatchers(options.initialPath);
    const readPath = options.readHostPath;
    if (readPath) {
      this.pathTimer = setInterval(() => {
        if (!this.disposed) this.updatePath(readPath());
      }, 5_000);
      this.pathTimer.unref?.();
    }
  }

  get watchedDirectories(): string[] {
    return [...this.watchers.keys()];
  }

  /** Applies an updated host PATH string, re-syncing directory watchers and triggering refresh if changed. */
  updatePath(nextPath: string): boolean {
    if (this.disposed) return false;
    const normalized = normalizePathEntries(nextPath, this.maxWatchedDirs).join(delimiter);
    const changed = normalized !== this.currentPath;
    const previous = this.watchers.size;
    this.syncWatchers(nextPath);
    if (changed || this.watchers.size > previous) {
      this.scheduleRefresh({ kind: "path-updated", detail: normalized });
    }
    return changed;
  }

  dispose(): void {
    this.disposed = true;
    if (this.pathTimer) clearInterval(this.pathTimer);
    this.pathTimer = undefined;
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    for (const watcher of this.watchers.values()) {
      try {
        watcher.close();
      } catch {
        // Ignore already-closed handles.
      }
    }
    this.watchers.clear();
  }

  private syncWatchers(rawPath: string): void {
    const desired = new Set(normalizePathEntries(rawPath, this.maxWatchedDirs));
    this.currentPath = [...desired].join(delimiter);

    for (const [dir, watcher] of this.watchers.entries()) {
      if (!desired.has(dir)) {
        try {
          watcher.close();
        } catch {
          // Ignore close failures.
        }
        this.watchers.delete(dir);
      }
    }

    for (const dir of desired) {
      if (this.watchers.has(dir)) continue;
      try {
        const watcher = this.watchDir(dir, (_eventType, filename) => {
          if (this.disposed || this.watchers.get(dir) !== watcher) return;
          this.scheduleRefresh({
            kind: "dir-changed",
            detail: filename ? `${dir}/${String(filename)}` : dir,
          });
        });
        watcher.on?.("close", () => {
          if (this.watchers.get(dir) === watcher) this.watchers.delete(dir);
        });
        watcher.on?.("error", () => {
          if (this.watchers.get(dir) === watcher) this.watchers.delete(dir);
          try {
            watcher.close();
          } catch {
            // Ignore cleanup errors on removed PATH directories.
          }
        });
        this.watchers.set(dir, watcher);
      } catch {
        // Missing or unreadable PATH entry: skip quietly without crashing.
      }
    }
  }

  private scheduleRefresh(reason: { kind: "path-updated" | "dir-changed"; detail: string }): void {
    if (this.disposed) return;
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      if (this.disposed) return;
      void Promise.resolve().then(() => this.disposed ? undefined : this.onRefresh(reason)).catch(() => undefined);
    }, this.debounceMs);
    this.pendingTimer.unref?.();
  }
}
