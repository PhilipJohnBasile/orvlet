// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/session-store-concurrent-first-startup.test.ts
// specs/cli-task-deletion-admission.md: two stores starting together on a new task database (a
// freshly connected remote workspace) must both open. The store that creates the schema activates
// task-writer guards inside its migration transaction; the waiting store must not make that
// activation fail with "database is locked".
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { SqliteMigrationProgress } from "../src/storage/session-store/migration-runner.ts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.ts";

test("a second store waiting on the migration lock does not fail the first store's guard activation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-concurrent-first-startup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = join(root, "db.sqlite");

  let secondStore: Promise<SqliteSessionStore> | undefined;
  let secondWaiting!: () => void;
  const secondIsWaiting = new Promise<void>((resolve) => (secondWaiting = resolve));
  const secondPhases: string[] = [];

  const first = await SqliteSessionStore.openStartup(
    { dbPath },
    {
      onProgress: async (progress: SqliteMigrationProgress) => {
        // While the first store holds the migration write lock, start the second store and keep its
        // WAL connection open (waiting for the lock) until the first store commits.
        if (progress.phase !== "migrating" || secondStore) return;
        secondStore = SqliteSessionStore.openStartup(
          { dbPath },
          {
            onProgress: async ({ phase }) => {
              secondPhases.push(phase);
              if (phase === "waiting_for_lock") secondWaiting();
            },
          },
        );
        secondStore.catch(() => secondWaiting());
        await secondIsWaiting;
      },
    },
  );
  assert.ok(secondStore, "the second store started during the first store's migration");
  const second = await secondStore;
  try {
    assert.ok(secondPhases.includes("waiting_for_lock"), secondPhases.join(","));
    assert.equal(secondPhases.at(-1), "ready");
    // Both connections are live owners of the same database at once.
    await first.createSession({
      id: "task-first" as never,
      projectID: "project-fixture" as never,
      slug: "task-first",
      title: "task-first",
      directory: root,
      version: "test",
    });
    assert.equal((await second.getSession("task-first" as never))?.id, "task-first");
  } finally {
    first.close();
    second.close();
  }

  const raw = new DatabaseSync(dbPath);
  try {
    assert.equal(
      (raw.prepare("select generation from task_guard_generation").get() as { generation: number })
        .generation,
      3,
    );
    assert.ok(
      raw.prepare("select 1 from sqlite_master where type='trigger' and name glob 'task_admission_*'").get(),
    );
    assert.equal(
      (raw.prepare("pragma journal_mode").get() as { journal_mode: string }).journal_mode,
      "wal",
    );
  } finally {
    raw.close();
  }
});
