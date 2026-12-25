import { registerTaskStoreConnectionAdmission } from "@orvlet/shared/node";
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/temporary-session-purge.test.ts
// specs/temporary-chat.md: purging a temporary chat removes its session tree and every row that
// references it, and leaves no copy of its text in the database file or the write-ahead log.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { ProjectId, SessionId } from "@orvlet/contracts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.ts";

const TEMP_MARKER = "TEMPORARY-CHAT-SECRET-7f3a9c";
const KEPT_MARKER = "ORDINARY-TASK-TEXT-51be02";

async function fileContains(path: string, needle: string): Promise<boolean> {
  const bytes = await readFile(path).catch(() => Buffer.alloc(0));
  return bytes.includes(Buffer.from(needle, "utf8"));
}

test("purging a temporary chat deletes its tree, related rows and every copy of its text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-temp-purge-"));
  const dbPath = join(dir, "db.sqlite");
  const store = new SqliteSessionStore({ dbPath });
  const writer = new DatabaseSync(dbPath);
  const writerAdmission = registerTaskStoreConnectionAdmission(writer);
  try {
    for (const [id, parentID, title] of [
      ["ses_temp", undefined, TEMP_MARKER],
      ["ses_temp_child", "ses_temp", `${TEMP_MARKER} child`],
      ["ses_kept", undefined, KEPT_MARKER],
    ] as const) {
      await store.createSession({
        id: id as SessionId,
        projectID: "prj_1" as ProjectId,
        ...(parentID ? { parentID: parentID as SessionId } : {}),
        slug: id,
        directory: dir,
        title,
        version: "test",
      });
    }
    const now = Date.now();
    const insertMessage = writer.prepare(
      "insert into message (id, session_id, time_created, time_updated, data) values (?, ?, ?, ?, ?)",
    );
    const insertPart = writer.prepare(
      "insert into part (id, message_id, session_id, time_created, time_updated, data) values (?, ?, ?, ?, ?, ?)",
    );
    const insertHistory = writer.prepare(
      "insert into input_history (id, project_id, session_id, text, kind, time_created) values (?, ?, ?, ?, ?, ?)",
    );
    for (const sessionId of ["ses_temp", "ses_temp_child", "ses_kept"]) {
      const text = sessionId === "ses_kept" ? KEPT_MARKER : TEMP_MARKER;
      insertMessage.run(`msg_${sessionId}`, sessionId, now, now, JSON.stringify({ text }));
      insertPart.run(`prt_${sessionId}`, `msg_${sessionId}`, sessionId, now, now, JSON.stringify({ text }));
      insertHistory.run(`inp_${sessionId}`, "prj_1", sessionId, text, "prompt", now);
    }

    // A tool part updated in place (running → error) leaves its old version in page free space
    // unless the store zeroes freed space; this is what a real temporary chat does.
    await store.savePart({
      id: "prt_tool" as never,
      messageID: "msg_ses_temp" as never,
      sessionID: "ses_temp" as SessionId,
      type: "tool",
      callID: "c1",
      tool: "Read",
      state: { status: "running", input: { file_path: `${TEMP_MARKER}-running` }, time: { start: now } },
    } as never);
    await store.savePart({
      id: "prt_tool" as never,
      messageID: "msg_ses_temp" as never,
      sessionID: "ses_temp" as SessionId,
      type: "tool",
      callID: "c1",
      tool: "Read",
      state: {
        status: "error",
        input: { file_path: "x" },
        error: "not found ".repeat(50),
        time: { start: now, end: now },
      },
    } as never);
    // A tool part updated in place (running → done) leaves its old version in page free space unless
    // the store's connection zeroes freed space for every write (the real-app failure this guards).
    const storeDb = (store as unknown as { db: DatabaseSync }).db;
    assert.equal((storeDb.prepare("pragma secure_delete").get() as { secure_delete: number }).secure_delete, 1);
    storeDb
      .prepare("update part set data = ? where id = ?")
      .run(JSON.stringify({ state: "error", note: "x".repeat(400) }), "prt_ses_temp");

    const result = await store.purgeTemporarySession("ses_temp" as SessionId);
    assert.deepEqual([...result.sessionIds].sort(), ["ses_temp", "ses_temp_child"]);

    assert.equal(await store.getSession("ses_temp" as SessionId), null);
    assert.equal(await store.getSession("ses_temp_child" as SessionId), null);
    assert.notEqual(await store.getSession("ses_kept" as SessionId), null);
    for (const table of ["message", "part", "input_history"]) {
      const rows = writer
        .prepare(`select session_id from ${table} order by session_id`)
        .all() as Array<{ session_id: string }>;
      assert.deepEqual(
        rows.map((row) => row.session_id),
        ["ses_kept"],
        table,
      );
    }
    writerAdmission.release();
    writer.close();
    store.close();
    // Nothing of the temporary chat is left in the file or the WAL; the ordinary task is.
    assert.equal(await fileContains(dbPath, TEMP_MARKER), false);
    assert.equal(await fileContains(`${dbPath}-wal`, TEMP_MARKER), false);
    assert.equal(
      (await fileContains(dbPath, KEPT_MARKER)) || (await fileContains(`${dbPath}-wal`, KEPT_MARKER)),
      true,
    );
  } finally {
    try {
      writerAdmission.release();
    writer.close();
    } catch {
      /* already closed */
    }
    try {
      store.close();
    } catch {
      /* already closed */
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("a purge whose WAL checkpoint is blocked by a reader fails, so the marker stays and it is retried", async () => {
  const { purgeSessionTree } = await import(
    "../src/storage/session-store/repositories/session-purge.ts"
  );
  const dir = await mkdtemp(join(tmpdir(), "orvlet-temp-purge-busy-"));
  const dbPath = join(dir, "db.sqlite");
  const db = new DatabaseSync(dbPath);
  const dbAdmission = registerTaskStoreConnectionAdmission(db);
  const reader = new DatabaseSync(dbPath);
  try {
    db.exec("pragma journal_mode = wal");
    db.exec("create table session (id text primary key, parent_id text)");
    db.exec("create table message (id text primary key, session_id text, data text)");
    db.prepare("insert into session (id) values (?)").run("ses_temp");
    db.prepare("insert into message values (?, ?, ?)").run("m1", "ses_temp", TEMP_MARKER);
    // Another agent process holds a read snapshot while the purge runs.
    reader.exec("begin");
    reader.prepare("select count(*) from message").get();
    assert.throws(() => purgeSessionTree(db, "ses_temp"), /retried/u);
    reader.exec("commit");
    // The retry (next sweep) clears the log.
    purgeSessionTree(db, "ses_temp");
    assert.equal(await fileContains(`${dbPath}-wal`, TEMP_MARKER), false);
  } finally {
    reader.close();
    dbAdmission.release();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
