// Per-task annotations in the Host task index (specs/session-chapters.md, specs/suggested-tasks.md):
// user-pinned chapters and agent-suggested follow-up tasks. Every statement is scoped by the task's
// workspace key (`workspaceIdentity?.trim() || workspacePath`) and task id, so two workspaces that
// share a path never see each other's rows. Callers serialize writes per task (TaskIndexRepo).
import { randomUUID } from "node:crypto";
import {
  CHAPTER_PIN_LIMIT,
  SUGGESTED_TASK_OPEN_LIMIT,
  type ChapterPinRecord,
  type SuggestedTaskRecord,
  type SuggestedTaskStatus,
} from "@orvlet/shared";
import type { DatabaseSync } from "node:sqlite";

export type TaskAnnotationsDatabase = Pick<DatabaseSync, "prepare">;

export class TaskAnnotationLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskAnnotationLimitError";
  }
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function asNumber(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

export function listChapterPins(
  db: TaskAnnotationsDatabase,
  key: string,
  taskId: string,
): ChapterPinRecord[] {
  return db
    .prepare(
      `SELECT task_id, row_key, title, created_at FROM task_chapter_pins
       WHERE workspace_key = ? AND task_id = ? ORDER BY created_at ASC, row_key ASC`,
    )
    .all(key, taskId)
    .map((row) => ({
      taskId: asString(row.task_id),
      rowKey: asString(row.row_key),
      title: asString(row.title),
      createdAt: asNumber(row.created_at),
    }));
}

/** Pins (or renames) a chapter. Returns false when nothing changed. */
export function pinChapter(
  db: TaskAnnotationsDatabase,
  key: string,
  taskId: string,
  input: { rowKey: string; title: string },
  now: number,
): boolean {
  const existing = db
    .prepare(
      `SELECT title FROM task_chapter_pins WHERE workspace_key = ? AND task_id = ? AND row_key = ?`,
    )
    .get(key, taskId, input.rowKey);
  if (existing) {
    if (asString(existing.title) === input.title) return false;
    db.prepare(
      `UPDATE task_chapter_pins SET title = ? WHERE workspace_key = ? AND task_id = ? AND row_key = ?`,
    ).run(input.title, key, taskId, input.rowKey);
    return true;
  }
  const count = asNumber(
    db
      .prepare(`SELECT count(*) AS n FROM task_chapter_pins WHERE workspace_key = ? AND task_id = ?`)
      .get(key, taskId)?.n,
  );
  if (count >= CHAPTER_PIN_LIMIT) {
    throw new TaskAnnotationLimitError(`A task can have at most ${CHAPTER_PIN_LIMIT} pinned chapters.`);
  }
  db.prepare(
    `INSERT INTO task_chapter_pins (workspace_key, task_id, row_key, title, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(key, taskId, input.rowKey, input.title, now);
  return true;
}

/** Returns false when the message was not pinned. */
export function unpinChapter(
  db: TaskAnnotationsDatabase,
  key: string,
  taskId: string,
  rowKey: string,
): boolean {
  const result = db
    .prepare(`DELETE FROM task_chapter_pins WHERE workspace_key = ? AND task_id = ? AND row_key = ?`)
    .run(key, taskId, rowKey);
  return Number(result.changes) > 0;
}

function rowToSuggestion(row: Record<string, unknown>): SuggestedTaskRecord {
  const status = asString(row.status);
  const closedBy = asString(row.closed_by);
  const startedTaskId = row.started_task_id == null ? "" : asString(row.started_task_id);
  return {
    suggestionId: asString(row.suggestion_id),
    taskId: asString(row.task_id),
    toolCallId: asString(row.tool_call_id),
    title: asString(row.title),
    prompt: asString(row.prompt),
    reason: asString(row.reason),
    status: status === "started" || status === "dismissed" ? status : "open",
    ...(closedBy === "user" || closedBy === "agent" ? { closedBy } : {}),
    ...(startedTaskId ? { startedTaskId } : {}),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
  };
}

export function listSuggestedTasks(
  db: TaskAnnotationsDatabase,
  key: string,
  taskId: string,
): SuggestedTaskRecord[] {
  return db
    .prepare(
      `SELECT * FROM task_suggestions WHERE workspace_key = ? AND task_id = ?
       ORDER BY created_at ASC, suggestion_id ASC`,
    )
    .all(key, taskId)
    .map((row) => rowToSuggestion(row as Record<string, unknown>));
}

/**
 * Stores a suggestion. A replayed tool call (same toolCallId) returns the suggestion it already
 * created instead of adding a second one.
 */
export function insertSuggestedTask(
  db: TaskAnnotationsDatabase,
  key: string,
  taskId: string,
  input: { toolCallId: string; title: string; prompt: string; reason: string },
  now: number,
): { suggestionId: string; created: boolean } {
  const replay = db
    .prepare(
      `SELECT suggestion_id FROM task_suggestions
       WHERE workspace_key = ? AND task_id = ? AND tool_call_id = ?`,
    )
    .get(key, taskId, input.toolCallId);
  if (replay) return { suggestionId: asString(replay.suggestion_id), created: false };
  const open = asNumber(
    db
      .prepare(
        `SELECT count(*) AS n FROM task_suggestions
         WHERE workspace_key = ? AND task_id = ? AND status = 'open'`,
      )
      .get(key, taskId)?.n,
  );
  if (open >= SUGGESTED_TASK_OPEN_LIMIT) {
    throw new TaskAnnotationLimitError(
      `This task already has ${SUGGESTED_TASK_OPEN_LIMIT} open suggestions; withdraw one first.`,
    );
  }
  const suggestionId = `sug_${randomUUID()}`;
  db.prepare(
    `INSERT INTO task_suggestions (workspace_key, task_id, suggestion_id, tool_call_id, title, prompt,
       reason, status, closed_by, started_task_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, ?, ?)`,
  ).run(key, taskId, suggestionId, input.toolCallId, input.title, input.prompt, input.reason, now, now);
  return { suggestionId, created: true };
}

/**
 * Closes an open suggestion. Only `open` moves; a started or dismissed suggestion stays as it is,
 * so a late agent withdrawal can never undo the user's Start task.
 */
export function closeSuggestedTask(
  db: TaskAnnotationsDatabase,
  key: string,
  taskId: string,
  suggestionId: string,
  close: { status: Exclude<SuggestedTaskStatus, "open">; closedBy: "user" | "agent"; startedTaskId?: string },
  now: number,
): "closed" | "already_closed" | "not_found" {
  const row = db
    .prepare(
      `SELECT status FROM task_suggestions WHERE workspace_key = ? AND task_id = ? AND suggestion_id = ?`,
    )
    .get(key, taskId, suggestionId);
  if (!row) return "not_found";
  if (asString(row.status) !== "open") return "already_closed";
  db.prepare(
    `UPDATE task_suggestions SET status = ?, closed_by = ?, started_task_id = ?, updated_at = ?
     WHERE workspace_key = ? AND task_id = ? AND suggestion_id = ? AND status = 'open'`,
  ).run(close.status, close.closedBy, close.startedTaskId ?? null, now, key, taskId, suggestionId);
  return "closed";
}

/** Removes a deleted task's annotations. */
export function deleteTaskAnnotations(db: TaskAnnotationsDatabase, key: string, taskId: string): void {
  db.prepare(`DELETE FROM task_chapter_pins WHERE workspace_key = ? AND task_id = ?`).run(key, taskId);
  db.prepare(`DELETE FROM task_suggestions WHERE workspace_key = ? AND task_id = ?`).run(key, taskId);
}
