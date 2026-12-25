import { create } from "zustand";

export type DiffContentViewMode = "source" | "rendered";

interface DiffViewModeStoreState {
  mode: DiffContentViewMode;
  setMode: (mode: DiffContentViewMode) => void;
}

export const useDiffViewModeStore = create<DiffViewModeStoreState>((set) => ({
  mode: "source",
  setMode: (mode) => set({ mode }),
}));
