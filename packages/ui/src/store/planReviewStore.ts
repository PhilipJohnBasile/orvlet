// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Which plan steps the user has reviewed and which they reopened for a fix (specs/plan-stepper.md), kept in
// localStorage by workspace identity and task id. A failed read or write leaves the in-memory state working.
import { create } from "zustand";

const STORAGE_KEY = "orvlet.planReview.v1";

export interface PlanReviewState {
  reviewed: string[];
  /** Step id -> "waiting" (still shows done) or "restarted" (agent has moved off done since the reopen). */
  reopened: Record<string, "waiting" | "restarted">;
}
export const EMPTY_PLAN_REVIEW: PlanReviewState = { reviewed: [], reopened: {} };

export function planReviewKey(workspaceKey: string, taskId: string): string {
  return `${workspaceKey}\u0000${taskId}`;
}

function readAll(): Record<string, PlanReviewState> {
  try {
    const parsed = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "{}") as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, PlanReviewState>) : {};
  } catch {
    return {};
  }
}

interface Store {
  byTask: Record<string, PlanReviewState>;
  set: (key: string, value: PlanReviewState) => void;
}

export const usePlanReviewStore = create<Store>((set, get) => ({
  byTask: readAll(),
  set: (key, value) => {
    const next = { ...get().byTask, [key]: value };
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Keep the in-memory state.
    }
    set({ byTask: next });
  },
}));
