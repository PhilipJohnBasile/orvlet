import { registerTaskStoreConnectionAdmission } from "@orvlet/shared/node";
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/encrypted-session-store.test.ts
// The session store in encrypted mode (specs/encrypted-storage.md): content written while the guard
// says `encrypted` is ciphertext on disk and reads back; plaintext rows still read (detection first);
// the database triggers refuse plaintext content; a missing or wrong key fails with
// EncryptedStorageLockedError and never returns ciphertext or a guess; artifact files are sealed.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  EncryptedStorageLockedError,
  generateStorageKey,
  isSealedStorageFile,
  type StorageKey,
} from "@orvlet/shared/storage-encryption";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.ts";
import {
  forgetStorageKeys,
  registerStorageKey,
  setStorageKeyProvider,
} from "../src/storage/session-store/content-cipher.ts";
import { NodeToolArtifactStore } from "../src/storage/index.ts";

const MARKER = "PLAINTEXT-MARKER-4f1c";

function setGuard(dbPath: string, mode: "plaintext" | "encrypted", titles: "plaintext" | "encrypted", keyId: string | null) {
  const db = new DatabaseSync(dbPath);
  const dbAdmission = registerTaskStoreConnectionAdmission(db);
  try {
    const upsert = db.prepare(
      `insert into local_setting (scope, scope_id, namespace, key, value, schema_version, time_created, time_updated)
       values ('storage', 'global', 'encryption', ?, ?, 1, 0, 0)
       on conflict(scope, scope_id, namespace, key) do update set value = excluded.value`,
    );
    upsert.run("mode", mode);
    upsert.run("titles", titles);
    if (keyId) upsert.run("key_id", keyId);
    else db.prepare("delete from local_setting where scope = 'storage' and key = 'key_id'").run();
  } finally {
    dbAdmission.release();
    db.close();
  }
}

async function withStore(run: (store: SqliteSessionStore, dir: string, dbPath: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-encrypted-store-"));
  const dbPath = join(dir, "db.sqlite");
  const store = await SqliteSessionStore.openStartup({ dbPath });
  forgetStorageKeys();
  setStorageKeyProvider(undefined);
  try {
    await run(store, dir, dbPath);
  } finally {
    store.close();
    forgetStorageKeys();
    setStorageKeyProvider(undefined);
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeTranscript(store: SqliteSessionStore, sessionId: string, text: string) {
  const now = Date.now();
  await store.createSession({
    id: sessionId as never,
    projectID: "proj" as never,
    slug: sessionId,
    directory: "/tmp/project",
    title: `Title ${text}`,
    version: "test",
  } as never);
  await store.saveMessage({ id: `${sessionId}_m1`, sessionID: sessionId, role: "user", time: { created: now } } as never);
  await store.savePart({
    id: `${sessionId}_p1`,
    sessionID: sessionId,
    messageID: `${sessionId}_m1`,
    type: "text",
    text,
    time: { start: now, end: now },
  } as never);
  await store.saveSessionEntry({ id: `${sessionId}_e1`, sessionID: sessionId, type: "note", time: { created: now, updated: now }, data: { text } } as never);
  await store.updateTodos({ sessionID: sessionId as never, todos: [{ content: `todo ${text}`, status: "pending", priority: "high", id: "s_1", summary: `summary ${text}`, verification: `checked ${text}`, note: `note ${text}` }] as never });
  await store.recordInputHistory({ projectID: "proj" as never, sessionID: sessionId as never, text: `prompt ${text}`, kind: "prompt" as never });
  await store.saveSessionInput({ id: `${sessionId}_i1`, sessionID: sessionId as never, kind: "prompt", delivery: "queue", payload: { text: `queued ${text}` } });
}

async function readTranscript(store: SqliteSessionStore, sessionId: string) {
  const session = await store.getSession(sessionId as never);
  const messages = await store.messages({ sessionID: sessionId as never });
  const entries = await store.sessionEntries({ sessionID: sessionId as never });
  const todos = await store.readTodos({ sessionID: sessionId as never });
  const inputs = await store.listSessionInputs({ sessionID: sessionId as never });
  const history = await store.recallPreviousInputHistory({ projectID: "proj" as never });
  return JSON.stringify({ title: session?.title, messages, entries, todos, inputs, history: history?.text });
}

test("a todo's step id, summary, verification and note round-trip with its text (row 2159)", async () => {
  await withStore(async (store) => {
    await writeTranscript(store, "sess_steps", "steps");
    const [todo] = await store.readTodos({ sessionID: "sess_steps" as never });
    assert.deepEqual(todo, { content: "todo steps", status: "pending", priority: "high", id: "s_1", summary: "summary steps", verification: "checked steps", note: "note steps" });
    await store.updateTodos({ sessionID: "sess_steps" as never, todos: [{ content: "plain", status: "completed", priority: "low" }] as never });
    assert.deepEqual(await store.readTodos({ sessionID: "sess_steps" as never }), [{ content: "plain", status: "completed", priority: "low" }], "a todo without step facts reads as before");
  });
});

test("encrypted mode seals every content column on disk and reads it back", async () => {
  await withStore(async (store, _dir, dbPath) => {
    await writeTranscript(store, "sess_plain", `${MARKER}-before`);
    const key = generateStorageKey();
    registerStorageKey(key);
    setGuard(dbPath, "encrypted", "encrypted", key.keyId);
    await writeTranscript(store, "sess_sealed", `${MARKER}-after`);
    const raw = new DatabaseSync(dbPath);
  const rawAdmission = registerTaskStoreConnectionAdmission(raw);
    const dump = JSON.stringify([
      raw.prepare("select data from message where session_id = 'sess_sealed'").all(),
      raw.prepare("select data from part where session_id = 'sess_sealed'").all(),
      raw.prepare("select data from session_entry where session_id = 'sess_sealed'").all(),
      raw.prepare("select content from todo where session_id = 'sess_sealed'").all(),
      raw.prepare("select text, attachments from input_history where session_id = 'sess_sealed'").all(),
      raw.prepare("select payload from session_input where session_id = 'sess_sealed'").all(),
      raw.prepare("select title from session where id = 'sess_sealed'").all(),
    ]);
    rawAdmission.release();
    raw.close();
    assert.ok(!dump.includes(`${MARKER}-after`), "no plaintext of the sealed session in its rows");
    assert.ok((dump.match(/orvenc2:/g) ?? []).length >= 7, dump.slice(0, 400));
    const reopened = await SqliteSessionStore.openStartup({ dbPath });
    try {
      assert.ok((await readTranscript(reopened, "sess_sealed")).includes(`${MARKER}-after`));
      // Detection first: rows written before encryption still read.
      assert.ok((await readTranscript(reopened, "sess_plain")).includes(`${MARKER}-before`));
    } finally {
      reopened.close();
    }
  });
});

test("the guard triggers refuse plaintext content in encrypted mode", async () => {
  await withStore(async (store, _dir, dbPath) => {
    await writeTranscript(store, "sess_a", "hello");
    setGuard(dbPath, "encrypted", "plaintext", generateStorageKey().keyId);
    const raw = new DatabaseSync(dbPath);
  const rawAdmission = registerTaskStoreConnectionAdmission(raw);
    try {
      for (const sql of [
        "update part set data = '{\"type\":\"text\",\"text\":\"leak\"}' where session_id = 'sess_a'",
        "update message set data = '{\"role\":\"user\"}' where session_id = 'sess_a'",
        "update session_entry set data = '{}' where session_id = 'sess_a'",
        "update todo set content = 'leak' where session_id = 'sess_a'",
        "update input_history set text = 'leak'",
        "update session_input set payload = '{}' where session_id = 'sess_a'",
      ]) {
        assert.throws(() => raw.exec(sql), /orvlet_encrypted_storage_requires_sealed_content/, sql);
      }
      // Titles follow their own guard (plaintext here).
      raw.exec("update session set title = 'visible title' where id = 'sess_a'");
    } finally {
      rawAdmission.release();
    raw.close();
    }
  });
});

test("a missing or wrong key fails closed on read and write, with no plaintext fallback", async () => {
  await withStore(async (store, _dir, dbPath) => {
    const key = generateStorageKey();
    registerStorageKey(key);
    setGuard(dbPath, "encrypted", "encrypted", key.keyId);
    await writeTranscript(store, "sess_locked", `${MARKER}-locked`);
    // Another process without the key (and a Host that cannot provide it).
    forgetStorageKeys();
    let asked = 0;
    setStorageKeyProvider(async () => {
      asked += 1;
      return undefined;
    });
    await assert.rejects(store.messages({ sessionID: "sess_locked" as never }), EncryptedStorageLockedError);
    await assert.rejects(store.getSession("sess_locked" as never), EncryptedStorageLockedError);
    await assert.rejects(store.listSessionInputs({ sessionID: "sess_locked" as never }), EncryptedStorageLockedError);
    await assert.rejects(writeTranscript(store, "sess_new", "x"), EncryptedStorageLockedError);
    assert.ok(asked > 0, "the Host was asked for the key");
    // The wrong key: authentication fails, nothing is returned.
    const wrong: StorageKey = { keyId: key.keyId, key: generateStorageKey().key };
    registerStorageKey(wrong);
    await assert.rejects(store.messages({ sessionID: "sess_locked" as never }), /could not be decrypted/);
    // The right key from the Host opens it again.
    forgetStorageKeys();
    setStorageKeyProvider(async (keyId) => (keyId === key.keyId ? key : undefined));
    assert.ok((await readTranscript(store, "sess_locked")).includes(`${MARKER}-locked`));
  });
});

test("artifact files are sealed in encrypted mode, except files the model reads by path", async () => {
  await withStore(async (store, dir, dbPath) => {
    const artifacts = new NodeToolArtifactStore({
      rootDir: join(dir, "artifacts"),
      imageCacheRootDir: join(dir, "image-cache"),
      videoCacheRootDir: join(dir, "video-cache"),
      sealing: () => store.artifactSealingKey(),
    });
    const key = generateStorageKey();
    registerStorageKey(key);
    setGuard(dbPath, "encrypted", "plaintext", key.keyId);
    const attachment = await artifacts.writeToolResultArtifact({
      sessionId: "sess_art" as never,
      toolCallId: "attachment-1",
      toolName: "attachment:image/png",
      content: `data:text/plain;base64,${Buffer.from(MARKER).toString("base64")}`,
      contentType: "text/plain",
    });
    const output = await artifacts.writeToolResultArtifact({
      sessionId: "sess_art" as never,
      toolCallId: "call-2",
      toolName: "Bash",
      content: `large output ${MARKER}`,
      contentType: "text/plain",
      readByPath: true,
    });
    assert.ok(isSealedStorageFile(await readFile(attachment.path!)));
    assert.equal(await readFile(output.path!, "utf8"), `large output ${MARKER}`);
    const read = await artifacts.readToolResultArtifact({ uri: attachment.uri });
    assert.ok(read.content.includes(Buffer.from(MARKER).toString("base64")));
    forgetStorageKeys();
    setStorageKeyProvider(async () => undefined);
    await assert.rejects(artifacts.readToolResultArtifact({ uri: attachment.uri }), EncryptedStorageLockedError);
    assert.equal((await readdir(join(dir, "artifacts", "sess_art"))).length, 2);
  });
});
