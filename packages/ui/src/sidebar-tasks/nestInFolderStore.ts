// The task whose "Nest under a task in another folder" dialog is open (row 2566). The menu item only names the task;
// the one dialog mounted in the sidebar does the work, because a context menu unmounts when an item is chosen.
import type { OrvletTaskMeta } from "@orvlet/shared";
import { create } from "zustand";

interface NestInFolderState {
  task: OrvletTaskMeta | null;
  open: (task: OrvletTaskMeta) => void;
  close: () => void;
}

export const useNestInFolderStore = create<NestInFolderState>((set) => ({
  task: null,
  open: (task) => set({ task }),
  close: () => set({ task: null }),
}));
