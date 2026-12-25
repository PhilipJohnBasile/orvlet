// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Last known open to-do count per task, kept in this window's local storage so passive reopen
// (specs/session-tab-strip.md) can tell a task with open to-dos from one that is merely old. The
// task list carries no to-do state, so the session pane records the count whenever it shows a plan.
// Keys use the workspace identity (`workspaceIdentity?.trim() || workspacePath`) so a remote
// workspace never merges with a local one of the same path. Bounded, local only, never synced.

export const TASK_OPEN_TODOS_STORAGE_KEY = "orvlet-task-open-todos:v1";
export const MAX_TASK_OPEN_TODO_ENTRIES = 300;

export function countOpenTodos(plan: ReadonlyArray<{ status: string }> | null | undefined): number {
  return (plan ?? []).filter((step) => step.status !== "completed").length;
}

type TodoStorage = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): TodoStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function entryKey(workspaceKey: string, taskId: string): string {
  return `${workspaceKey}\n${taskId}`;
}

function read(storage: TodoStorage | null): Record<string, number> {
  try {
    const raw = storage?.getItem(TASK_OPEN_TODOS_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isInteger(value) && value > 0) result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

/** Records the open count for a task; zero removes the entry. The oldest entries go past the bound. */
export function recordTaskOpenTodos(
  params: { workspacePath: string; workspaceIdentity?: string; taskId: string; plan: ReadonlyArray<{ status: string }> | null | undefined },
  storage: TodoStorage | null = defaultStorage(),
): void {
  if (!storage) return;
  const key = entryKey(params.workspaceIdentity?.trim() || params.workspacePath, params.taskId);
  const entries = read(storage);
  const count = countOpenTodos(params.plan);
  if ((entries[key] ?? 0) === count) return;
  delete entries[key];
  if (count > 0) entries[key] = count;
  const keys = Object.keys(entries);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_TASK_OPEN_TODO_ENTRIES))) delete entries[stale];
  try {
    storage.setItem(TASK_OPEN_TODOS_STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Storage can be full or blocked; the count is only a hint.
  }
}

/** Reads the last known open counts once, keyed by `workspaceKey\ntaskId`. */
export function readTaskOpenTodos(storage: TodoStorage | null = defaultStorage()): (workspaceKey: string, taskId: string) => number {
  const entries = read(storage);
  return (workspaceKey, taskId) => entries[entryKey(workspaceKey, taskId)] ?? 0;
}
