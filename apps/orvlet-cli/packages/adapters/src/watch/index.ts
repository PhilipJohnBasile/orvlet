// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Barrel export and refcounted registry for the bounded depth-0 WatchedSource primitive.

export interface RefcountedRegistry<O, V> {
  /** Acquires a refcounted view sharing the underlying watched entry for identical keys. */
  acquire(options: O): Promise<V>;
  /** Forcefully closes all entries (for process shutdown); late view releases become no-ops. */
  close(): void;
}

/** Shares watched entries across identical keys, flushes on reuse, and tears down on last release. */
export function createRefcountedRegistry<O, E extends { flush(): Promise<void>; close(): void }, V>(spec: {
  label: string;
  key(options: O): string;
  create(options: O): Promise<E>;
  view(entry: E, options: O, release: () => void): V;
}): RefcountedRegistry<O, V> {
  interface Slot { refs: number; ready: Promise<E>; entry?: E; }
  const slots = new Map<string, Slot>();
  let closed = false;
  const closedError = () => new Error(`${spec.label} registry is closed`);
  const closeSlot = (slot: Slot): void => {
    if (slot.entry) slot.entry.close();
    else void slot.ready.then((entry) => entry.close(), () => undefined);
  };

  return {
    async acquire(options) {
      if (closed) throw closedError();
      const key = spec.key(options);
      const existing = slots.get(key);
      let slot = existing;
      if (!slot) {
        const created: Slot = { refs: 0, ready: spec.create(options) };
        void created.ready.then(
          (entry) => { created.entry = entry; },
          () => { if (slots.get(key) === created) slots.delete(key); },
        );
        slots.set(key, created);
        slot = created;
      }
      const shared = slot;
      shared.refs += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        shared.refs -= 1;
        if (shared.refs > 0 || slots.get(key) !== shared) return;
        slots.delete(key);
        closeSlot(shared);
      };
      try {
        const entry = await shared.ready;
        if (existing) await entry.flush();
        if (closed) throw closedError();
        return spec.view(entry, options, release);
      } catch (error) {
        release();
        throw error;
      }
    },
    close() {
      closed = true;
      for (const slot of slots.values()) closeSlot(slot);
      slots.clear();
    },
  };
}

export {
  DEFAULT_MAX_WATCHERS,
  WATCH_BIND_TIMEOUT_MS,
  WATCHED_SOURCE_DEBOUNCE_MS,
  createWatchedEntry,
  type AnchorStats,
  type AnchorWatchFactory,
  type AnchorWatcherHandle,
  type WatchedEntry,
  type WatchedEntryOptions,
  type WatchedLoad,
  type WatchedSourceHealth,
} from "./watched-source.js";
