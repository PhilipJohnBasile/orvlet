import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { pendingFileCleanup, recordFileCleanup } from "./session-file-cleanup.js";

/**
 * Hard delete of a temporary chat (specs/temporary-chat.md): the session, its child sessions and every
 * row in any table that references them, with SQLite secure_delete so freed pages are zeroed, followed
 * by a WAL checkpoint so the deleted content does not linger in the write-ahead log.
 *
 * Only temporary sessions are ever passed here; ordinary task history is never hard-deleted.
 */
const SESSION_REFERENCE_COLUMNS = ["session_id", "parent_session_id", "child_session_id"] as const;

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

/** The session and every descendant (subagents, workflow children), breadth first. */
function collectSessionTree(db: DatabaseSync, rootId: string): string[] {
  const ids = new Set<string>([rootId]);
  let frontier = [rootId];
  while (frontier.length > 0) {
    const rows = db
      .prepare(`select id from session where parent_id in (${placeholders(frontier.length)})`)
      .all(...(frontier as SQLInputValue[])) as Array<{ id: string }>;
    const linked = tableExists(db, "session_task_link")
      ? (db
          .prepare(
            `select child_session_id as id from session_task_link where parent_session_id in (${placeholders(frontier.length)})`,
          )
          .all(...(frontier as SQLInputValue[])) as Array<{ id: string | null }>)
      : [];
    frontier = [...rows, ...linked]
      .map((row) => row.id)
      .filter((id): id is string => typeof id === "string" && !ids.has(id));
    for (const id of frontier) ids.add(id);
    if (ids.size > 10_000) throw new Error("This temporary chat has too many child sessions to purge safely.");
  }
  return [...ids];
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(
    db.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(name),
  );
}

export interface PurgeSessionsResult {
  sessionIds: string[];
  deletedRows: number;
  fileCleanupToken?: string;
}

/**
 * Zero freed space for the whole connection. Without it, the old version of a row that was updated in
 * place (a tool part going from running to done) stays in the page's free space, and a later delete
 * cannot reach it. Freed pages and cells are overwritten, so a purged temporary chat leaves no bytes.
 */
export function enableSecureDelete(db: DatabaseSync): void {
  db.exec("pragma secure_delete = on");
}

export function purgeSessionTree(db: DatabaseSync, rootSessionId: string, options?: { storageRoot: string }): PurgeSessionsResult {
  enableSecureDelete(db);
  let deletedRows = 0;
  let sessionIds: string[] = [];
  const binding = options && { kind: "temporary" as const, storageRoot: options.storageRoot };
  let fileCleanupToken: string | undefined;
  db.exec("begin immediate");
  try {
    const pending = binding && pendingFileCleanup(db, rootSessionId, binding);
    if (pending) {
      db.exec("commit");
      checkpointWalOrThrow(db);
      return { ...pending, deletedRows: 0 };
    }
    sessionIds = collectSessionTree(db, rootSessionId);
    const tables = (
      db
        .prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'")
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    for (const table of tables) {
      if (table === "session") continue;
      const columns = new Set(
        (db.prepare(`pragma table_info(${quoteIdentifier(table)})`).all() as Array<{ name: string }>).map(
          (column) => column.name,
        ),
      );
      for (const column of SESSION_REFERENCE_COLUMNS) {
        if (!columns.has(column)) continue;
        const result = db
          .prepare(
            `delete from ${quoteIdentifier(table)} where ${quoteIdentifier(column)} in (${placeholders(sessionIds.length)})`,
          )
          .run(...(sessionIds as SQLInputValue[]));
        deletedRows += Number(result.changes);
      }
    }
    const result = db
      .prepare(`delete from session where id in (${placeholders(sessionIds.length)})`)
      .run(...(sessionIds as SQLInputValue[]));
    deletedRows += Number(result.changes);
    if (binding) fileCleanupToken = recordFileCleanup(db, rootSessionId, sessionIds, binding);
    db.exec("commit");
  } catch (error) {
    if (db.isTransaction) db.exec("rollback");
    throw error;
  }
  // Move the zeroed pages into the main file and truncate the WAL, so no copy of the deleted rows remains.
  checkpointWalOrThrow(db);
  return { sessionIds, deletedRows, ...(fileCleanupToken ? { fileCleanupToken } : {}) };
}

const CHECKPOINT_ATTEMPTS = 20;
const CHECKPOINT_RETRY_MS = 50;

/**
 * `wal_checkpoint(TRUNCATE)` reports `busy` instead of failing when another connection (another
 * window's agent process) is reading. Retries briefly; if the log still cannot be cleared it throws,
 * so the caller keeps the temporary-session marker and the next sweep purges again.
 */
/**
 * One attempt series at moving the write-ahead log into the main file and truncating it; false when
 * another process kept reading throughout (the next checkpoint clears it).
 */
export function tryCheckpointWal(db: DatabaseSync): boolean {
  for (let attempt = 0; attempt < CHECKPOINT_ATTEMPTS; attempt += 1) {
    const row = db.prepare("pragma wal_checkpoint(TRUNCATE)").get() as { busy?: number } | undefined;
    if (!row || Number(row.busy) === 0) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, CHECKPOINT_RETRY_MS);
  }
  return false;
}

function checkpointWalOrThrow(db: DatabaseSync): void {
  for (let attempt = 0; attempt < CHECKPOINT_ATTEMPTS; attempt += 1) {
    const row = db.prepare("pragma wal_checkpoint(TRUNCATE)").get() as { busy?: number } | undefined;
    if (!row || Number(row.busy) === 0) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, CHECKPOINT_RETRY_MS);
  }
  throw new Error("The session database log is in use by another process; the purge will be retried.");
}
