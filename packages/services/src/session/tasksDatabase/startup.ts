import type { DatabaseMigrationFacts } from "@orvlet/shared";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { createRequire } from "node:module";
// with the existing Repo A: avoid repeatedly bundling the built node:sqlite into a non-existent npm sqlite package.
const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");
import { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import { AutomationRepo } from "#src/session/automationRepo.js";
import {
  runTasksDatabaseMigrations,
  inspectTasksMigrationKind,
} from "#src/session/tasksDatabase/migrations.js";
import {
  markTasksStorageMigrated,
  markTasksStoragePrepared,
} from "#src/session/tasksDatabase/prepared.js";

type TasksStoragePhase =
  | "checking"
  | "waiting_for_lock"
  | "migrating"
  | "maintaining"
  | "committing"
  | "ready";
const LOCK_WAIT_MS = 60 * 60_000;

/** Called by the Host Worker; SQL repair and old Repo repair share it and only wait to acquire the write lock. */
export async function prepareTasksIndexStorage(
  path: string,
  onProgress: (phase: TasksStoragePhase, migration?: DatabaseMigrationFacts) => void,
): Promise<void> {
  // The feedback showed that not sharing the subsequent execution would keep increasing the internal objects.
  const report = (phase: TasksStoragePhase, migration?: DatabaseMigrationFacts) =>
    onProgress(phase, migration ? { ...migration } : undefined);
  report("checking");
  await mkdir(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  let migration: DatabaseMigrationFacts | undefined;
  try {
    db.exec("PRAGMA busy_timeout = 25");
    db.exec("PRAGMA foreign_keys = ON");
    const deadline = Date.now() + LOCK_WAIT_MS;
    const acquire = async (operation: string | (() => void)) => {
      // The pre-check may be locked separately; after migration, waiting for confirmation requires republishing the visible state.
      let waiting = false;
      for (;;) {
        try {
          if (typeof operation === "string") db.exec(operation);
          else operation();
          return;
        } catch (error) {
          const code = (error as { errcode?: number }).errcode;
          if (typeof code !== "number" || (code & 0xff) !== 5) throw error;
          if (Date.now() >= deadline)
            throw Object.assign(new Error("Task storage lock wait expired", { cause: error }), {
              kind: "lock_timeout",
            });
          if (!waiting) {
            waiting = true;
            report("waiting_for_lock", migration);
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
        }
      }
    };
    await acquire("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    await acquire(() => {
      migration = { kind: inspectTasksMigrationKind(db), executedCount: 0, committedCount: 0 };
    });
    report("checking", migration);
    await acquire("BEGIN IMMEDIATE");
    runTasksDatabaseMigrations(db, { transactionOpen: true, migration, onProgress: report });
    // COMMIT has succeeded, so reveal the facts first; a subsequent close failure cannot be considered as not committed.
    report("maintaining", migration);
  } catch (error) {
    // The failure is an unexpected Worker error; do not fall back to publish checking/migrating, and do not mask the root cause.
    if (migration && error && typeof error === "object") {
      try {
        Object.assign(error, { startupMigration: { ...migration } });
      } catch {
        /* Exceptions that are not extended still retain the original errors. */
      }
    }
    try {
      db.close();
    } catch {
      /* The original failure is the one reported; a close failure must not mask it. */
    }
    throw error;
  }
  db.close();
  markTasksStorageMigrated(path);
  const repos = [
    new TaskIndexRepo(path, LOCK_WAIT_MS),
    new AutomationRepo(path, LOCK_WAIT_MS),
  ];
  // Closes every repository and returns the first close failure, so one failed close never leaks the others.
  const closeRepos = (): unknown => {
    let closeFailure: unknown;
    for (const repo of repos) {
      try {
        repo.close({ throwOnError: true });
      } catch (error) {
        closeFailure ??= error;
      }
    }
    return closeFailure;
  };
  try {
    // These are the repairs that were originally carried out at the time of initialization, not creating new migrations or changing the existing transaction boundaries.
    for (const repo of repos) await repo.ensureReady();
  } catch (error) {
    // The preparation failure is the one reported; close failures must not mask it.
    closeRepos();
    throw error;
  }
  const closeFailure = closeRepos();
  if (closeFailure) throw closeFailure;
  markTasksStoragePrepared(path);
  report("ready", migration);
}
