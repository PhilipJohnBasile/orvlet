import { useCallback, useSyncExternalStore } from "react";
import {
  SIDEBAR_CUSTOMIZATION_STORAGE_KEY,
  readSidebarCustomization,
  resetSidebarCustomization,
  writeSidebarCustomization,
  type SidebarCustomization,
  type SidebarCustomizationStorage,
} from "@/lib/sidebarCustomization.js";

/**
 * The sidebar customization of this profile (specs/sidebar-organization.md). One in-memory
 * snapshot per window, owned here; writes go to local storage and other windows follow through the
 * `storage` event (which never fires in the writing window, so there is no broadcast loop).
 */

function browserStorage(): SidebarCustomizationStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

let snapshot: SidebarCustomization | null = null;
const listeners = new Set<() => void>();

function current(): SidebarCustomization {
  snapshot ??= readSidebarCustomization(browserStorage());
  return snapshot;
}

function publish(next: SidebarCustomization): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent): void {
  if (event.key !== SIDEBAR_CUSTOMIZATION_STORAGE_KEY && event.key !== null) return;
  publish(readSidebarCustomization(browserStorage()));
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function useSidebarCustomization(): {
  customization: SidebarCustomization;
  update: (change: (value: SidebarCustomization) => SidebarCustomization) => void;
  reset: () => void;
} {
  const customization = useSyncExternalStore(subscribe, current, current);
  const update = useCallback((change: (value: SidebarCustomization) => SidebarCustomization) => {
    publish(writeSidebarCustomization(browserStorage(), change(current())));
  }, []);
  const reset = useCallback(() => {
    publish(resetSidebarCustomization(browserStorage()));
  }, []);
  return { customization, update, reset };
}
