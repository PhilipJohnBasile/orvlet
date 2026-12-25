// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Unified Local Host runtime scaling controller (specs/runtime-scaling.md, row 3302).
// Coordinates async post-turn checkpoint lanes, 2m/30m idle provider session eviction, live host
// PATH watching, scoped read-only Git subprocess caching, and optional Linux out-of-process
// spawning under an idempotent start()/dispose() lifecycle with zero leaked handles.
import {
  AsyncTurnCheckpointCoordinator,
  type AsyncCheckpointOutcome,
  type AsyncCheckpointScope,
} from "./asyncTurnCheckpoint.js";
import { GitSubprocessCache } from "./gitSubprocessCache.js";
import {
  LinuxProcessLauncher,
  type LinuxProcessLauncherOptions,
} from "./linuxProcessLauncher.js";
import {
  ProviderHostPathWatcher,
  type ProviderHostPathWatcherOptions,
} from "./providerHostPathWatcher.js";
import {
  ProviderSessionEvictionManager,
  type ProviderSessionEvictionOptions,
} from "./providerSessionEviction.js";

export const DEFAULT_EVICTION_SWEEP_INTERVAL_MS = 30_000;

export interface LocalHostRuntimeScalingControllerOptions {
  now?: () => number;
  /** Periodic idle provider session sweep interval (ms); defaults to 30_000. Pass 0 to disable timer. */
  evictionSweepIntervalMs?: number;
  eviction?: ProviderSessionEvictionOptions;
  gitCache?: { defaultTtlMs?: number; maxEntries?: number; now?: () => number };
  /** Initial host PATH string watched once `start()` is called; defaults to `process.env.PATH`. */
  initialPath?: string;
  pathWatcher?: Omit<ProviderHostPathWatcherOptions, "initialPath" | "onRefresh">;
  /** Invoked when watched PATH directories change or `updateHostPath` updates the normalized PATH. */
  onProviderPathRefresh?: (reason: {
    kind: "path-updated" | "dir-changed";
    detail: string;
  }) => Promise<void> | void;
  /** Optional out-of-process Linux ProcessLauncher managed under the same lifecycle. */
  processLauncher?: LinuxProcessLauncherOptions | boolean;
  /** Optional injected instances (still disposed when this controller disposes). */
  checkpointCoordinator?: AsyncTurnCheckpointCoordinator;
  sessionEviction?: ProviderSessionEvictionManager;
  subprocessCache?: GitSubprocessCache;
}

export class LocalHostRuntimeScalingController {
  readonly checkpointCoordinator: AsyncTurnCheckpointCoordinator;
  readonly sessionEviction: ProviderSessionEvictionManager;
  readonly gitCache: GitSubprocessCache;
  readonly processLauncher: LinuxProcessLauncher | null;

  private readonly evictionSweepIntervalMs: number;
  private readonly pathWatcherOptions: Omit<
    ProviderHostPathWatcherOptions,
    "initialPath" | "onRefresh"
  >;
  private readonly onProviderPathRefresh:
    | LocalHostRuntimeScalingControllerOptions["onProviderPathRefresh"]
    | undefined;
  private activePathWatcher: ProviderHostPathWatcher | null = null;
  private currentPath: string;
  private started = false;
  private disposed = false;

  constructor(options: LocalHostRuntimeScalingControllerOptions = {}) {
    const now = options.now ?? (() => Date.now());
    this.checkpointCoordinator =
      options.checkpointCoordinator ?? new AsyncTurnCheckpointCoordinator();
    this.sessionEviction =
      options.sessionEviction ??
      new ProviderSessionEvictionManager({
        now,
        ...options.eviction,
      });
    this.gitCache =
      options.subprocessCache ??
      new GitSubprocessCache({
        now,
        ...options.gitCache,
      });
    this.processLauncher =
      options.processLauncher === true
        ? new LinuxProcessLauncher()
        : options.processLauncher && typeof options.processLauncher === "object"
          ? new LinuxProcessLauncher(options.processLauncher)
          : null;

    this.evictionSweepIntervalMs =
      options.evictionSweepIntervalMs ?? DEFAULT_EVICTION_SWEEP_INTERVAL_MS;
    this.pathWatcherOptions = options.pathWatcher ?? {};
    this.onProviderPathRefresh = options.onProviderPathRefresh;
    this.currentPath = options.initialPath ?? process.env.PATH ?? "";
  }

  /** Alias for `checkpointCoordinator`. */
  get checkpoints(): AsyncTurnCheckpointCoordinator {
    return this.checkpointCoordinator;
  }

  get pathWatcher(): ProviderHostPathWatcher | null {
    return this.activePathWatcher;
  }

  get watchedPathDirectories(): string[] {
    return this.activePathWatcher?.watchedDirectories ?? [];
  }

  get isStarted(): boolean {
    return this.started;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Starts periodic idle-session sweeps and live host PATH directory watchers.
   * Safe to call repeatedly; no-op once disposed.
   */
  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    if (this.evictionSweepIntervalMs > 0) {
      this.sessionEviction.startPeriodicSweep(this.evictionSweepIntervalMs);
    }
    this.activePathWatcher = new ProviderHostPathWatcher({
      ...this.pathWatcherOptions,
      initialPath: this.currentPath,
      onRefresh: (reason) => {
        if (this.disposed) return;
        return this.onProviderPathRefresh?.(reason);
      },
    });
  }

  /** Updates the host PATH string, re-syncing watched directories if started. */
  updateHostPath(nextPath: string): boolean {
    if (this.disposed) return false;
    const previousPath = this.currentPath;
    this.currentPath = nextPath;
    if (this.activePathWatcher) {
      return this.activePathWatcher.updatePath(nextPath);
    }
    return nextPath !== previousPath;
  }

  scheduleTurnCheckpoint<T>(
    scope: AsyncCheckpointScope,
    capture: (signal: AbortSignal) => Promise<T>,
    onSettled?: (outcome: AsyncCheckpointOutcome<T>) => void,
  ): { generation: number; done: Promise<AsyncCheckpointOutcome<T>> } {
    return this.checkpointCoordinator.schedule(scope, capture, onSettled);
  }

  supersedeTurnCheckpoint(scope: AsyncCheckpointScope): number {
    return this.checkpointCoordinator.supersede(scope);
  }

  async drainTurnCheckpoints(scope: AsyncCheckpointScope): Promise<void> {
    await this.checkpointCoordinator.drain(scope);
  }

  async sweepIdleSessions(): Promise<string[]> {
    if (this.disposed) return [];
    return await this.sessionEviction.sweep();
  }

  /**
   * Releases all watchers, timers, in-flight checkpoint lanes, cached Git probes, and helper
   * subprocesses. Safe to call repeatedly.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    if (this.activePathWatcher) {
      this.activePathWatcher.dispose();
      this.activePathWatcher = null;
    }
    this.sessionEviction.dispose();
    this.checkpointCoordinator.dispose();
    this.gitCache.clear();
    this.processLauncher?.dispose();
  }
}

export function createLocalHostRuntimeScalingController(
  options?: LocalHostRuntimeScalingControllerOptions,
): LocalHostRuntimeScalingController {
  return new LocalHostRuntimeScalingController(options);
}
