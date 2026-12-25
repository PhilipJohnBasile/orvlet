// Run with: pnpm exec tsx --test tests/storage-encryption-binding.test.ts
// Encrypted local storage (specs/encrypted-storage.md, "Formats"):
// - a sealed value is bound to its table, column AND row, so ciphertext moved to another row or
//   another task is refused (EncryptedStorageLockedError), never shown as the other row's content;
// - plaintext that happens to look like an envelope (for example a todo a prompt-injected model
//   wrote) is stored unambiguously and round-trips as plaintext in plaintext and encrypted mode, and
//   through a conversion in both directions.
// The OS keychain is the credential-encryption test double: no Keychain prompt can occur.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SqliteSessionStore } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/sqlite-session-store.ts";
import {
  forgetStorageKeys,
  registerStorageKey,
  setStorageKeyProvider,
} from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/content-cipher.ts";
import { ENCRYPTED_TASK_TITLE, TaskIndexRepo } from "../packages/services/src/session/taskIndexRepo.ts";
import {
  registerHostStorageKey,
  writeTaskStorageGuard,
} from "../packages/services/src/encryptedStorage/taskIndexCipher.ts";
import {
  EncryptedStorageLockedError,
  STORAGE_KEY_CREDENTIAL,
  generateStorageKey,
  parseStorageKey,
} from "../packages/shared/src/storage-encryption.ts";
import { createHarnessService, harnessPaths } from "./fixtures/encrypted-storage-harness.ts";

const OS_KEY = randomBytes(32).toString("hex");

/** Plaintext values that look like envelopes of every version, and like the escape itself. */
const LOOKALIKES = [
  `orvenc1:0123456789abcdef:${"A".repeat(48)}`,
  `orvenc2:0123456789abcdef:${"B".repeat(48)}`,
  `ORVENC2:0123456789abcdef:${"C".repeat(48)}`,
  `orvraw:orvenc1:0123456789abcdef:${"D".repeat(48)}`,
  "orvraw:",
  "orvenc",
];

function setSessionGuard(dbPath: string, mode: "plaintext" | "encrypted", keyId: string | null) {
  const db = new DatabaseSync(dbPath);
  db.function("orvlet_task_deleting", () => 0);
  db.function("orvlet_task_owner", () => "ciphertext-tamper-fixture");
  db.function("orvlet_task_owner_pid", () => process.pid);
  try {
    const upsert = db.prepare(
      `insert into local_setting (scope, scope_id, namespace, key, value, schema_version, time_created, time_updated)
       values ('storage', 'global', 'encryption', ?, ?, 1, 0, 0)
       on conflict(scope, scope_id, namespace, key) do update set value = excluded.value`,
    );
    upsert.run("mode", mode);
    upsert.run("titles", mode);
    if (keyId) upsert.run("key_id", keyId);
  } finally {
    db.close();
  }
}

async function withDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-enc-binding-"));
  forgetStorageKeys();
  setStorageKeyProvider(undefined);
  try {
    await run(dir);
  } finally {
    forgetStorageKeys();
    setStorageKeyProvider(undefined);
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeSession(store: SqliteSessionStore, id: string, text: string, title = `Title ${text}`) {
  const now = Date.now();
  await store.createSession({ id, projectID: "proj", slug: id, directory: "/tmp/p", title, version: "t" } as never);
  await store.saveMessage({ id: `${id}_m`, sessionID: id, role: "user", time: { created: now } } as never);
  await store.savePart({ id: `${id}_p`, sessionID: id, messageID: `${id}_m`, type: "text", text, time: { start: now, end: now } } as never);
  await store.updateTodos({ sessionID: id as never, todos: [{ content: `todo ${text}`, status: "pending", priority: "high" }] as never });
  await store.saveSessionInput({ id: `${id}_i`, sessionID: id as never, kind: "prompt", delivery: "queue", payload: { text: `queued ${text}` } });
}

function swap(dbPath: string, table: string, column: string, where: string, a: string, b: string) {
  const db = new DatabaseSync(dbPath);
  db.function("orvlet_task_deleting", () => 0);
  db.function("orvlet_task_owner", () => "ciphertext-tamper-fixture");
  db.function("orvlet_task_owner_pid", () => process.pid);
  try {
    const read = db.prepare(`select ${column} as v from ${table} where ${where} = ?`);
    const va = (read.get(a) as { v: string }).v;
    const vb = (read.get(b) as { v: string }).v;
    const write = db.prepare(`update ${table} set ${column} = ? where ${where} = ?`);
    write.run(vb, a);
    write.run(va, b);
  } finally {
    db.close();
  }
}

test("session store: ciphertext moved to another row or task is refused, never read as that row", async () => {
  await withDir(async (dir) => {
    const dbPath = join(dir, "db.sqlite");
    const store = await SqliteSessionStore.openStartup({ dbPath });
    try {
      const key = generateStorageKey();
      registerStorageKey(key);
      setSessionGuard(dbPath, "encrypted", key.keyId);
      await writeSession(store, "sess_a", "alpha-secret");
      await writeSession(store, "sess_b", "bravo-secret");
      // Sanity: both read back before tampering.
      assert.match(JSON.stringify(await store.messages({ sessionID: "sess_a" as never })), /alpha-secret/);

      swap(dbPath, "part", "data", "session_id", "sess_a", "sess_b");
      await assert.rejects(store.messages({ sessionID: "sess_a" as never }), EncryptedStorageLockedError);
      await assert.rejects(store.messages({ sessionID: "sess_b" as never }), EncryptedStorageLockedError);

      swap(dbPath, "todo", "content", "session_id", "sess_a", "sess_b");
      await assert.rejects(store.readTodos({ sessionID: "sess_a" as never }), EncryptedStorageLockedError);

      swap(dbPath, "session", "title", "id", "sess_a", "sess_b");
      await assert.rejects(store.getSession("sess_a" as never), EncryptedStorageLockedError);

      swap(dbPath, "session_input", "payload", "session_id", "sess_a", "sess_b");
      await assert.rejects(store.listSessionInputs({ sessionID: "sess_a" as never }), EncryptedStorageLockedError);

      // The guards accept only format 2 envelopes: neither a format 1 value nor escaped plaintext.
      const raw = new DatabaseSync(dbPath);
      raw.function("orvlet_task_deleting", () => 0);
      raw.function("orvlet_task_owner", () => "ciphertext-tamper-fixture");
      raw.function("orvlet_task_owner_pid", () => process.pid);
      try {
        for (const value of [LOOKALIKES[0], `orvraw:${LOOKALIKES[1]}`]) {
          assert.throws(
            () => raw.prepare("update todo set content = ? where session_id = 'sess_a'").run(value),
            /orvlet_encrypted_storage_requires_sealed_content/,
          );
        }
      } finally {
        raw.close();
      }
    } finally {
      store.close();
    }
  });
});

test("session store: plaintext that looks like an envelope round-trips in both modes", async () => {
  await withDir(async (dir) => {
    const dbPath = join(dir, "db.sqlite");
    const store = await SqliteSessionStore.openStartup({ dbPath });
    try {
      const write = async (id: string) => {
        await store.createSession({ id, projectID: "proj", slug: id, directory: "/tmp/p", title: LOOKALIKES[0], version: "t" } as never);
        await store.updateTodos({
          sessionID: id as never,
          todos: LOOKALIKES.map((content) => ({ content, status: "pending", priority: "low" })) as never,
        });
        for (const text of LOOKALIKES) {
          await store.recordInputHistory({ projectID: "proj" as never, sessionID: id as never, text, kind: "prompt" as never });
        }
      };
      const check = async (id: string) => {
        assert.equal((await store.getSession(id as never))?.title, LOOKALIKES[0]);
        assert.deepEqual((await store.readTodos({ sessionID: id as never })).map((todo) => todo.content), LOOKALIKES);
        const recalled: string[] = [];
        for (let skip = 0; skip < LOOKALIKES.length; skip += 1) {
          recalled.push((await store.recallPreviousInputHistory({ projectID: "proj" as never, skip }))!.text);
        }
        assert.deepEqual(new Set(recalled), new Set(LOOKALIKES));
      };

      await write("sess_plain");
      await check("sess_plain");

      const key = generateStorageKey();
      registerStorageKey(key);
      setSessionGuard(dbPath, "encrypted", key.keyId);
      await check("sess_plain");
      await write("sess_sealed");
      await check("sess_sealed");
      const raw = new DatabaseSync(dbPath);
      raw.function("orvlet_task_deleting", () => 0);
      raw.function("orvlet_task_owner", () => "ciphertext-tamper-fixture");
      raw.function("orvlet_task_owner_pid", () => process.pid);
      try {
        const stored = raw.prepare("select content from todo where session_id = 'sess_sealed'").all() as { content: string }[];
        assert.ok(stored.every((row) => !LOOKALIKES.includes(row.content)), "sealed on disk in encrypted mode");
      } finally {
        raw.close();
      }
    } finally {
      store.close();
    }
  });
});

test("task index: ciphertext moved to another task is refused; lookalike titles round-trip", async () => {
  await withDir(async (dir) => {
    const indexPath = join(dir, "tasks-index.sqlite");
    const repo = new TaskIndexRepo(indexPath);
    try {
      const sync = (taskId: string, title: string, text: string) =>
        repo.syncTaskMeta({
          meta: {
            taskId,
            traceId: `orvlet-${taskId}`,
            title,
            workspacePath: "/tmp/p",
            createdAt: 1,
            updatedAt: 1,
            mode: "build",
            provider: "orvlet",
          } as never,
          searchableText: text,
        });
      // Plaintext mode: a lookalike title is kept as plaintext.
      await sync("task_plain", LOOKALIKES[1]!, "plain text");
      assert.equal((await repo.listTaskMetas({ workspacePath: "/tmp/p" })).find((m) => m.taskId === "task_plain")?.title, LOOKALIKES[1]);

      const key = generateStorageKey();
      registerHostStorageKey(key);
      const db = new DatabaseSync(indexPath);
      try {
        writeTaskStorageGuard(db, { mode: "encrypted", titles: "encrypted", keyId: key.keyId });
      } finally {
        db.close();
      }
      await sync("task_a", "Alpha title", "alpha text");
      await sync("task_b", "Bravo title", "bravo text");
      await sync("task_look", LOOKALIKES[0]!, "look text");
      const titles = async () =>
        Object.fromEntries((await repo.listTaskMetas({ workspacePath: "/tmp/p" })).map((m) => [m.taskId, m.title]));
      assert.equal((await titles()).task_look, LOOKALIKES[0]);
      assert.equal((await titles()).task_plain, LOOKALIKES[1]);

      const raw = new DatabaseSync(indexPath);
      try {
        const read = raw.prepare("select title, meta_json, sealed_text from tasks where task_id = ?");
        const a = read.get("task_a") as Record<string, string>;
        const b = read.get("task_b") as Record<string, string>;
        const write = raw.prepare("update tasks set title = ?, meta_json = ?, sealed_text = ? where task_id = ?");
        write.run(b.title, b.meta_json, b.sealed_text, "task_a");
        write.run(a.title, a.meta_json, a.sealed_text, "task_b");
      } finally {
        raw.close();
      }
      const swapped = await titles();
      assert.equal(swapped.task_a, ENCRYPTED_TASK_TITLE, "task A never shows task B's title");
      assert.equal(swapped.task_b, ENCRYPTED_TASK_TITLE);
      const search = await repo.searchSessions({ workspaceKey: "/tmp/p", query: "bravo", limit: 5 });
      assert.ok(search.items.every((item) => item.sessionId !== "task_a"), "B's text is not matched as A's");
    } finally {
      repo.close();
    }
  });
});

test("conversion: lookalike plaintext survives encrypt and decrypt unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-enc-binding-conv-"));
  try {
    const paths = harnessPaths(root);
    mkdirSync(join(paths.dataRoot, "cli", "db"), { recursive: true });
    const store = await SqliteSessionStore.openStartup({ dbPath: paths.sessionDbPath });
    try {
      await store.createSession({ id: "sess_c", projectID: "proj", slug: "c", directory: "/tmp/project", title: LOOKALIKES[1], version: "t" } as never);
      await store.updateTodos({
        sessionID: "sess_c" as never,
        todos: LOOKALIKES.map((content) => ({ content, status: "pending", priority: "low" })) as never,
      });
    } finally {
      store.close();
    }
    const { service, credentials } = createHarnessService(root, OS_KEY);
    await service.start();
    await service.enable({ encryptTitles: true });
    await service.idle();
    assert.equal((await service.getStatus()).conversion, null);
    const key = parseStorageKey((await credentials.load(STORAGE_KEY_CREDENTIAL))!);
    const read = async () => {
      forgetStorageKeys();
      setStorageKeyProvider(async (keyId) => (keyId === key.keyId ? key : undefined));
      const reopened = await SqliteSessionStore.openStartup({ dbPath: paths.sessionDbPath });
      try {
        return {
          title: (await reopened.getSession("sess_c" as never))?.title,
          todos: (await reopened.readTodos({ sessionID: "sess_c" as never })).map((todo) => todo.content),
        };
      } finally {
        reopened.close();
      }
    };
    assert.deepEqual(await read(), { title: LOOKALIKES[1], todos: LOOKALIKES });
    await service.disable();
    await service.idle();
    assert.equal((await service.getStatus()).mode, "plaintext");
    assert.deepEqual(await read(), { title: LOOKALIKES[1], todos: LOOKALIKES });
  } finally {
    forgetStorageKeys();
    setStorageKeyProvider(undefined);
    await rm(root, { recursive: true, force: true });
  }
});
