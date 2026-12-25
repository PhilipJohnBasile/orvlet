// Run from packages/services with: pnpm exec tsx --test test/taskSearchPrivateMigration.test.ts
// specs/composer-context-references.md, "Title": migration 0013 clears search text that was indexed
// with a private `!!` line (and all encrypted search text), so SearchSessions snippets cannot carry
// it; a task's text comes back, without private rows, when the Host syncs it again.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

function meta(taskId: string) {
  return {
    taskId,
    traceId: `trace-${taskId}`,
    title: taskId,
    workspacePath: "/work/project",
    createdAt: 1_000,
    updatedAt: 2_000,
    mode: "build" as const,
    provider: "orvlet" as const,
  };
}

test("text indexed with a private line is cleared; other text stays", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-search-private-"));
  const path = join(dir, "tasks-index.sqlite");
  try {
    const before = new TaskIndexRepo(path);
    await before.syncTaskMeta({ meta: meta("sess_private"), searchableText: "Shard the orders\n!!cat secrets-marker.txt" });
    await before.syncTaskMeta({ meta: meta("sess_first"), searchableText: "!!env" });
    await before.syncTaskMeta({ meta: meta("sess_clean"), searchableText: "Shard the orders by tenant" });
    before.close();
    // The state of a build before this migration: its ledger row is absent.
    const database = new DatabaseSync(path);
    database.prepare("DELETE FROM tasks_schema_migration WHERE id = '0013_task_search_without_private_shell'").run();
    database.close();

    const after = new TaskIndexRepo(path);
    await after.ensureReady();
    after.close();
    const check = new DatabaseSync(path);
    try {
      const text = (taskId: string) =>
        (check.prepare("SELECT searchable_text AS text FROM tasks WHERE task_id = ?").get(taskId) as { text: string }).text;
      assert.equal(text("sess_private"), "");
      assert.equal(text("sess_first"), "");
      assert.equal(text("sess_clean"), "Shard the orders by tenant");
      const hits = check.prepare("SELECT rowid FROM tasks_search_fts WHERE tasks_search_fts MATCH ?").all('"marker"*');
      assert.equal(hits.length, 0, "the full-text index no longer has the private text");
      assert.ok(check.prepare("SELECT 1 FROM tasks_schema_migration WHERE id = '0013_task_search_without_private_shell'").get());
    } finally {
      check.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** Rows written in plaintext, then the guard switched to encrypted (the state an interrupted encryption or an old format leaves). */
async function encryptedDatabase(rows: (db: DatabaseSync) => void): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-search-private-enc-"));
  const path = join(dir, "tasks-index.sqlite");
  const repo = new TaskIndexRepo(path);
  await repo.syncTaskMeta({ meta: meta("sess_enc"), searchableText: "placeholder" });
  repo.close();
  const database = new DatabaseSync(path);
  rows(database);
  database.prepare("INSERT INTO task_storage_setting (key, value, updated_at) VALUES ('mode', 'encrypted', 1)").run();
  database.prepare("DELETE FROM tasks_schema_migration WHERE id = '0013_task_search_without_private_shell'").run();
  database.close();
  return { dir, path };
}

function setRow(database: DatabaseSync, taskId: string, values: { meta: string; text: string; sealed: string | null }) {
  database
    .prepare("UPDATE tasks SET meta_json = ?, searchable_text = ?, sealed_text = ? WHERE task_id = ?")
    .run(values.meta, values.text, values.sealed, taskId);
}

for (const [state, values] of [
  ["an interrupted encryption (plaintext rows)", { meta: "{}", text: "Shard\n!!cat secrets-marker", sealed: null }],
  ["leftover format-1 rows", { meta: "orvenc1:meta", text: "", sealed: "orvenc1:sealed" }],
] as const) {
  test(`in encrypted mode with ${state} the migration runs and the index opens`, async () => {
    const { dir, path } = await encryptedDatabase((database) => setRow(database, "sess_enc", values));
    try {
      const repo = new TaskIndexRepo(path);
      await repo.ensureReady();
      repo.close();
      const check = new DatabaseSync(path);
      try {
        const row = check.prepare("SELECT searchable_text AS text, sealed_text AS sealed, meta_json AS meta FROM tasks WHERE task_id = 'sess_enc'").get() as { text: string; sealed: string | null; meta: string };
        assert.equal(row.text, "");
        assert.equal(row.sealed, null);
        assert.equal(row.meta, values.meta, "nothing else changes");
        const mode = check.prepare("SELECT value FROM task_storage_setting WHERE key = 'mode'").get() as { value: string };
        assert.equal(mode.value, "encrypted", "the guard is back");
        assert.ok(check.prepare("SELECT 1 FROM tasks_schema_migration WHERE id = '0013_task_search_without_private_shell'").get());
        assert.throws(() => check.prepare("UPDATE tasks SET searchable_text = 'x' WHERE task_id = 'sess_enc'").run(), /requires_sealed_content/u, "the guard still rejects plaintext writes");
      } finally {
        check.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
