// What a deleted task leaves in the desktop task index (specs/task-history-deletion.md). The row
// stays as a tombstone so the task cannot come back from a stale sync, but it keeps no text: the
// title, search text, sealed text and metadata are cleared (the update triggers drop the full-text
// entries and search vectors), held inbound messages are removed, and the freed space is zeroed.
import type { DatabaseSync } from "node:sqlite";
import type { OrvletTaskMeta } from "@orvlet/shared";

type Database = InstanceType<typeof DatabaseSync>;

const CHECKPOINT_ATTEMPTS = 10;
const CHECKPOINT_RETRY_MS = 25;

/**
 * The metadata a tombstone keeps: identity, kind and times, never text. `historyPurgePending`
 * stays true until the owning agent confirms the task's history is deleted.
 */
export function tombstoneMeta(meta: OrvletTaskMeta, historyPurgePending: boolean): OrvletTaskMeta {
  return {
    taskId: meta.taskId,
    traceId: meta.traceId,
    title: "",
    workspacePath: meta.workspacePath,
    ...(meta.workspaceIdentity ? { workspaceIdentity: meta.workspaceIdentity } : {}),
    ...(meta.workspacePurpose ? { workspacePurpose: meta.workspacePurpose } : {}),
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    mode: meta.mode,
    ...(meta.provider ? { provider: meta.provider } : {}),
    ...(meta.cronAutomationId ? { cronAutomationId: meta.cronAutomationId } : {}),
    ...(meta.offPeakTaskId ? { offPeakTaskId: meta.offPeakTaskId } : {}),
    ...(historyPurgePending ? { historyPurgePending: true } : {}),
  };
}

/** Rows of the deleted task that hold its text outside the tasks table. */
export function deleteTombstonedTaskContent(database: Database, workspaceKey: string, taskId: string): void {
  database
    .prepare("DELETE FROM task_cross_session_messages WHERE workspace_key = ? AND task_id = ?")
    .run(workspaceKey, taskId);
}

/**
 * After a tombstone's text was cleared: merge the full-text index so no segment keeps the old
 * words, then move the zeroed pages into the main file and truncate the log. secure_delete is on for
 * the connection. The checkpoint is best effort: another window reading the index can keep the log
 * until its next checkpoint.
 */
export function compactDeletedTaskContent(database: Database): { walCleared: boolean } {
  database.exec("INSERT INTO tasks_search_fts(tasks_search_fts) VALUES ('optimize')");
  for (let attempt = 0; attempt < CHECKPOINT_ATTEMPTS; attempt += 1) {
    const row = database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number } | undefined;
    if (!row || Number(row.busy) === 0) return { walCleared: true };
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, CHECKPOINT_RETRY_MS);
  }
  return { walCleared: false };
}
