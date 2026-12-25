// The window's context pins (specs/composer-context-pins.md, ledger row 1169), per workspace, mirrored
// to localStorage so they survive a reload. The composer and the editor both read this store; only the
// send path resolves a pin to content.
import { useEffect } from "react";
import { create } from "zustand";
import {
  CONTEXT_PIN_MAX,
  contextPinKey,
  readContextPins,
  writeContextPins,
  type ContextPin,
} from "./contextPins.js";

const storage = (): Storage | null => (typeof window === "undefined" ? null : window.localStorage);
const EMPTY: ContextPin[] = [];

interface ContextPinStore {
  pinsByWorkspace: Record<string, ContextPin[]>;
  loadedWorkspaces: Record<string, boolean>;
  ensureLoaded(workspacePath: string, workspaceKey: string): void;
  add(workspacePath: string, workspaceKey: string, pin: ContextPin): void;
  remove(workspacePath: string, workspaceKey: string, pinId: string): void;
}

function persist(workspacePath: string, workspaceKey: string, pins: readonly ContextPin[]): void {
  writeContextPins(storage(), workspacePath, workspaceKey, pins);
}

export const useContextPinStore = create<ContextPinStore>((set, get) => ({
  pinsByWorkspace: {},
  loadedWorkspaces: {},
  ensureLoaded(workspacePath, workspaceKey) {
    if (get().loadedWorkspaces[workspaceKey]) return;
    const pins = readContextPins(storage(), workspacePath, workspaceKey);
    set((state) => ({
      pinsByWorkspace: { ...state.pinsByWorkspace, [workspaceKey]: pins },
      loadedWorkspaces: { ...state.loadedWorkspaces, [workspaceKey]: true },
    }));
  },
  add(workspacePath, workspaceKey, pin) {
    get().ensureLoaded(workspacePath, workspaceKey);
    const current = get().pinsByWorkspace[workspaceKey] ?? EMPTY;
    const key = contextPinKey(pin);
    const next = [...current.filter((candidate) => contextPinKey(candidate) !== key), pin].slice(-CONTEXT_PIN_MAX);
    set((state) => ({ pinsByWorkspace: { ...state.pinsByWorkspace, [workspaceKey]: next } }));
    persist(workspacePath, workspaceKey, next);
  },
  remove(workspacePath, workspaceKey, pinId) {
    get().ensureLoaded(workspacePath, workspaceKey);
    const next = (get().pinsByWorkspace[workspaceKey] ?? EMPTY).filter((pin) => pin.id !== pinId);
    set((state) => ({ pinsByWorkspace: { ...state.pinsByWorkspace, [workspaceKey]: next } }));
    persist(workspacePath, workspaceKey, next);
  },
}));

/** The workspace's pins, loaded from localStorage on first use. */
export function useWorkspaceContextPins(workspacePath: string, workspaceKey: string): readonly ContextPin[] {
  const pins = useContextPinStore((state) => state.pinsByWorkspace[workspaceKey] ?? EMPTY);
  useEffect(() => {
    useContextPinStore.getState().ensureLoaded(workspacePath, workspaceKey);
  }, [workspacePath, workspaceKey]);
  return pins;
}

/** Removes one pin of a workspace (used outside React, e.g. a keyboard shortcut). */
export function removeContextPin(workspacePath: string, workspaceKey: string, pinId: string): void {
  useContextPinStore.getState().remove(workspacePath, workspaceKey, pinId);
}
