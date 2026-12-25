import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SqliteSessionStore, openStartupSqliteSessionStore } from "@orvlet/adapters/storage";
import { createSessionId, type ProjectId } from "@orvlet/contracts";
import { runSessionCatalogCommand } from "../src/session-catalog.ts";
import { listOrvletSessions } from "../src/sessions.ts";

test("CLI inspection reads a committed session while a writer holds the write lock", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-readonly-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dbPath = join(directory, "sessions.sqlite");
  const env = { ...process.env, ORVLET_SESSION_DB_PATH: dbPath };
  const id = createSessionId();
  const writer = await SqliteSessionStore.openStartup({ dbPath });
  try {
    await writer.createSession({
      id, projectID: "readonly-test" as ProjectId, directory,
      slug: "session", title: "Committed", version: "test",
    });
  } finally {
    writer.close();
  }
  const lock = new DatabaseSync(dbPath);
  try {
    lock.exec("begin immediate");
    const listed = await runSessionCatalogCommand({ env, request: { op: "list" } });
    assert.match(JSON.stringify(listed), /Committed/u);
    const found = await runSessionCatalogCommand({ env, request: { op: "get", sessionId: id } });
    assert.match(JSON.stringify(found), /Committed/u);
    assert.equal((await listOrvletSessions({ env }))[0]?.id, id);
    assert.equal(lock.prepare("select count(*) as count from task_connection_owner").get()?.count, 0);
    lock.exec("rollback");
  } finally {
    lock.close();
  }
  const readOnly = await SqliteSessionStore.openStartup({ dbPath, readOnly: true });
  try {
    await assert.rejects(readOnly.updateSession({ id, title: "Forbidden" }), /readonly database/u);
  } finally {
    readOnly.close();
  }
  await runSessionCatalogCommand({ env, request: { op: "rename", sessionId: id, title: "Writable" } });
  assert.equal((await listOrvletSessions({ env }))[0]?.title, "Writable");
});

test("inspection leaves absent profiles and unmigrated databases untouched", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-readonly-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dbPath = join(directory, "absent", "sessions.sqlite");
  const env = { ...process.env, ORVLET_SESSION_DB_PATH: dbPath };
  assert.deepEqual(await runSessionCatalogCommand({ env, request: { op: "list" } }), { sessions: [] });
  assert.deepEqual(await listOrvletSessions({ env }), []);
  await assert.rejects(stat(join(directory, "absent")), { code: "ENOENT" });
  assert.throws(() => openStartupSqliteSessionStore({ dbPath, readOnly: true }), /Failed to open/u);

  const oldPath = join(directory, "old.sqlite");
  const old = new DatabaseSync(oldPath);
  old.exec("create table untouched (value text)");
  old.close();
  const oldEnv = { ...env, ORVLET_SESSION_DB_PATH: oldPath };
  await assert.rejects(runSessionCatalogCommand({ env: oldEnv, request: { op: "list" } }), /requires migration/u);
  const inspect = new DatabaseSync(oldPath, { readOnly: true });
  try {
    assert.equal(inspect.prepare("pragma journal_mode").get()?.journal_mode, "delete");
    assert.deepEqual(inspect.prepare("select name from sqlite_schema").all().map((row) => row.name), ["untouched"]);
  } finally {
    inspect.close();
  }
});
