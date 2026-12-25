import { create } from "zustand";

/**
 * Change signal for task cost readers outside the conversation pane (specs/model-cost-and-budgets.md).
 * The pane that owns the session bumps it when the session's recorded usage changed; readers re-read
 * the usage store. It carries no usage itself, so the usage store stays the single source.
 */
interface TaskCostRefreshState {
  versionBySessionId: Record<string, number>;
  bump: (sessionId: string) => void;
}

export const useTaskCostRefreshStore = create<TaskCostRefreshState>((set) => ({
  versionBySessionId: {},
  bump: (sessionId) =>
    set((state) => ({
      versionBySessionId: {
        ...state.versionBySessionId,
        [sessionId]: (state.versionBySessionId[sessionId] ?? 0) + 1,
      },
    })),
}));
