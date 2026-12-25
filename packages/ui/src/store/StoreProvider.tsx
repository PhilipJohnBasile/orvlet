/**
 * StoreProvider — Initializes the Zustand store and provides it via React Context.
 *
 * At the application root, connects broadcastService to synchronize window state.
 */
import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useStore } from "zustand";
import type { IBroadcastService } from "@orvlet/services";
import { createOrvletStore, type OrvletStore, type OrvletState } from "./index.js";

// Exported Context so tests can inject a store instance directly (e.g. with inter-window broadcast disabled).
const StoreContext = createContext<OrvletStore | null>(null);

export function StoreProvider({
  broadcastService,
  children,
}: {
  broadcastService: IBroadcastService;
  children: ReactNode;
}) {
  // Create the store only on first render to avoid repeated HMR subscriptions
  const storeRef = useRef<OrvletStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = createOrvletStore(broadcastService);
  }

  return <StoreContext.Provider value={storeRef.current}>{children}</StoreContext.Provider>;
}

/**
 * Hook to consume the Zustand store
 *
 * Usage:
 *   const theme = useOrvletStore(s => s.theme);
 *   const setTheme = useOrvletStore(s => s.setTheme);
 */
export function useOrvletStore<T>(selector: (state: OrvletState) => T): T {
  const store = useContext(StoreContext);
  if (!store) {
    throw new Error("useOrvletStore must be in StoreProvider Internal use");
  }
  return useStore(store, selector);
}

/**
 * The default fallback version of useOrvletStore (the store and selector fallback values).
 *
 * Use case: host components (PermissionDialog / each markdown window) are responsible for taking
 * theme / codePreviewSettings from the store, then injecting them via props into pure display components. These hosts are often in unit tests
 * without a Provider rendering directly with renderToStaticMarkup; at this time the returned defaultValue must not cause errors,
 * and not touching the component's store keeps its constraints consistent; the real application root must mount StoreProvider to get real values.
 *
 * Note: the value returned by the selector and defaultValue must both be referentially stable, otherwise it will cause infinite re-renders.
 */
export function useOrvletStoreWithDefault<T>(
  selector: (state: OrvletState) => T,
  defaultValue: T,
): T {
  const store = useContext(StoreContext);
  const subscribe = useCallback(
    (onStoreChange: () => void) => (store ? store.subscribe(onStoreChange) : () => {}),
    [store],
  );
  const getSnapshot = () => (store ? selector(store.getState()) : defaultValue);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
