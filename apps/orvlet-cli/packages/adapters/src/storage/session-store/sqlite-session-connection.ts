import { activateTaskWriterGuardsInCreatingTransaction, registerTaskConnection, installTaskWriterGuards, releaseTaskConnection } from "./repositories/session-deletion-admission.js";
import { enableSecureDelete } from "./repositories/session-purge.js";
import { DatabaseSync } from "node:sqlite";
import { SqliteSessionMigrationError } from "./errors.js";
import { DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS, inspectMigrationKind, runSqliteSessionMigrations } from "./migration-runner.js";
import type { ForkCommitFaultStage, SqliteSessionStoreOptions } from "./options.js";
import { ensureParentDir, getDefaultSessionDbPath } from "./paths.js";
import { sealingKeyFor } from "./content-cipher.js";
import type { StorageKey } from "@orvlet/shared/storage-encryption";
import { maybeThrowStorageFsFault } from "../fs-fault-injection.js";
import { SessionConnectionAdmission } from "./connection-admission.js";

export const deferredStartup = Symbol("deferredSqliteStartup");

export abstract class SqliteSessionConnection {
  protected readonly connectionAdmission = new SessionConnectionAdmission();
  protected readonly db: DatabaseSync;
  protected readonly dbPath: string;
  protected readonly taskConnectionToken: string;
  protected readonly readOnly: boolean;
  protected taskWriterGuardsReady = false;

  /** The SQLite database file this store reads and writes (shown by the desktop's `/session`). */
  get databasePath(): string {
    return this.dbPath;
  }
  private readonly forkCommitFaultAt?: ForkCommitFaultStage;

  constructor(options: SqliteSessionStoreOptions = {}, startupToken?: symbol) {
    this.dbPath = options.dbPath ?? getDefaultSessionDbPath();
    this.readOnly = options.readOnly ?? false;
    this.forkCommitFaultAt = options.forkCommitFaultAt;
    const startupLockTimeoutMs =
      options.startupLockTimeoutMs ?? DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS;
    try {
      if (!this.readOnly) ensureParentDir(this.dbPath);
      maybeThrowStorageFsFault({ operation: "sqliteOpen", path: this.dbPath });
      // Shared local and remote clients need the busy timeout even before the first schema query.
      this.db = new DatabaseSync(this.dbPath, { readOnly: this.readOnly, timeout: startupLockTimeoutMs });
    } catch (error) {
      throw new SqliteSessionMigrationError(
        `Failed to open SQLite session database at ${this.dbPath}`,
        {
          cause: error,
          dbPath: this.dbPath,
          kind: "open_failed",
        },
      );
    }
    try {
      this.taskConnectionToken = registerTaskConnection(this.db);
      if (this.readOnly) {
        if (inspectMigrationKind(this.db, this.dbPath) !== "none") {
          throw new SqliteSessionMigrationError(
            "The session database requires migration. Start Orvlet with writable storage before inspecting sessions.",
            { dbPath: this.dbPath, kind: "sql_failed" },
          );
        }
        return;
      }
      if (startupToken !== deferredStartup) {
        runSqliteSessionMigrations(this.db, this.dbPath, startupLockTimeoutMs, {
          onSchemaCreated: activateTaskWriterGuardsInCreatingTransaction,
        });
        enableSecureDelete(this.db);
        installTaskWriterGuards(this.db);
        this.taskWriterGuardsReady = true;
      }
    } catch (error) {
      try {
        this.db.close();
      } catch {
        /* Preserving the original migration failed. */
      }
      throw error;
    }
  }

  getDatabasePath(): string {
    return this.dbPath;
  }

  /** The key artifact files are sealed with while the store is encrypted (specs/encrypted-storage.md). */
  artifactSealingKey(): Promise<StorageKey | undefined> {
    return this.connectionAdmission.run(() => {
      return sealingKeyFor(this.db);
    });
  }

  close(): void {
    return this.connectionAdmission.run(() => {
      try {
        if (this.taskWriterGuardsReady) releaseTaskConnection(this.db, this.taskConnectionToken);
      } finally {
        this.db.close();
      }
    });
  }

  protected throwBeforeWrite(): void {
    maybeThrowStorageFsFault({ operation: "sqliteRun", path: this.dbPath });
  }

  protected maybeThrowForkCommitFault(stage: ForkCommitFaultStage): void {
    if (this.forkCommitFaultAt === stage) {
      throw new Error(`injected fork commit fault: ${stage}`);
    }
  }

}
