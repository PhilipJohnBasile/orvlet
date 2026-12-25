import { useCallback, useSyncExternalStore } from "react";
import {
  DEFAULT_STATUS_BAR_ITEMS,
  STATUS_BAR_STORAGE_KEY,
  parseStatusBarItems,
  serializeStatusBarItems,
  type StatusBarItem,
} from "@/status-bar/statusBarModel.js";

/**
 * The task status bar's item choice (specs/status-bar.md): a per-profile preference in local
 * storage. One snapshot per window, owned here; other windows follow through the `storage` event,
 * which never fires in the writing window, so there is no broadcast loop.
 */

function storage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function read(): readonly StatusBarItem[] {
  try {
    return parseStatusBarItems(storage()?.getItem(STATUS_BAR_STORAGE_KEY));
  } catch {
    return DEFAULT_STATUS_BAR_ITEMS;
  }
}

let snapshot: readonly StatusBarItem[] | null = null;
const listeners = new Set<() => void>();

function current(): readonly StatusBarItem[] {
  snapshot ??= read();
  return snapshot;
}

function publish(next: readonly StatusBarItem[]): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent): void {
  if (event.key !== STATUS_BAR_STORAGE_KEY && event.key !== null) return;
  publish(read());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function useStatusBarItems(): {
  items: readonly StatusBarItem[];
  setItems: (items: readonly StatusBarItem[]) => void;
  reset: () => void;
} {
  const items = useSyncExternalStore(subscribe, current, current);
  const setItems = useCallback((next: readonly StatusBarItem[]) => {
    try {
      storage()?.setItem(STATUS_BAR_STORAGE_KEY, serializeStatusBarItems(next));
    } catch {
      // Storage may be unavailable; the choice then lasts for this window only.
    }
    publish(parseStatusBarItems(serializeStatusBarItems(next)));
  }, []);
  const reset = useCallback(() => {
    try {
      storage()?.removeItem(STATUS_BAR_STORAGE_KEY);
    } catch {
      // See above.
    }
    publish(DEFAULT_STATUS_BAR_ITEMS);
  }, []);
  return { items, setItems, reset };
}
