// Safe point of `orvlet runner move` (specs/task-host-move.md, "Safe point"; ledger row 1674): the
// move asks the session store which other live processes hold the task or one of its child sessions
// open and refuses while any does. Real disposable writer processes hold the claims here.
import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteSessionStore } from "../../adapters/src/storage/session-store/sqlite-session-store.ts";
import { readOrvletSessionLiveOwners } from "../../bootstrap/src/cli-task-store.ts";
import { refuseWhileOpenElsewhere } from "../src/serve/runner-move.ts";

const storeModule = fileURLToPath(new URL("../../adapters/src/storage/session-store/sqlite-session-store.ts", import.meta.url));
const writerModule = fileURLToPath(new URL("./fixtures/task-writer-row1399.ts", import.meta.url));
const id = (value: string) => value as never;

async function writer(dbPath: string, sessionId: string) {
  const child = spawn(process.execPath, ["--import", "tsx", writerModule, storeModule, dbPath, sessionId], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env } });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  await new Promise<void>((resolve, reject) => {
    child.stdout.once("data", (chunk) => (String(chunk).includes("ready") ? resolve() : reject(new Error(String(chunk)))));
    child.once("exit", (code) => reject(new Error(`Writer exited ${code}: ${stderr}`)));
  });
  let closed = false;
  return {
    pid: child.pid!,
    async close(crash = false) {
      if (closed) return;
      closed = true;
      const exit = once(child, "exit");
      child.stdin.end(crash ? "crash\n" : "close\n");
      await exit;
    },
  };
}

test("the move's safe point sees other live owners of the task and its child sessions, not exited or own ones", { timeout: 120_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-move-safe-point-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = join(root, "sessions.db");
  const seed = new SqliteSessionStore({ dbPath });
  for (const [value, parent] of [["task-move", undefined], ["task-move-child", "task-move"], ["task-other", undefined]] as const) {
    await seed.createSession({ id: id(value), projectID: id("project-fixture"), slug: value, title: value, directory: root, version: "test", ...(parent ? { parentID: id(parent) } : {}) });
  }
  // This connection's own claim is not another process.
  await seed.getSession(id("task-move"));
  assert.deepEqual(await seed.liveSessionOwners(id("task-move")), []);
  seed.close();

  const env = { ...process.env, ORVLET_SESSION_DB_PATH: dbPath };
  const owners = () => readOrvletSessionLiveOwners({ env, sessionId: "task-move" });
  assert.deepEqual(await owners(), [], "nobody holds the task");
  await refuseWhileOpenElsewhere(env, "task-move");

  const holder = await writer(dbPath, "task-move");
  t.after(() => holder.close());
  assert.deepEqual(await owners(), [holder.pid]);
  await assert.rejects(refuseWhileOpenElsewhere(env, "task-move"), new RegExp(`Task task-move is open in another Orvlet process \\(pid ${holder.pid}\\)`, "u"));
  // Another task's owner does not block this one.
  const unrelated = await writer(dbPath, "task-other");
  t.after(() => unrelated.close());
  assert.deepEqual(await owners(), [holder.pid]);
  await holder.close();
  assert.deepEqual(await owners(), [], "a closed owner released its claim");

  // A child session that another process holds open blocks the move of its parent.
  const child = await writer(dbPath, "task-move-child");
  t.after(() => child.close());
  await assert.rejects(refuseWhileOpenElsewhere(env, "task-move"), new RegExp(`pid ${child.pid}`, "u"));
  // A process that exited without releasing its claim does not count.
  await child.close(true);
  assert.deepEqual(await owners(), []);
  await refuseWhileOpenElsewhere(env, "task-move");
  await unrelated.close();
});
