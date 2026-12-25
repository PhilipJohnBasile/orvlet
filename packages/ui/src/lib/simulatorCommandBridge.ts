// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Command palette entries for the simulator toolbar (specs/clean-pro-ui.md phase 4b): the visible Device screen
// pane registers itself as the target while it shows a simulator, and the palette runs the same actions as the
// toolbar buttons through it. The pane owns the device; this module owns only "which pane is the target".
import { useSyncExternalStore } from "react";

export const SIMULATOR_COMMANDS = [
  "home",
  "lock",
  "volume_up",
  "volume_down",
  "rotate_left",
  "rotate_right",
  "screenshot",
  "record",
] as const;
export type SimulatorCommand = (typeof SIMULATOR_COMMANDS)[number];

type Target = (command: SimulatorCommand) => void;
let target: Target | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

/** The latest registered pane wins; unregistering an older pane never clears a newer one. */
export function registerSimulatorCommandTarget(next: Target): () => void {
  target = next;
  emit();
  return () => {
    if (target === next) {
      target = null;
      emit();
    }
  };
}

export function runSimulatorCommand(command: SimulatorCommand): void {
  target?.(command);
}

export function hasSimulatorCommandTarget(): boolean {
  return target !== null;
}

export function useSimulatorCommandAvailable(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    hasSimulatorCommandTarget,
    () => false,
  );
}
