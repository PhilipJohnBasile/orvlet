// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-file-cleanup-retry.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { createMessageId, createPartId, createProjectId, createSessionId } from "@orvlet/contracts";
import { deleteTaskHistoryOp } from "../src/orvlet-protocol/server-dispatch-task-history.ts";
import {
  isRememberedTemporarySession, purgeTemporarySession, rememberTemporarySession,
  resolveTemporarySessionStorageRoot, sweepTemporarySessions,
} from "../src/orvlet-protocol/temporary-sessions.ts";

const root = createSessionId("root");
const child = createSessionId("child");
const fork = createSessionId("fork");
const neighbor = createSessionId("neighbor");
const absent = (path: string) => assert.rejects(stat(path), { code: "ENOENT" });

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-cleanup-retry-"));
  const storage = join(home, ".orvlet");
  const dbPath = join(storage, "sessions.db");
  const env = { HOME: home, USERPROFILE: home, ORVLET_DATA_BASE_DIR: home, ORVLET_STORAGE_DIR: storage, ORVLET_SESSION_DB_PATH: dbPath };
  const cliStorageRoot = resolveTemporarySessionStorageRoot(env);
  assert.equal(cliStorageRoot, join(storage, "cli"));
  let store = new SqliteSessionStore({ dbPath });
  t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  for (const [id, taskType, parentID] of [
    [root, "interactive"], [child, "subagent_child", root], [fork, "fork", root], [neighbor, "interactive"],
  ] as const) {
    await store.createSession({ id, taskType, parentID, directory: home, slug: id, title: "Private title", projectID: createProjectId("test"), version: "test" });
  }
  const file = async (...segments: string[]) => {
    const path = join(cliStorageRoot, ...segments);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "keep or remove");
    return path;
  };
  const childFile = await file("rollout", `model-io-${child}.jsonl`);
  const forkFile = await file("rollout", `model-io-${fork}.jsonl`);
  const neighborFile = await file("rollout", `model-io-${neighbor}.jsonl`);
  // A directory at a file path makes rm({ force: true }) fail even under elevated privileges.
  const obstacle = join(cliStorageRoot, "debug", `model-io-${child}.jsonl`);
  const db = () => (store as unknown as { db: DatabaseSync }).db;
  const pending = () => db().prepare("select value from local_setting where scope = 'session_file_cleanup'").get()?.value;
  const remove = (workspaceIdentity?: string) => deleteTaskHistoryOp(
    { sessions: new Map(), deps: { env, sessionStore: store } } as never,
    { workspacePath: home, workspaceIdentity, taskIds: [root] },
  );
  const temporary = () => ({ cliStorageRoot, sessionStore: store, wipeEngineCaches: async () => ({
    sessions: 0, requests: 0, completed: 0, failed: 0, keptEntriesDropped: 0, diskFiles: 0, diskBytes: 0, diskVerifiedZero: 0, diskFailed: 0,
  }) });
  return {
    home, dbPath, cliStorageRoot, file, childFile, forkFile, neighborFile, obstacle, remove, temporary, db, pending,
    get store() { return store; },
    reopen() { store.close(); store = new SqliteSessionStore({ dbPath }); },
  };
}

test("retry removes child files after restart, verifies scope and keeps the fork and the parent file it links", async (t) => {
  const f = await fixture(t);
  const messageID = createMessageId();
  await f.store.saveMessage({ id: messageID, sessionID: fork, role: "user", agent: "orvlet", time: { created: 1 } });
  const artifact = "tool-result-00000000-0000-4000-8000-000000000001";
  await f.store.savePart({ id: createPartId(), messageID, sessionID: fork, type: "text", text: `orvlet-artifact://${root}/${artifact}` });
  const kept = await f.file("artifacts", root, `call-${artifact}.json`);
  await mkdir(f.obstacle, { recursive: true });
  assert.equal((await f.remove()).refused.length, 1);
  assert.equal(await f.store.getSession(child), null);
  await stat(f.childFile);
  const receipt = String(f.pending());
  assert.ok(receipt.includes(child) && !receipt.includes(f.home) && !receipt.includes("Private title") && !receipt.includes(fork));
  f.reopen();
  await rm(f.obstacle, { recursive: true });
  assert.equal((await f.remove("remote:ssh:other:" + f.home)).refused.length, 1);
  await stat(f.childFile);
  f.db().prepare("update local_setting set value = ? where scope = 'session_file_cleanup'").run(receipt.replace(child, neighbor));
  assert.equal((await f.remove()).refused.length, 1);
  await stat(f.neighborFile);
  f.db().prepare("update local_setting set value = ? where scope = 'session_file_cleanup'").run(receipt);
  const result = await f.remove();
  assert.deepEqual(result.deletedTaskIds, [root]);
  assert.equal(JSON.stringify(result).includes("fileCleanupToken"), false);
  await absent(f.childFile);
  for (const path of [f.forkFile, f.neighborFile, kept]) assert.equal(await readFile(path, "utf8"), "keep or remove");
  assert.equal(f.pending(), undefined);
  assert.ok(await f.store.getSession(fork));
  assert.ok(f.db().prepare("select 1 from deleted_task_id where id = ?").get(child));
});

test("temporary purge retries an interrupted checkpoint and failed file cleanup without following links", async (t) => {
  const f = await fixture(t);
  await rememberTemporarySession(f.cliStorageRoot, root);
  const reader = new DatabaseSync(f.dbPath, { readOnly: true });
  try {
    f.db().exec("pragma busy_timeout=0");
    reader.exec("begin");
    reader.prepare("select count(*) from session").get();
    await assert.rejects(purgeTemporarySession(f.temporary(), root), /will be retried/u);
  } finally {
    reader.close();
  }
  assert.equal(await f.store.getSession(fork), null);
  assert.ok(String(f.pending()).includes(fork));
  assert.ok(await isRememberedTemporarySession(f.cliStorageRoot, root));
  f.reopen();
  const exec = join(f.cliStorageRoot, "exec");
  const outside = join(f.home, "outside");
  await mkdir(join(outside, child), { recursive: true });
  await symlink(outside, exec);
  assert.equal(await sweepTemporarySessions(f.temporary(), "own"), 0);
  await stat(join(outside, child));
  await rm(exec);
  await mkdir(f.obstacle, { recursive: true });
  assert.equal(await sweepTemporarySessions(f.temporary(), "own"), 0);
  assert.ok(await isRememberedTemporarySession(f.cliStorageRoot, root));
  await stat(f.childFile);
  f.reopen();
  await rm(f.obstacle, { recursive: true });
  assert.equal(await sweepTemporarySessions(f.temporary(), "own"), 1);
  assert.equal(await isRememberedTemporarySession(f.cliStorageRoot, root), false);
  assert.equal(f.pending(), undefined);
  assert.equal(f.db().prepare("select 1 from deleted_task_id where id = ?").get(fork), undefined);
  await absent(f.forkFile);
  await absent(f.childFile);
  await stat(f.neighborFile);
});
