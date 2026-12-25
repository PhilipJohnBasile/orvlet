import { activateTaskWriterGuardsInCreatingTransaction, installTaskWriterGuards } from "./repositories/session-deletion-admission.js";
import { enableSecureDelete } from "./repositories/session-purge.js";
import type { AuditLogPort, InputHistoryStorePort, LocalSettingStorePort, ScriptWorkflowStorePort, SessionStorePort, UsageStorePort } from "@orvlet/contracts";
import { runSqliteSessionMigrationsAsync, type AsyncSqliteMigrationOptions } from "./migration-runner.js";
import type { SqliteSessionStoreOptions } from "./options.js";
import { getDefaultSessionDbPath } from "./paths.js";
import { deferredStartup } from "./sqlite-session-connection.js";
import { SqliteSessionWorkflows } from "./sqlite-session-workflows.js";

export class SqliteSessionStore extends SqliteSessionWorkflows
  implements
    SessionStorePort,
    InputHistoryStorePort,
    LocalSettingStorePort,
    ScriptWorkflowStorePort,
    UsageStorePort,
    AuditLogPort
{
  static async openStartup(
    options: SqliteSessionStoreOptions = {},
    migrationOptions: AsyncSqliteMigrationOptions = {},
  ): Promise<SqliteSessionStore> {
    // Non-migration instances are only kept within this factory; all Repo/The business can only get COMMIT The later connection.
    const store = new SqliteSessionStore(options, deferredStartup);
    if (options.readOnly) return store;
    try {
      await runSqliteSessionMigrationsAsync(store.db, store.dbPath, {
        ...migrationOptions,
        onSchemaCreated: activateTaskWriterGuardsInCreatingTransaction,
      });
      enableSecureDelete(store.db);
      installTaskWriterGuards(store.db);
      store.taskWriterGuardsReady = true;
      return store;
    } catch (error) {
      // close Maybe because of IO Failure; the primary of migration cause This is the reason the user should deal with.
      try {
        store.close();
      } catch {
        /* Preserving the original migration failed. */
      }
      throw error;
    }
  }

}

export function createSqliteSessionStore(
  options: SqliteSessionStoreOptions = {},
): SqliteSessionStore {
  return new SqliteSessionStore(options);
}

export function openStartupSqliteSessionStore(
  options: SqliteSessionStoreOptions = {},
): SqliteSessionStore {
  return new SqliteSessionStore(options);
}

export { getDefaultSessionDbPath };
