// Durable only between committing an admitted deletion and completing its file cleanup.
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

type Binding = { kind: "temporary"; storageRoot: string } | { kind: "task"; storageRoot: string; workspaceKey: string };
const SCOPE = "scope = 'session_file_cleanup' and scope_id = ? and namespace = 'pending'";
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const invalid = () => new Error("Cannot verify pending session file cleanup.");

function validateIds(root: string, ids: unknown): asserts ids is string[] {
  if (!Array.isArray(ids) || ids.length > 10_000 || !ids.includes(root) || new Set(ids).size !== ids.length ||
      !ids.every((id) => typeof id === "string" && SAFE_ID.test(id))) throw invalid();
}

/** Called inside the deleting transaction. A collision with an existing tombstone must abort the purge. */
export function recordFileCleanup(db: DatabaseSync, root: string, ids: string[], binding: Binding): string {
  validateIds(root, ids);
  if (binding.kind === "temporary") {
    const reserve = db.prepare("insert into deleted_task_id(id) values (?)");
    for (const id of ids) reserve.run(id);
  }
  const value = JSON.stringify([binding.kind, digest(binding), randomUUID(), ids]);
  const token = digest([root, value]);
  const now = Date.now();
  db.prepare(`insert into local_setting(scope, scope_id, namespace, key, value, schema_version, time_created, time_updated)
    values ('session_file_cleanup', ?, 'pending', ?, ?, 1, ?, ?)`).run(root, token, value, now, now);
  return token;
}

/** Only deletion admission writes this scope. Reject corrupt, stale or incomplete sets before any file work. */
function readFileCleanup(db: DatabaseSync, root: string) {
  const rows = db.prepare(`select key, schema_version, case when length(value) <= 1400000 then value end as value
    from local_setting where ${SCOPE} limit 2`).all(root) as Array<{ key: string; value: string | null; schema_version: number }>;
  const row = rows[0];
  if (!row) return undefined;
  if (rows.length !== 1 || row.schema_version !== 1 || !row.value || row.key !== digest([root, row.value])) throw invalid();
  const parsed: unknown = JSON.parse(row.value);
  if (!Array.isArray(parsed) || parsed.length !== 4) throw invalid();
  const [kind, scope, , ids] = parsed;
  if (kind !== "temporary" && kind !== "task") throw invalid();
  validateIds(root, ids);
  const placeholders = ids.map(() => "?").join(",");
  const reserved = db.prepare(`select count(*) as total from deleted_task_id where id in (${placeholders})`).get(...ids);
  if (reserved?.total !== ids.length || db.prepare(`select 1 from session where id in (${placeholders}) limit 1`).get(...ids)) {
    throw invalid();
  }
  return { kind, scope, sessionIds: ids, fileCleanupToken: row.key };
}

export function pendingFileCleanup(db: DatabaseSync, root: string, binding: Binding) {
  const pending = readFileCleanup(db, root);
  if (!pending) return undefined;
  if (binding.kind !== pending.kind || pending.scope !== digest(binding)) throw invalid();
  return { sessionIds: pending.sessionIds, fileCleanupToken: pending.fileCleanupToken };
}

export function finishFileCleanup(db: DatabaseSync, root: string, token: string): void {
  db.exec("begin immediate");
  try {
    const pending = readFileCleanup(db, root);
    if (pending) {
      if (pending.fileCleanupToken !== token) throw invalid();
      if (pending.kind === "temporary") {
        const release = db.prepare("delete from deleted_task_id where id = ?");
        for (const id of pending.sessionIds) release.run(id);
      }
      db.prepare(`delete from local_setting where ${SCOPE} and key = ?`).run(root, token);
    }
    db.exec("commit");
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
}
