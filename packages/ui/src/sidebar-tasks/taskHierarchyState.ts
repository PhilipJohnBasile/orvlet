import { create } from "zustand";

/**
 * Which parents of nested tasks the user collapsed in the task list (specs/nested-sessions-hierarchy.md).
 * Window-local view state: parents start expanded, and it is not saved.
 */
interface TaskHierarchyExpansionState {
  collapsedParentIds: Set<string>;
  isExpanded: (parentTaskId: string) => boolean;
  toggleExpanded: (parentTaskId: string) => void;
  setExpanded: (parentTaskId: string, expanded: boolean) => void;
  expandAll: () => void;
}

export const useTaskHierarchyExpansionStore = create<TaskHierarchyExpansionState>((set, get) => ({
  collapsedParentIds: new Set<string>(),

  isExpanded: (parentTaskId: string) => {
    return !get().collapsedParentIds.has(parentTaskId);
  },

  toggleExpanded: (parentTaskId: string) => {
    set((state) => {
      const next = new Set(state.collapsedParentIds);
      if (next.has(parentTaskId)) {
        next.delete(parentTaskId);
      } else {
        next.add(parentTaskId);
      }
      return { collapsedParentIds: next };
    });
  },

  setExpanded: (parentTaskId: string, expanded: boolean) => {
    set((state) => {
      const next = new Set(state.collapsedParentIds);
      if (expanded) {
        next.delete(parentTaskId);
      } else {
        next.add(parentTaskId);
      }
      return { collapsedParentIds: next };
    });
  },

  expandAll: () => {
    set({ collapsedParentIds: new Set<string>() });
  },
}));
