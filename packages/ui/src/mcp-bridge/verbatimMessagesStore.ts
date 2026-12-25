// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Window-owned bounded in-memory store for mid-turn verbatim Markdown messages delivered via
// `send_to_user` / `tasks.sendToUser` (specs/mcp-server-mode.md, WS-2A).
// Keyed strictly by composite `(workspaceKey, taskId)` where workspaceKey is
// `workspaceIdentity?.trim() || workspacePath` so tasks on different hosts never collide.
import { useSyncExternalStore } from "react";

export interface VerbatimUserMessage {
  messageId: string;
  taskId: string;
  workspace: string;
  sender: string;
  message: string;
  sentAt: number;
}

const MAX_MESSAGES_PER_TASK = 50;
const MAX_TRACKED_TASKS = 200;
const EMPTY_MESSAGES: readonly VerbatimUserMessage[] = [];

const store = new Map<string, VerbatimUserMessage[]>();
const listeners = new Set<() => void>();
let sequence = 0;

function emit(): void {
  for (const listener of listeners) listener();
}

function compositeKey(workspace: string, taskId: string): string {
  return `${workspace}\u0000${taskId}`;
}

function createMessageId(): string {
  sequence += 1;
  const random =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${sequence}`;
  return `verbatim-${random}`;
}

export function appendVerbatimMessage(input: {
  workspace: string;
  taskId: string;
  sender: string;
  message: string;
  sentAt?: number;
}): VerbatimUserMessage {
  const key = compositeKey(input.workspace, input.taskId);
  const existing = store.get(key) ?? [];
  const entry: VerbatimUserMessage = {
    messageId: createMessageId(),
    taskId: input.taskId,
    workspace: input.workspace,
    sender: input.sender.replace(/\s+/gu, " ").trim().slice(0, 100) || "Another app",
    message: input.message,
    sentAt: input.sentAt ?? Date.now(),
  };
  const next = [...existing, entry];
  if (next.length > MAX_MESSAGES_PER_TASK) {
    next.splice(0, next.length - MAX_MESSAGES_PER_TASK);
  }
  store.delete(key);
  store.set(key, next);
  while (store.size > MAX_TRACKED_TASKS) {
    const oldestKey = store.keys().next().value;
    if (oldestKey === undefined) break;
    store.delete(oldestKey);
  }
  emit();
  return entry;
}

export function dismissVerbatimMessage(workspace: string, taskId: string, messageId: string): boolean {
  const key = compositeKey(workspace, taskId);
  const existing = store.get(key);
  if (!existing) return false;
  const filtered = existing.filter((item) => item.messageId !== messageId);
  if (filtered.length === existing.length) return false;
  if (filtered.length === 0) store.delete(key);
  else store.set(key, filtered);
  emit();
  return true;
}

export function getVerbatimMessages(workspace: string | null | undefined, taskId: string | null | undefined): readonly VerbatimUserMessage[] {
  if (!workspace || !taskId) return EMPTY_MESSAGES;
  return store.get(compositeKey(workspace, taskId)) ?? EMPTY_MESSAGES;
}

/** Clears all transient mid-turn verbatim messages (e.g. when the MCP bridge is turned off). */
export function resetVerbatimMessages(): void {
  if (store.size === 0) return;
  store.clear();
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useVerbatimMessages(
  workspace: string | null | undefined,
  taskId: string | null | undefined,
): readonly VerbatimUserMessage[] {
  return useSyncExternalStore(
    subscribe,
    () => getVerbatimMessages(workspace, taskId),
    () => EMPTY_MESSAGES,
  );
}
