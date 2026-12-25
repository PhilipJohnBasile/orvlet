// 0016: per-task inbound-message policy and durable held-message receipts.
// Message payloads are sealed by TaskIndexRepo when encrypted storage is enabled.
export const TASK_CROSS_SESSION_MESSAGES_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS task_cross_session_message_policy (
  workspace_key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  policy TEXT NOT NULL CHECK (policy IN ('accept', 'hold', 'refuse')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_key, task_id),
  FOREIGN KEY (workspace_key, task_id) REFERENCES tasks(workspace_key, task_id)
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS task_cross_session_messages (
  workspace_key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  from_task_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('held', 'dispatch_pending', 'dispatched', 'refused')),
  payload BLOB,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_key, task_id, message_id),
  FOREIGN KEY (workspace_key, task_id) REFERENCES tasks(workspace_key, task_id)
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_cross_session_messages_pending
  ON task_cross_session_messages(workspace_key, task_id, state, created_at, message_id);
`;
