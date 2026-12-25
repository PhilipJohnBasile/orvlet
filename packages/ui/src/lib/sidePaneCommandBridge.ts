// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Command palette entries for the side pane's own actions (specs/clean-pro-ui.md, 4a follow-up): the visible side pane
// registers itself as the target, and the palette runs the same actions as the pane's overflow menu through it.
// Every pane action that can leave the tab strip (narrow panes) therefore stays reachable from the palette.
import { useSyncExternalStore } from "react";

export const SIDE_PANE_COMMANDS = ["open-surface", "tab-overview", "split-right", "split-down"] as const;
export type SidePaneCommand = (typeof SIDE_PANE_COMMANDS)[number];

type Target = (command: SidePaneCommand) => void;
let target: Target | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

/** The latest registered pane wins; unregistering an older pane never clears a newer one. */
export function registerSidePaneCommandTarget(next: Target): () => void {
  target = next;
  emit();
  return () => {
    if (target === next) {
      target = null;
      emit();
    }
  };
}

export function runSidePaneCommand(command: SidePaneCommand): void {
  target?.(command);
}

export function hasSidePaneCommandTarget(): boolean {
  return target !== null;
}

export function useSidePaneCommandAvailable(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    hasSidePaneCommandTarget,
    () => false,
  );
}
