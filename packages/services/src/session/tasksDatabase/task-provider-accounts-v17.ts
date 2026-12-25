// Frozen once released: existing databases record this migration's checksum.
// specs/provider-account-switcher.md "Per-task account": the account a task uses for one provider,
// keyed like `tasks` by the task's workspace key (`workspaceIdentity?.trim() || workspacePath`) and
// task id. A row holds only the opaque account id; it only adds a table and never touches existing rows.
export const TASK_PROVIDER_ACCOUNTS_MIGRATION_SQL = `
  CREATE TABLE IF NOT EXISTS task_provider_accounts (
    workspace_key TEXT NOT NULL,
    task_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_key, task_id, provider_id)
  );
`;
