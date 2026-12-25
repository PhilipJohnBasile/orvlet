// 0015: local SearchSessions vectors, scoped to the same workspace/task owner as the source row.
// Content and storage-posture triggers remove derived cache rows; a later local search rebuilds them.
export const TASK_SESSION_VECTORS_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS task_session_embeddings (
  workspace_key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  encoder_identity TEXT NOT NULL,
  payload BLOB NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_key, task_id, encoder_identity),
  FOREIGN KEY (workspace_key, task_id) REFERENCES tasks(workspace_key, task_id)
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_session_embeddings_encoder
  ON task_session_embeddings(workspace_key, encoder_identity, task_id);

CREATE INDEX IF NOT EXISTS idx_tasks_session_search_vector_order
  ON tasks(workspace_key, updated_at DESC, created_at DESC, task_id DESC)
  WHERE deleted = 0;

CREATE TRIGGER IF NOT EXISTS task_session_embeddings_content_invalidate
AFTER UPDATE OF workspace_key, task_id, title, searchable_text, sealed_text ON tasks
WHEN old.workspace_key IS NOT new.workspace_key
  OR old.task_id IS NOT new.task_id
  OR old.title IS NOT new.title
  OR old.searchable_text IS NOT new.searchable_text
  OR old.sealed_text IS NOT new.sealed_text
BEGIN
  DELETE FROM task_session_embeddings
  WHERE workspace_key = new.workspace_key AND task_id = new.task_id;
END;

CREATE TRIGGER IF NOT EXISTS task_session_embeddings_storage_invalidate
AFTER UPDATE OF value ON task_storage_setting
WHEN old.key IN ('mode', 'titles') AND old.value IS NOT new.value
BEGIN
  DELETE FROM task_session_embeddings;
END;

CREATE TRIGGER IF NOT EXISTS task_session_embeddings_storage_insert_invalidate
AFTER INSERT ON task_storage_setting
WHEN new.key IN ('mode', 'titles') AND new.value <> 'plaintext'
BEGIN
  DELETE FROM task_session_embeddings;
END;
`;
