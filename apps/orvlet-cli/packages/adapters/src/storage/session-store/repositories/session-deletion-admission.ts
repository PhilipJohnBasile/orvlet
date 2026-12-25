import { registerTaskStoreConnectionAdmission } from "@orvlet/shared/node";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { TaskFileCleanupRequest } from "@orvlet/contracts";
import { pendingFileCleanup, recordFileCleanup } from "./session-file-cleanup.js";

const WRITERS = "task_connection_owner";
const DELETED = "deleted_task_id";
const MAX_TREE = 10_000;
const GUARD_GENERATION = 3;
const deletingConnections = new WeakSet<DatabaseSync>();
const REFERENCES = ["session_id", "parent_session_id", "child_session_id"];
const quote = (name: string) => `"${name.replace(/"/gu, '""')}"`;
const placeholders = (count: number) => Array.from({ length: count }, () => "?").join(",");

/** Private per-connection identity; functions are registered before migrations run. */
export function registerTaskConnection(db: DatabaseSync): string {
  return registerTaskStoreConnectionAdmission(db, {
    isDeleting: () => deletingConnections.has(db),
  }).token;
}

/** Resolve direct and indirect workflow ownership through the existing durable relations. */
function taskReferences(name: string, columns: string[], row: "NEW" | "OLD", updating: boolean): string[] {
  const refs = columns.filter((column) => REFERENCES.includes(column));
  const queries = refs.map((column) => `select ${row}.${quote(column)} as session_id`);
  if (name === "session") {
    queries.push(`select ${row}.id as session_id`);
    // An unchanged fork link is provenance. Updating the fork never writes its parent.
    const parentFilter = updating
      ? " where not (OLD.task_type is 'fork' and NEW.task_type is 'fork' and OLD.id is NEW.id and OLD.parent_id is NEW.parent_id)"
      : "";
    queries.push(`select ${row}.parent_id as session_id${parentFilter}`);
  }
  const workflowRun = name === "workflow_run" ? `${row}.id`
    : columns.includes("run_id") && name.startsWith("workflow_") ? `${row}.run_id`
    : columns.includes("root_workflow_run_id") ? `${row}.root_workflow_run_id` : undefined;
  if (workflowRun) {
    queries.push(`select parent_session_id as session_id from workflow_run where id=${workflowRun}`);
    queries.push(`select child_session_id as session_id from workflow_activity where run_id=${workflowRun}`);
  }
  if (name === "workflow_event") {
    queries.push(`select child_session_id as session_id from workflow_activity where id=${row}.activity_id`);
  }
  const dwfRun = name === "dwf_run" ? `${row}.id`
    : name.startsWith("dwf_") && columns.includes("run_id") ? `${row}.run_id` : undefined;
  if (dwfRun) {
    queries.push(`select parent_session_id as session_id from dwf_run where id=${dwfRun}`);
    queries.push(`select session_id from dwf_actor where run_id=${dwfRun}`);
  }
  return queries;
}

/** All task writers participate; first activation requires every pre-upgrade WAL client to close. */
export function installTaskWriterGuards(db: DatabaseSync): void {
  const generation = db.prepare("select generation from task_guard_generation").get() as { generation: number };
  if (generation.generation === GUARD_GENERATION) return;
  // SQLite cannot leave WAL mode while any other WAL connection is open, including idle readers.
  // Keep that exclusive boundary until guards are committed; failed activation admits no deletion.
  const mode = db.prepare("pragma journal_mode=delete").get() as { journal_mode: string };
  if (mode.journal_mode !== "delete") throw new Error("Close other task clients before enabling task deletion.");
  try {
    db.exec("begin exclusive");
    try {
      const lockedMode = db.prepare("pragma journal_mode").get() as { journal_mode: string };
      if (lockedMode.journal_mode !== "delete") throw new Error("Task clients reopened during deletion activation; retry after closing them.");
      createTaskWriterGuards(db);
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  } finally {
    db.exec("pragma journal_mode=wal");
  }
}

/**
 * Activation inside the migration transaction that created the schema. No pre-upgrade client can
 * hold a database this connection just created, and concurrent new stores wait on that write lock,
 * so the exclusive non-WAL boundary is unnecessary (and would refuse those waiting stores).
 */
export function activateTaskWriterGuardsInCreatingTransaction(db: DatabaseSync): void {
  if (!db.isTransaction) throw new Error("Guard activation for a new task database needs its migration transaction.");
  createTaskWriterGuards(db);
}

function createTaskWriterGuards(db: DatabaseSync): void {
  const tables = db.prepare("select name from sqlite_master where type='table' and name not like 'sqlite_%'")
    .all() as Array<{ name: string }>;
  const prior = db.prepare("select name from sqlite_master where type='trigger' and name glob 'task_admission_*'")
    .all() as Array<{ name: string }>;
  for (const { name } of prior) db.exec(`drop trigger ${quote(name)}`);
  for (const { name } of tables) {
    if ([WRITERS, DELETED, "audit_log"].includes(name)) continue;
    const columns = (db.prepare(`pragma table_info(${quote(name)})`).all() as Array<{ name: string }>)
      .map((column) => column.name);
    for (const operation of ["insert", "update", "delete"] as const) {
      const rows: Array<"NEW" | "OLD"> = operation === "update" ? ["OLD", "NEW"] : [operation === "delete" ? "OLD" : "NEW"];
      const refs = rows.flatMap((row) => taskReferences(name, columns, row, operation === "update"));
      if (refs.length === 0) continue;
      const query = refs.join(" union ");
      db.exec(`create trigger ${quote(`task_admission_${name}_${operation}`)}
        before ${operation} on ${quote(name)} when orvlet_task_deleting()=0 begin
          select case when exists(select 1 from ${DELETED} where id in (${query}))
            then raise(abort, 'This task was deleted; stale writes are refused.') end;
          insert or ignore into ${WRITERS}(session_id, owner_token, owner_pid)
            select session_id, orvlet_task_owner(), orvlet_task_owner_pid()
            from (${query}) as referenced_task where session_id is not null
            and not exists(select 1 from ${WRITERS} w where w.session_id=referenced_task.session_id
              and w.owner_token=orvlet_task_owner());
        end;`);
    }
  }
  db.prepare("update task_guard_generation set generation=?").run(GUARD_GENERATION);
}

/** One atomic statement prevents a delete between a successful load and ownership registration. */
export function admitTaskRead(db: DatabaseSync, sessionId: string, token: string): void {
  db.prepare(`insert or ignore into ${WRITERS}(session_id, owner_token, owner_pid)
    select id, ?, ? from session where id=?`).run(token, process.pid, sessionId);
}

export function releaseTaskConnection(db: DatabaseSync, token: string): void {
  db.prepare(`delete from ${WRITERS} where owner_token=?`).run(token);
}

function ownerMayBeAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export interface SessionTreeDeletionOptions {
  fileCleanup?: TaskFileCleanupRequest;
  /** This connection's own claims are not refusals (the owning agent closed those sessions). */
  ownToken?: string;
  /** The owning agent's workspace identity: a task recorded under it may be deleted here. */
  workspaceId?: string;
}

/** Ordinary task deletion, distinct from temporary-session privacy purge. No filesystem effects. */
export function deleteIdleSessionTree(
  db: DatabaseSync,
  root: string,
  options: SessionTreeDeletionOptions = {},
): { sessionIds: string[]; fileCleanupToken?: string } {
  const ownWorkspace = options.workspaceId?.trim() ?? "";
  const cleanup = options.fileCleanup;
  const binding = cleanup && {
    kind: "task" as const,
    storageRoot: cleanup.storageRoot,
    workspaceKey: ownWorkspace || cleanup.workspacePath,
  };
  db.exec("begin immediate");
  try {
    const pending = binding && pendingFileCleanup(db, root, binding);
    if (pending) {
      db.exec("commit");
      return pending;
    }
    const session = db.prepare("select parent_id, workspace_id, directory, task_type from session where id=?").get(root) as
      { parent_id: string | null; workspace_id: string | null; directory: string; task_type: string | null } | undefined;
    if (!session && cleanup?.expectedSessionIds.length === 0) {
      db.exec("commit");
      return { sessionIds: [] };
    }
    if (!session) throw new Error("This task no longer exists.");
    // A fork is its own task: it keeps its parent link but is deleted on its own.
    if (session.parent_id && session.task_type !== "fork") throw new Error("Delete the root task rather than a child session.");
    const rootWorkspace = session.workspace_id?.trim() ?? "";
    if (binding && (rootWorkspace || session.directory) !== binding.workspaceKey) {
      throw new Error("Delete this task in the window that owns its workspace.");
    }
    if (rootWorkspace && rootWorkspace !== ownWorkspace) throw new Error("Delete this task in the window that owns its workspace.");
    const tree = db.prepare(`${TASK_DELETION_TREE} select id from task_tree limit ?`).all(root, MAX_TREE + 1) as Array<{ id: string }>;
    if (tree.length > MAX_TREE) throw new Error("This task has too many child sessions to delete safely.");
    const ids = tree.map((row) => row.id);
    if (cleanup) {
      const closed = new Set(cleanup.expectedSessionIds);
      if (closed.size !== ids.length || ids.some((id) => !closed.has(id))) throw new Error("The task tree changed. Retry deletion.");
    }
    const args = ids as SQLInputValue[];
    const inList = placeholders(ids.length);
    const remote = db.prepare(`select 1 from session where id in (${inList})
      and trim(coalesce(workspace_id,''))<>'' and trim(workspace_id)<>? limit 1`).get(...args, ownWorkspace);
    if (remote) throw new Error("A child task belongs to another workspace; deletion is refused.");
    const owners = db.prepare(`select owner_token, owner_pid from ${WRITERS} where session_id in (${inList})`)
      .all(...args) as Array<{ owner_token: string; owner_pid: number }>;
    if (owners.some((owner) => owner.owner_token !== options.ownToken && ownerMayBeAlive(owner.owner_pid))) {
      throw new Error("This task is open in another writer. Close its owning client before deleting it.");
    }
    const tables = db.prepare("select name from sqlite_master where type='table' and name not like 'sqlite_%'")
      .all() as Array<{ name: string }>;
    deletingConnections.add(db);
    for (const id of ids) db.prepare(`insert into ${DELETED}(id) values (?)`).run(id);
    for (const { name } of tables) {
      if (["session", DELETED, "audit_log"].includes(name)) continue;
      const columns = db.prepare(`pragma table_info(${quote(name)})`).all() as Array<{ name: string }>;
      for (const { name: column } of columns) {
        if (!REFERENCES.includes(column)) continue;
        db.prepare(`delete from ${quote(name)} where ${quote(column)} in (${inList})`).run(...args);
      }
    }
    db.prepare(`delete from session where id in (${inList})`).run(...args);
    const fileCleanupToken = binding && recordFileCleanup(db, root, ids, binding);
    db.exec("commit");
    return { sessionIds: ids, ...(fileCleanupToken ? { fileCleanupToken } : {}) };
  } catch (error) {
    db.exec("rollback");
    throw error;
  } finally {
    deletingConnections.delete(db);
  }
}

/**
 * What deleting a task removes (specs/task-history-deletion.md): the task and its descendants (subagents,
 * side chats, linked tasks), but not a fork made from it nor anything under that fork. A fork is a task of
 * its own in the task list and survives its parent.
 */
const TASK_DELETION_TREE = `with recursive task_tree(id) as (
      select ? union
      select s.id from session s join task_tree t on s.parent_id=t.id where s.task_type <> 'fork' union
      select l.child_session_id from session_task_link l join task_tree t on l.parent_session_id=t.id
    )`;

/** What deleting `root` would remove (forks excluded), read without claiming it. */
export function listSessionDeletionTree(db: DatabaseSync, root: string): string[] {
  return (db.prepare(`${TASK_DELETION_TREE} select id from task_tree where id in (select id from session) limit ?`)
    .all(root, MAX_TREE + 1) as Array<{ id: string }>).map((row) => row.id);
}

/** The session and its descendants (child sessions, linked tasks and forks), read without claiming them. */
export function listSessionTree(db: DatabaseSync, root: string): string[] {
  return (db.prepare(`with recursive task_tree(id) as (
      select ? union
      select s.id from session s join task_tree t on s.parent_id=t.id union
      select l.child_session_id from session_task_link l join task_tree t on l.parent_session_id=t.id
    ) select id from task_tree where id in (select id from session) limit ?`).all(root, MAX_TREE + 1) as Array<{ id: string }>)
    .map((row) => row.id);
}

/**
 * Processes other than `ownToken`'s connection that hold the session or one of its descendants open
 * (specs/task-host-move.md, "Safe point"): their claims in the owner table, read without claiming
 * anything. A claim of a process that has exited does not count. Empty for a store without claims.
 */
export function liveSessionTreeOwners(db: DatabaseSync, root: string, ownToken?: string): number[] {
  if (!db.prepare("select 1 from sqlite_master where type='table' and name=?").get(WRITERS)) return [];
  const ids = [...new Set([root, ...listSessionTree(db, root)])];
  const owners = db.prepare(`select owner_token, owner_pid from ${WRITERS} where session_id in (${placeholders(ids.length)})`)
    .all(...(ids as SQLInputValue[])) as Array<{ owner_token: string; owner_pid: number }>;
  const pids = owners
    .filter((owner) => owner.owner_token !== ownToken && ownerMayBeAlive(owner.owner_pid))
    .map((owner) => owner.owner_pid);
  return [...new Set(pids)].sort((a, b) => a - b);
}
