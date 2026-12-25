// specs/task-loops.md: immutable observed facts use the existing encrypted session store.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { registerTaskStoreConnectionAdmission } from "@orvlet/shared/node";
import { generateStorageKey, type StorageKey } from "@orvlet/shared/storage-encryption";
import { repairReceiptSchema, repairReceiptId, REPAIR_RECEIPT_ENTRY_TYPE } from "@orvlet/shared";
import type { SessionEntryInfo } from "@orvlet/contracts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.ts";
import { forgetStorageKeys, registerStorageKey, setStorageKeyProvider } from "../src/storage/session-store/content-cipher.ts";

const runId = "00000000-0000-4000-8000-000000000001";
const sessionId = "sess_repair_store";
const identity = "remote:synthetic-fixture";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function raw(dbPath: string, action: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(dbPath), admission = registerTaskStoreConnectionAdmission(db);
  try { action(db); } finally { admission.release(); db.close(); }
}
function encryption(dbPath: string, key: StorageKey) {
  raw(dbPath, (db) => {
    const insert = db.prepare(`insert into local_setting
      (scope,scope_id,namespace,key,value,schema_version,time_created,time_updated)
      values ('storage','global','encryption',?,?,1,0,0)
      on conflict(scope,scope_id,namespace,key) do update set value=excluded.value`);
    insert.run("mode", "encrypted"); insert.run("titles", "plaintext"); insert.run("key_id", key.keyId);
  });
}
async function withStore(body: (f: { store: SqliteSessionStore; dbPath: string; directory: string }) => Promise<void>) {
  const temp = await mkdtemp(join(tmpdir(), "orvlet-repair-store-"));
  const dbPath = join(temp, "db.sqlite"), directory = join(temp, "workspace");
  const store = await SqliteSessionStore.openStartup({ dbPath });
  forgetStorageKeys(); setStorageKeyProvider(undefined);
  try {
    await store.createSession({ id: sessionId, projectID: "fixture-project", workspaceID: identity,
      slug: sessionId, directory, title: "Synthetic repair", version: "test" } as never);
    await body({ store, dbPath, directory });
  } finally {
    store.close(); forgetStorageKeys(); setStorageKeyProvider(undefined);
    await rm(temp, { recursive: true, force: true });
  }
}
function input(directory: string) {
  const receipt = repairReceiptSchema.parse({ version: 1, id: repairReceiptId(sessionId, runId, "started"),
    runId, sessionId, owner: { logEpoch: "fixture-epoch", branchGeneration: 0 }, iteration: 0,
    workspace: { workspacePath: directory, workspaceIdentity: identity, workspaceKey: identity }, observedAt: 1,
    kind: "started", prompt: "Synthetic failure", maxIterations: 2,
    check: { command: "node synthetic.mjs", timeoutMs: 10000, stages: [{ name: "check", command: "node synthetic.mjs" }] } });
  return { entry: { id: receipt.id, sessionID: sessionId, type: REPAIR_RECEIPT_ENTRY_TYPE,
    touchSession: false, time: { created: 1, updated: 1 }, data: receipt } as SessionEntryInfo,
    expectedDirectory: directory, expectedWorkspaceKey: identity, expectedBranchGeneration: 0 };
}
const current = { assertCurrent() {} };

test("insert-once retains an identical receipt but rejects conflicting content instead of upserting", async () => {
  await withStore(async ({ store, directory }) => {
    const value = input(directory);
    assert.equal(await store.appendSessionEntryOnce(value, current), true);
    assert.equal(await store.appendSessionEntryOnce(value, current), false);
    await assert.rejects(store.appendSessionEntryOnce({ ...value, entry: { ...value.entry,
      data: { ...value.entry.data as object, prompt: "conflicting failure" } } }, current), /different fact/u);
    const rows = await store.sessionEntries({ sessionID: sessionId as never, type: REPAIR_RECEIPT_ENTRY_TYPE });
    assert.equal(rows.length, 1); assert.deepEqual(rows[0]!.data, value.entry.data);
  });
});

test("path, canonical remote identity and branch predicates are part of the same atomic append", async () => {
  await withStore(async ({ store, directory, dbPath }) => {
    const value = input(directory);
    for (const changed of [{ ...value, expectedDirectory: directory + "-foreign" },
      { ...value, expectedWorkspaceKey: directory }, { ...value, expectedBranchGeneration: 1 }]) {
      await assert.rejects(store.appendSessionEntryOnce(changed, current), /workspace changed/u);
    }
    raw(dbPath, (db) => { db.prepare("update session set revert=? where id=?").run(JSON.stringify({ messageID: "m", branchGeneration: 1 }), sessionId); });
    await assert.rejects(store.appendSessionEntryOnce(value, current), /workspace changed/u);
    assert.equal((await store.sessionEntries({ sessionID: sessionId as never })).length, 0);
  });
});

for (const retire of ["live-owner", "branch", "workspace"] as const) {
  test(`append refuses ${retire} replacement across actual awaited storage-key readiness`, async () => {
    await withStore(async ({ store, directory, dbPath }) => {
      const key = generateStorageKey(); encryption(dbPath, key);
      const entered = deferred<void>(), ready = deferred<StorageKey | undefined>();
      setStorageKeyProvider(async () => { entered.resolve(); return ready.promise; });
      let owns = true;
      const pending = store.appendSessionEntryOnce(input(directory), { assertCurrent() {
        if (!owns) throw new Error("retired live owner");
      } });
      const refused = assert.rejects(pending, retire === "live-owner" ? /retired live owner/u : /workspace changed/u);
      await entered.promise;
      if (retire === "live-owner") owns = false;
      else raw(dbPath, (db) => {
        if (retire === "branch") db.prepare("update session set revert=? where id=?").run(JSON.stringify({ messageID: "m", branchGeneration: 1 }), sessionId);
        else db.prepare("update session set workspace_id=? where id=?").run("remote:replacement", sessionId);
      });
      ready.resolve(key); await refused;
      assert.equal((await store.sessionEntries({ sessionID: sessionId as never })).length, 0);
    });
  });
}

test("encrypted receipts reopen as inert history without a runner or active-loop restoration", async () => {
  await withStore(async ({ store, directory, dbPath }) => {
    const key = generateStorageKey(); registerStorageKey(key); encryption(dbPath, key);
    const value = input(directory);
    assert.equal(await store.appendSessionEntryOnce(value, current), true);
    raw(dbPath, (db) => {
      const data = db.prepare("select data from session_entry where id=?").get(value.entry.id) as { data: string };
      assert.match(data.data, /^orvenc2:/u); assert.ok(!data.data.includes("Synthetic failure"));
    });
    const reopened = await SqliteSessionStore.openStartup({ dbPath });
    try {
      const rows = await reopened.sessionEntries({ sessionID: sessionId as never, type: REPAIR_RECEIPT_ENTRY_TYPE });
      assert.deepEqual(rows[0]!.data, value.entry.data);
      assert.equal((await reopened.listSessionInputs({ sessionID: sessionId as never })).length, 0);
      assert.equal(await reopened.appendSessionEntryOnce(value, current), false);
    } finally { reopened.close(); }
  });
});
