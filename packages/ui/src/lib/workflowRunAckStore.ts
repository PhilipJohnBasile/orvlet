// Confirmed workflow run.
// The running line will be suspended until the user opens the session —
// no timer, no settledAt time; only this is the limit,
// Persisting the runId set: when the session is opened, all run pieces that had finished at that time are put into localStorage;
// The phone remote uses the same code and its own storage in its browser.
import { useMemo, useSyncExternalStore } from "react";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const WORKFLOW_RUN_ACK_STORAGE_KEY = "orvlet-workflow-run-acknowledged";
/** The collection limit; evict the oldest confirmed first. 256 is far more than the number of finished runs any session list has hanging at the same time. */
const WORKFLOW_RUN_ACK_LIMIT = 256;

interface WorkflowRunAckStore {
  isAcknowledged(runId: string): boolean;
  acknowledge(runIds: readonly string[]): void;
  subscribe(listener: () => void): () => void;
  /** Version: incremented by 1 on every collection change; used by useSyncExternalStore and for comparison. */
  getVersion(): number;
}

function readStored(storage: StorageLike | null): string[] {
  if (storage === null) return [];
  try {
    const raw = storage.getItem(WORKFLOW_RUN_ACK_STORAGE_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string");
  } catch {
    return [];
  }
}

function createWorkflowRunAckStore(storage: StorageLike | null): WorkflowRunAckStore {
  // Insertion order = confirmation order; Set iteration order guarantees first eviction.
  const acknowledged = new Set<string>(readStored(storage).slice(-WORKFLOW_RUN_ACK_LIMIT));
  const listeners = new Set<() => void>();
  let version = 0;
  const persist = () => {
    if (storage === null) return;
    try {
      storage.setItem(WORKFLOW_RUN_ACK_STORAGE_KEY, JSON.stringify([...acknowledged]));
    } catch {
      // Storage unavailable (private mode, quota): this session remains valid and is simply not reopened.
    }
  };
  return {
    isAcknowledged: (runId) => acknowledged.has(runId),
    acknowledge: (runIds) => {
      let changed = false;
      for (const runId of runIds) {
        if (acknowledged.has(runId)) continue;
        acknowledged.add(runId);
        changed = true;
      }
      if (!changed) return;
      while (acknowledged.size > WORKFLOW_RUN_ACK_LIMIT) {
        const oldest = acknowledged.values().next().value;
        if (oldest === undefined) break;
        acknowledged.delete(oldest);
      }
      version += 1;
      persist();
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getVersion: () => version,
  };
}

function getBrowserStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

let defaultStore: WorkflowRunAckStore | null = null;

export function getWorkflowRunAckStore(): WorkflowRunAckStore {
  defaultStore ??= createWorkflowRunAckStore(getBrowserStorage());
  return defaultStore;
}

/** Subscribes to confirm the collection version; returns a version reference that changes, and the caller recalculates row choices based on it. */
export function useWorkflowRunAcknowledged(): (runId: string) => boolean {
  const store = getWorkflowRunAckStore();
  const version = useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion);
  // The version reference: the caller puts it in a useMemo dependency, so collection and choice changes are recalculated.
  return useMemo(() => (runId: string) => store.isAcknowledged(runId), [store, version]);
}
