// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Idle provider session eviction with native-resume tiering (specs/runtime-scaling.md, row 3302):
// 2 minutes for native-resume sessions, 30 minutes without native resume, with active-turn and
// generation guards so live work is never evicted.

export const NATIVE_RESUME_IDLE_EVICT_MS = 2 * 60_000;
export const NON_RESUME_IDLE_EVICT_MS = 30 * 60_000;

export interface EvictableProviderSession {
  readonly sessionKey: string;
  readonly supportsNativeResume: boolean;
  readonly generation: number;
  lastActivityAt: number;
  activeLeases: number;
  evicting: boolean;
  readonly evict: () => Promise<void> | void;
}

export interface ProviderSessionEvictionOptions {
  nativeResumeIdleMs?: number;
  nonResumeIdleMs?: number;
  now?: () => number;
}

export class ProviderSessionEvictionManager {
  private nextGeneration = 0;
  private readonly sessions = new Map<string, EvictableProviderSession>();
  private readonly nativeResumeIdleMs: number;
  private readonly nonResumeIdleMs: number;
  private readonly now: () => number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ProviderSessionEvictionOptions = {}) {
    this.nativeResumeIdleMs = options.nativeResumeIdleMs ?? NATIVE_RESUME_IDLE_EVICT_MS;
    this.nonResumeIdleMs = options.nonResumeIdleMs ?? NON_RESUME_IDLE_EVICT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  register(input: {
    sessionKey: string;
    supportsNativeResume: boolean;
    evict: () => Promise<void> | void;
  }): number {
    // A removed slot must never lend its generation to a replacement.
    const generation = ++this.nextGeneration;
    this.sessions.set(input.sessionKey, {
      sessionKey: input.sessionKey,
      supportsNativeResume: input.supportsNativeResume,
      generation,
      lastActivityAt: this.now(),
      activeLeases: 0,
      evicting: false,
      evict: input.evict,
    });
    return generation;
  }

  touch(sessionKey: string, generation?: number): boolean {
    const entry = this.sessions.get(sessionKey);
    if (!entry || (generation !== undefined && entry.generation !== generation)) return false;
    entry.lastActivityAt = this.now();
    return true;
  }

  /** Marks an active turn/command lease on the session; returns an idempotent release function. */
  acquireActivity(sessionKey: string, generation?: number): (() => void) | null {
    const entry = this.sessions.get(sessionKey);
    if (!entry || entry.evicting || (generation !== undefined && entry.generation !== generation)) {
      return null;
    }
    entry.activeLeases += 1;
    entry.lastActivityAt = this.now();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.sessions.get(sessionKey) !== entry) return;
      entry.activeLeases = Math.max(0, entry.activeLeases - 1);
      entry.lastActivityAt = this.now();
    };
  }

  unregister(sessionKey: string, generation?: number): boolean {
    const entry = this.sessions.get(sessionKey);
    if (!entry || (generation !== undefined && entry.generation !== generation)) return false;
    return this.sessions.delete(sessionKey);
  }

  has(sessionKey: string): boolean {
    return this.sessions.has(sessionKey);
  }

  idleThresholdMs(supportsNativeResume: boolean): number {
    return supportsNativeResume ? this.nativeResumeIdleMs : this.nonResumeIdleMs;
  }

  /** Sweeps idle sessions and evicts eligible ones whose generation and lease state still match. */
  async sweep(): Promise<string[]> {
    const current = this.now();
    const candidates: EvictableProviderSession[] = [];
    for (const entry of this.sessions.values()) {
      if (entry.evicting || entry.activeLeases > 0) continue;
      const limit = this.idleThresholdMs(entry.supportsNativeResume);
      if (current - entry.lastActivityAt >= limit) {
        candidates.push(entry);
      }
    }
    const evicted: string[] = [];
    for (const entry of candidates) {
      const live = this.sessions.get(entry.sessionKey);
      // An earlier close may have yielded. A later candidate can be used or replaced meanwhile.
      if (live !== entry || entry.evicting || entry.activeLeases > 0 ||
          this.now() - entry.lastActivityAt < this.idleThresholdMs(entry.supportsNativeResume)) continue;
      entry.evicting = true;
      this.sessions.delete(entry.sessionKey);
      try {
        await entry.evict();
        evicted.push(entry.sessionKey);
      } catch {
        // Eviction failure drops the stale handle without crashing the sweep loop.
      }
    }
    return evicted;
  }

  startPeriodicSweep(intervalMs = 30_000): void {
    this.stopPeriodicSweep();
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
    this.sweepTimer = setInterval(() => {
      void this.sweep();
    }, intervalMs);
    this.sweepTimer.unref?.();
  }

  stopPeriodicSweep(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  dispose(): void {
    this.stopPeriodicSweep();
    this.sessions.clear();
  }
}
