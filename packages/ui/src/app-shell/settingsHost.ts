import { useSyncExternalStore } from "react";

/**
 * The element inside the workspace shell's content column that hosts Settings and Models, so the app sidebar stays
 * the one sidebar on every destination (DESIGN.md "Shell and pages"). The shell registers it; the settings layer
 * portals into it. It is a window-level singleton: one shell per window.
 */
let hostElement: HTMLElement | null = null;
const listeners = new Set<() => void>();

export function registerSettingsHost(element: HTMLElement | null): void {
  if (hostElement === element) return;
  hostElement = element;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSettingsHost(): HTMLElement | null {
  return useSyncExternalStore(subscribe, () => hostElement, () => null);
}
