// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Chats being moved to the Trash (specs/recoverable-deletes.md): while the move runs the chat takes no input,
// so a message cannot be sent into a conversation that is about to leave. In-memory, per window.
import { useSyncExternalStore } from "react";

const deleting = new Set<string>();
const listeners = new Set<() => void>();

/** The key of one task: `workspaceIdentity?.trim() || workspacePath`, then the task id. */
export function taskDeletionKey(target: { workspacePath: string; workspaceIdentity?: string | null; taskId: string }): string {
  return `${target.workspaceIdentity?.trim() || target.workspacePath}\u0000${target.taskId}`;
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function beginTaskDeletion(key: string): void {
  if (deleting.has(key)) return;
  deleting.add(key);
  emit();
}

export function endTaskDeletion(key: string): void {
  if (deleting.delete(key)) emit();
}

export function isTaskDeleting(key: string): boolean {
  return deleting.has(key);
}

export function useTaskDeleting(key: string | null): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => (key !== null && deleting.has(key)),
    () => false,
  );
}
