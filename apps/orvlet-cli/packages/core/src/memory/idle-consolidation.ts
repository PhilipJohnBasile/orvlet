// Idle-time consolidation (specs/agent-memory.md, "Idle-time consolidation by measured value"):
// a timer re-armed by every user turn runs one consolidation pass after a quiet period. The pass
// is the store's normal one, so everything it removes goes to archive/ and can be restored.

import { consolidateMemoryStore, type MemoryConsolidationOptions, type MemoryConsolidationResult } from "./consolidation-apply.js";
import { isEmptyConsolidationPlan } from "./consolidation.js";
import type { FileMemoryStore } from "./store.js";

export const IDLE_CONSOLIDATION_QUIET_MS = 10 * 60 * 1000;
export const IDLE_CONSOLIDATION_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface IdleConsolidationScheduler {
  /** The user is active: restart the quiet period. */
  touch(): void;
  cancel(): void;
}

export interface IdleConsolidationTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const SYSTEM_TIMERS: IdleConsolidationTimers = {
  set(callback, ms) {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface IdleConsolidationOptions extends MemoryConsolidationOptions {
  minIntervalMs?: number;
}

/** One pass unless the last was under the minimum interval ago; undefined when it did not run. */
export async function runIdleMemoryConsolidation(
  store: FileMemoryStore,
  options: IdleConsolidationOptions = {},
): Promise<MemoryConsolidationResult | undefined> {
  const minIntervalMs = options.minIntervalMs ?? IDLE_CONSOLIDATION_MIN_INTERVAL_MS;
  const state = await store.readState();
  if (state.lastConsolidatedAt !== undefined && store.now() - state.lastConsolidatedAt < minIntervalMs) return undefined;
  const { plan } = await store.plan(options);
  if (isEmptyConsolidationPlan(plan)) {
    await store.updateState((next) => {
      next.lastConsolidatedAt = store.now();
    });
    return undefined;
  }
  return consolidateMemoryStore(store, options);
}

export function createIdleConsolidationScheduler(input: {
  run: () => Promise<void>;
  quietMs?: number;
  timers?: IdleConsolidationTimers;
}): IdleConsolidationScheduler {
  const timers = input.timers ?? SYSTEM_TIMERS;
  const quietMs = input.quietMs ?? IDLE_CONSOLIDATION_QUIET_MS;
  let handle: unknown;
  let cancelled = false;
  const clear = (): void => {
    if (handle !== undefined) timers.clear(handle);
    handle = undefined;
  };
  return {
    touch() {
      if (cancelled) return;
      clear();
      handle = timers.set(() => {
        handle = undefined;
        void input.run();
      }, quietMs);
    },
    cancel() {
      cancelled = true;
      clear();
    },
  };
}
