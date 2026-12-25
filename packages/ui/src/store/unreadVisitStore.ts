// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Tasks the user marked unread by hand (specs/notification-center.md, "Result acknowledged by being seen"): the
// mark stays lit through the visit that was open when it was made and clears on the next one. Not persisted:
// after a restart a hand-marked task clears like any other unread mark once its result is seen.
import { create } from "zustand";

/** Task ids are unique across workspaces, and one task can reach this store under different path spellings. */
export function unreadVisitKey(_workspaceKey: string, taskId: string): string {
  return taskId;
}

interface Store {
  byTask: Record<string, { visitEnded: boolean }>;
  markByHand: (key: string) => void;
  endVisit: (key: string) => void;
  forget: (key: string) => void;
}

export const useUnreadVisitStore = create<Store>((set, get) => ({
  byTask: {},
  markByHand: (key) => set({ byTask: { ...get().byTask, [key]: { visitEnded: false } } }),
  endVisit: (key) => {
    if (!get().byTask[key] || get().byTask[key]!.visitEnded) return;
    set({ byTask: { ...get().byTask, [key]: { visitEnded: true } } });
  },
  forget: (key) => {
    if (!get().byTask[key]) return;
    const next = { ...get().byTask };
    delete next[key];
    set({ byTask: next });
  },
}));

/** Call where the user marks a task unread from a menu. */
export function markTaskUnreadByHand(workspaceKey: string, taskId: string): void {
  useUnreadVisitStore.getState().markByHand(unreadVisitKey(workspaceKey, taskId));
}
