// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Plan items the user added to a task while the agent works (specs/shared-plan.md). They are stored with
// the user's other local data in localStorage, keyed by workspace identity and task id, so a reload keeps
// them; a failed read or write leaves the in-memory list working.
import { create } from "zustand";
import type { SharedPlanItem } from "@orvlet/shared/shared-plan";

const STORAGE_KEY = "orvlet.userPlanItems.v1";

export function userPlanKey(workspaceKey: string, taskId: string): string {
  return `${workspaceKey}\u0000${taskId}`;
}

function readAll(): Record<string, SharedPlanItem[]> {
  try {
    const parsed = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "{}") as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, SharedPlanItem[]>) : {};
  } catch {
    return {};
  }
}

function writeAll(value: Record<string, SharedPlanItem[]>): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    // Private mode or quota: keep the in-memory list.
  }
}

interface UserPlanState {
  byTask: Record<string, SharedPlanItem[]>;
  set: (key: string, items: SharedPlanItem[]) => void;
}

export const useUserPlanStore = create<UserPlanState>((set, get) => ({
  byTask: readAll(),
  set: (key, items) => {
    const next = { ...get().byTask, [key]: items };
    if (items.length === 0) delete next[key];
    writeAll(next);
    set({ byTask: next });
  },
}));
