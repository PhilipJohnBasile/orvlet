import { create } from "zustand";
import {
  multiModelSelectionKey,
  nextMultiModelSelection,
} from "@/v4/fan-out/multiModelSelection.js";

/**
 * Row 3141 (specs/task-fan-out-row3141.md): the renderer's single owner of the new-task multi-model
 * selection. It is keyed by workspace identity and is never read by an existing task. Memory only.
 */
interface MultiModelSelectionState {
  byWorkspaceKey: Record<string, string[]>;
  selectionFor: (workspacePath: string, workspaceIdentity?: string) => string[];
  setSelection: (workspacePath: string, workspaceIdentity: string | undefined, values: readonly string[]) => void;
  gesture: (params: {
    workspacePath: string;
    workspaceIdentity?: string;
    currentModelValue: string;
    clickedValue: string;
    shift: boolean;
  }) => void;
  clear: (workspacePath: string, workspaceIdentity?: string) => void;
}

export const useMultiModelSelectionStore = create<MultiModelSelectionState>((set, get) => ({
  byWorkspaceKey: {},
  selectionFor: (workspacePath, workspaceIdentity) =>
    get().byWorkspaceKey[multiModelSelectionKey(workspacePath, workspaceIdentity)] ?? [],
  setSelection: (workspacePath, workspaceIdentity, values) => {
    const key = multiModelSelectionKey(workspacePath, workspaceIdentity);
    const next = [...new Set(values)];
    set((state) => {
      const byWorkspaceKey = { ...state.byWorkspaceKey };
      if (next.length >= 2) byWorkspaceKey[key] = next;
      else delete byWorkspaceKey[key];
      return { byWorkspaceKey };
    });
  },
  gesture: ({ workspacePath, workspaceIdentity, currentModelValue, clickedValue, shift }) => {
    const key = multiModelSelectionKey(workspacePath, workspaceIdentity);
    const selected = get().byWorkspaceKey[key] ?? [];
    const next = nextMultiModelSelection({
      selected,
      currentModelValue,
      clickedValue,
      shift,
    });
    set((state) => {
      const byWorkspaceKey = { ...state.byWorkspaceKey };
      if (next.length >= 2) byWorkspaceKey[key] = next;
      else delete byWorkspaceKey[key];
      return { byWorkspaceKey };
    });
  },
  clear: (workspacePath, workspaceIdentity) => {
    const key = multiModelSelectionKey(workspacePath, workspaceIdentity);
    set((state) => {
      if (!state.byWorkspaceKey[key]) return state;
      const byWorkspaceKey = { ...state.byWorkspaceKey };
      delete byWorkspaceKey[key];
      return { byWorkspaceKey };
    });
  },
}));
