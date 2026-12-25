// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Step identity across re-plans (specs/plan-step-identity.md, ledger row 2159): a re-submitted TodoWrite
// list is matched to the stored one by step text, so a step keeps its id, finished work and notes; starting a
// step pauses the one that was in progress; and the result reminds the agent when open steps exist but none is
// in progress. Pure: the handler stores what this returns.
import { createHash } from "node:crypto";
import type { TodoItem } from "@orvlet/contracts";

export interface TodoReconcileResult {
  todos: TodoItem[];
  /** Contents of the steps demoted to pending because another step was started. */
  paused: string[];
  /** Present when open steps exist but none is in progress. */
  reminder?: string;
}

const PAUSED_NOTE_MAX = 500;

/** The text a step is matched by: trimmed, whitespace collapsed, case ignored. */
export function normalizeStepKey(content: string): string {
  return content.trim().replace(/\s+/gu, " ").toLowerCase();
}

/** A stable id from the step text; a repeated text gets a numbered suffix (see `reconcileTodoWrite`). */
export function stepIdFor(content: string, occurrence = 0): string {
  const base = `s_${createHash("sha256").update(normalizeStepKey(content)).digest("hex").slice(0, 10)}`;
  return occurrence === 0 ? base : `${base}_${occurrence + 1}`;
}

export function reconcileTodoWrite(existing: readonly TodoItem[], incoming: readonly TodoItem[]): TodoReconcileResult {
  // Existing steps by text key; a repeated text matches in order.
  const byKey = new Map<string, TodoItem[]>();
  for (const [index, item] of existing.entries()) {
    const key = normalizeStepKey(item.content);
    byKey.set(key, [...(byKey.get(key) ?? []), { ...item, id: item.id ?? stepIdFor(item.content, occurrenceBefore(existing, index)) }]);
  }
  const seen = new Map<string, number>();
  const merged = incoming.map((item, index): { item: TodoItem; previous?: TodoItem } => {
    const key = normalizeStepKey(item.content);
    const occurrence = occurrenceBefore(incoming, index);
    const previous = byKey.get(key)?.shift();
    seen.set(key, (seen.get(key) ?? 0) + 1);
    const id = previous?.id ?? item.id ?? stepIdFor(item.content, occurrence);
    // Finished or started work survives a re-plan that sends the step as pending again.
    const status = item.status === "pending" && previous && previous.status !== "pending" ? previous.status : item.status;
    const next: TodoItem = {
      content: item.content,
      status,
      priority: item.priority,
      id,
      ...(item.summary ?? previous?.summary ? { summary: (item.summary ?? previous?.summary)! } : {}),
      ...(item.verification ?? previous?.verification ? { verification: (item.verification ?? previous?.verification)! } : {}),
      ...(previous?.note && status === previous.status ? { note: previous.note } : {}),
    };
    return previous ? { item: next, previous } : { item: next };
  });

  // Starting one step pauses the step that was in progress.
  const started = merged.filter((entry) => entry.item.status === "in_progress" && entry.previous?.status !== "in_progress");
  const paused: string[] = [];
  if (started.length === 1) {
    const startedContent = started[0]!.item.content;
    for (const entry of merged) {
      if (entry.item === started[0]!.item) continue;
      if (entry.item.status === "in_progress" && entry.previous?.status === "in_progress") {
        entry.item = {
          ...entry.item,
          status: "pending",
          note: `Paused when "${startedContent}" was started.`.slice(0, PAUSED_NOTE_MAX),
        };
        paused.push(entry.item.content);
      }
    }
  }
  const todos = merged.map((entry) => entry.item);
  const open = todos.filter((todo) => todo.status !== "completed");
  const inProgress = todos.filter((todo) => todo.status === "in_progress");
  const reminder =
    open.length > 0 && inProgress.length === 0
      ? `${open.length} ${open.length === 1 ? "step is" : "steps are"} still open but none is in progress. Mark the next step in_progress before you start on it, or mark the open steps completed if they are done.`
      : undefined;
  return { todos, paused, ...(reminder ? { reminder } : {}) };
}

function occurrenceBefore(list: readonly TodoItem[], index: number): number {
  const key = normalizeStepKey(list[index]!.content);
  let count = 0;
  for (let i = 0; i < index; i += 1) if (normalizeStepKey(list[i]!.content) === key) count += 1;
  return count;
}
