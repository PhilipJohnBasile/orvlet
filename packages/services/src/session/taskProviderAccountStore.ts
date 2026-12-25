// The account a task uses for one provider (specs/provider-account-switcher.md, "Per-task account").
// Rows are scoped by the task's workspace key (`workspaceIdentity?.trim() || workspacePath`), task id
// and provider id, so two workspaces that share a path never see each other's choices. A row holds
// only the opaque account id; credentials stay in the credential store. Callers serialize writes per
// task (TaskIndexRepo).
import type { TaskAnnotationsDatabase } from "#src/session/taskAnnotationsStore.js";

export function getTaskProviderAccountId(
  db: TaskAnnotationsDatabase,
  key: string,
  taskId: string,
  providerId: string,
): string | null {
  const row = db
    .prepare(
      `SELECT account_id FROM task_provider_accounts
       WHERE workspace_key = ? AND task_id = ? AND provider_id = ?`,
    )
    .get(key, taskId, providerId);
  return row && typeof row.account_id === "string" ? row.account_id : null;
}

/** Sets (or, with `null`, clears) the task's account for the provider. Returns false when unchanged. */
export function setTaskProviderAccountId(
  db: TaskAnnotationsDatabase,
  key: string,
  taskId: string,
  providerId: string,
  accountId: string | null,
  now: number,
): boolean {
  const current = getTaskProviderAccountId(db, key, taskId, providerId);
  if (current === accountId) return false;
  if (accountId === null) {
    db.prepare(
      `DELETE FROM task_provider_accounts WHERE workspace_key = ? AND task_id = ? AND provider_id = ?`,
    ).run(key, taskId, providerId);
    return true;
  }
  db.prepare(
    `INSERT INTO task_provider_accounts (workspace_key, task_id, provider_id, account_id, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (workspace_key, task_id, provider_id)
     DO UPDATE SET account_id = excluded.account_id, updated_at = excluded.updated_at`,
  ).run(key, taskId, providerId, accountId, now);
  return true;
}

/** Removes a deleted task's account choices. */
export function deleteTaskProviderAccounts(db: TaskAnnotationsDatabase, key: string, taskId: string): void {
  db.prepare(`DELETE FROM task_provider_accounts WHERE workspace_key = ? AND task_id = ?`).run(key, taskId);
}
