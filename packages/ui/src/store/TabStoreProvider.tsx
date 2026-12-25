/**
 * TabStoreProvider — creates the Tab Zustand store and provides it through React Context
 *
 * Each window independently owns its tab state; it is not broadcast across windows.
 */
import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { useStore } from "zustand";
import { shouldExposeE2EStoreBridge } from "@/lib/e2eStoreBridge.js";
import { createTabStore, type TabStore, type TabStoreState } from "./tabStore.js";

declare global {
  interface Window {
    __orvletTabStoreE2E?: TabStore;
  }
}

const TabStoreContext = createContext<TabStore | null>(null);
const fallbackTabStore = createTabStore(null);

export function TabStoreProvider({ children }: { children: ReactNode }) {
  // Create the store only on first render, to avoid repeated creation under HMR
  const storeRef = useRef<TabStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = createTabStore();
  }

  useEffect(() => {
    if (!shouldExposeE2EStoreBridge() || !storeRef.current) {
      return;
    }

    const store = storeRef.current;
    // V4 draft has no taskId; in E2E, activeTaskId=null means reviewing the workspace,
    // The multi-workspace setup will come later; only in E2E do we build the helper that exposes the store for current-window navigation
    // Read the current draft via workspaceIdentity?.trim() || workspacePath.
    window.__orvletTabStoreE2E = store;
    return () => {
      if (window.__orvletTabStoreE2E === store) {
        delete window.__orvletTabStoreE2E;
      }
    };
  }, []);

  return <TabStoreContext.Provider value={storeRef.current}>{children}</TabStoreContext.Provider>;
}

/**
 * Hook for consuming the Tab store
 *
 * Usage:
 *   const tabs = useTabStore(s => s.tabs);
 *   const addTab = useTabStore(s => s.addTab);
 */
export function useTabStore<T>(selector: (state: TabStoreState) => T): T {
  const store = useContext(TabStoreContext);
  if (!store) {
    throw new Error("useTabStore must be in TabStoreProvider Internal use");
  }
  return useStore(store, selector);
}

/** For display components rendered independently; with no Root provider it returns an empty tab state. */
export function useOptionalTabStore<T>(selector: (state: TabStoreState) => T): T {
  const store = useContext(TabStoreContext);
  return useStore(store ?? fallbackTabStore, selector);
}

/**
 * Get the raw reference of the tab store (do not use it in React; use it for useEffect subscriptions)
 */
export function useTabStoreApi(): TabStore {
  const store = useContext(TabStoreContext);
  if (!store) {
    throw new Error("useTabStoreApi must be in TabStoreProvider Internal use");
  }
  return store;
}
