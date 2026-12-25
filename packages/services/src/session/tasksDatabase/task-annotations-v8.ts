// Frozen once released: existing databases record this migration's checksum.
// specs/session-chapters.md (user-pinned chapters) and specs/suggested-tasks.md (agent suggestions).
// Both tables are keyed by the task's workspace key (`workspaceIdentity?.trim() || workspacePath`)
// and task id, like `tasks`; they only add objects and never touch existing rows.
export const TASK_ANNOTATIONS_MIGRATION_SQL = `
  CREATE TABLE IF NOT EXISTS task_chapter_pins (
    workspace_key TEXT NOT NULL,
    task_id TEXT NOT NULL,
    row_key TEXT NOT NULL,
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_key, task_id, row_key)
  );
  CREATE TABLE IF NOT EXISTS task_suggestions (
    workspace_key TEXT NOT NULL,
    task_id TEXT NOT NULL,
    suggestion_id TEXT NOT NULL,
    tool_call_id TEXT NOT NULL,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL,
    closed_by TEXT,
    started_task_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_key, task_id, suggestion_id)
  );
`;
