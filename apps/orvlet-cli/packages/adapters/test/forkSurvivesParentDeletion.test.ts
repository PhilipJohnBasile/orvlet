// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/forkSurvivesParentDeletion.test.ts
// specs/task-history-deletion.md: a fork made in the app keeps its parent link (parent_id, task type "fork")
// but is a task of its own. Deleting its parent task (the task list's Delete task, `orvlet` task deletion
// and the session catalog all reach deleteOwnedSessionTree) must not delete the fork, and the fork can be
// deleted as its own task.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import test from "node:test";
import type { SessionId } from "@orvlet/contracts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.ts";

const id = (value: string) => value as SessionId;

test("deleting a task keeps its forks; a fork is deleted on its own", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fork-survives-"));
  try {
    const store = new SqliteSessionStore({ dbPath: join(dir, "sessions.db") });
    const create = (sessionId: string, extra: Record<string, unknown>) =>
      store.createSession({ id: id(sessionId), projectID: id("project"), slug: sessionId, title: sessionId, directory: dir, version: "test", ...extra } as never);
    await create("ses_parent", {});
    await create("ses_sub", { parentID: id("ses_parent"), taskType: "subagent_child" });
    await create("ses_fork", { parentID: id("ses_parent"), taskType: "fork" });
    await create("ses_fork_sub", { parentID: id("ses_fork"), taskType: "subagent_child" });
    await store.saveMessage({ id: "msg_fork", sessionID: id("ses_fork"), role: "user", time: { created: Date.now() } } as never);
    // The fork's copied message still links an artifact the parent stored.
    await store.savePart({ id: "prt_fork", sessionID: id("ses_fork"), messageID: "msg_fork", type: "text", text: "see orvlet-artifact://ses_parent/tool-result-kept and more" } as never);

    assert.deepEqual([...(await store.listSessionDeletionTree(id("ses_parent")))].sort(), ["ses_parent", "ses_sub"], "the deletion tree stops at the fork");
    assert.ok((await store.listSessionTree(id("ses_parent"))).includes("ses_fork"), "the session tree (move refusal) still includes it");
    const parent = await store.deleteOwnedSessionTree(id("ses_parent"), {});
    assert.deepEqual([...parent.sessionIds].sort(), ["ses_parent", "ses_sub"], "the parent's deletion stops at the fork");
    assert.deepEqual(parent.linkedArtifacts, [{ sessionId: "ses_parent", artifactId: "tool-result-kept" }], "the fork's link to a parent file is reported");
    assert.ok(await store.getSession(id("ses_fork")), "the fork survives its parent");
    assert.ok(await store.getSession(id("ses_fork_sub")), "the fork's own subagent survives");
    assert.equal((await store.messages({ sessionID: id("ses_fork") })).length, 1, "the fork keeps its messages");

    const fork = await store.deleteOwnedSessionTree(id("ses_fork"), {});
    assert.deepEqual([...fork.sessionIds].sort(), ["ses_fork", "ses_fork_sub"], "a fork is deleted as its own task");
    await assert.rejects(store.deleteOwnedSessionTree(id("ses_sub"), {}), /no longer exists/u);
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an open fork can keep writing after deletion and across a guard upgrade", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "fork-reopen-"));
  const dbPath = join(directory, "sessions.db");
  let writer = new SqliteSessionStore({ dbPath });
  t.after(async () => {
    writer.close();
    await rm(directory, { recursive: true, force: true });
  });
  const make = (name: string, parent?: string) =>
    writer.createSession({
      id: id(name), projectID: "project", slug: name, title: name, directory, version: "test",
      ...(parent ? { parentID: id(parent), taskType: "fork" } : {}),
    } as never);
  await make("parent");
  await make("fork", "parent");
  writer.close();
  // Simulate a database created before fork writes had their own admission rule.
  const db = new DatabaseSync(dbPath);
  db.exec("update task_guard_generation set generation = 2");
  db.exec(`drop trigger task_admission_session_update;
    create trigger task_admission_session_update before update on session
    when exists (select 1 from deleted_task_id where id = old.parent_id)
    begin select raise(abort, 'stale parent'); end;`);
  db.close();
  writer = new SqliteSessionStore({ dbPath });
  await writer.updateSession({ id: id("fork"), title: "before" });
  const deleter = new SqliteSessionStore({ dbPath });
  try {
    assert.deepEqual((await deleter.deleteOwnedSessionTree(id("parent"), {})).sessionIds, ["parent"]);
  } finally {
    deleter.close();
  }
  await writer.saveMessage({ id: "m", sessionID: id("fork"), role: "user", time: { created: 1 } } as never);
  await writer.savePart({ id: "p", sessionID: id("fork"), messageID: "m", type: "text", text: "kept" } as never);
  writer.close();
  writer = new SqliteSessionStore({ dbPath });
  await writer.updateSession({ id: id("fork"), title: "after" });
  await assert.rejects(make("new", "parent"), /stale writes/u);
  await assert.rejects(make("parent"), /stale writes/u);
  await make("other");
  await assert.rejects(make("other", "parent"), /stale writes/u);
  writer.close();
  writer = new SqliteSessionStore({ dbPath });
  const fork = await writer.getSession(id("fork"));
  assert.equal(fork?.title, "after");
  assert.equal(fork?.parentID, "parent");
  const messages = await writer.messages({ sessionID: id("fork") });
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.parts[0]?.type, "text");
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(raw.prepare("select generation from task_guard_generation").get()?.generation, 3);
    assert.equal(raw.prepare("select count(*) as n from task_connection_owner where session_id='parent'").get()?.n, 0);
  } finally {
    raw.close();
  }
});
