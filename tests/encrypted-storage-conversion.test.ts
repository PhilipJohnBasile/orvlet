// Run with: pnpm exec tsx --test tests/encrypted-storage-conversion.test.ts
// Turning encrypted storage on and off (specs/encrypted-storage.md): existing transcripts, the task
// index and artifact files are converted in place; a conversion killed with SIGKILL at several
// points loses nothing and resumes; a wrong or missing key never yields plaintext; search keeps
// working in encrypted mode; and the conversion time of a large task is measured. The OS keychain
// is the credential-encryption test double: no Keychain prompt can occur.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SqliteSessionStore } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/sqlite-session-store.ts";
import {
  forgetStorageKeys,
  setStorageKeyProvider,
} from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/content-cipher.ts";
import { TaskIndexRepo, ENCRYPTED_TASK_TITLE } from "../packages/services/src/session/taskIndexRepo.ts";
import {
  EncryptedStorageLockedError,
  STORAGE_KEY_CREDENTIAL,
  isSealedStorageFile,
  parseStorageKey,
} from "../packages/shared/src/storage-encryption.ts";
import { forgetHostStorageKey } from "../packages/services/src/encryptedStorage/taskIndexCipher.ts";
import { createHarnessService, harnessPaths } from "./fixtures/encrypted-storage-harness.ts";

const MARKER = "zebracorn";
const OS_KEY = randomBytes(32).toString("hex");
const CHILD = join(import.meta.dirname, "fixtures", "encrypted-storage-child.ts");

async function seed(root: string, sessions: number, partsPerSession: number): Promise<void> {
  const paths = harnessPaths(root);
  mkdirSync(join(paths.dataRoot, "cli", "db"), { recursive: true });
  const store = await SqliteSessionStore.openStartup({ dbPath: paths.sessionDbPath });
  const now = Date.now();
  try {
    for (let s = 0; s < sessions; s += 1) {
      const id = `sess_${s}`;
      await store.createSession({ id, projectID: "proj", slug: id, directory: "/tmp/project", title: `Plan ${MARKER} ${s}`, version: "t" } as never);
      await store.saveMessage({ id: `${id}_m`, sessionID: id, role: "user", time: { created: now + s } } as never);
      for (let p = 0; p < partsPerSession; p += 1) {
        await store.savePart({
          id: `${id}_p${p}`,
          sessionID: id,
          messageID: `${id}_m`,
          type: "text",
          text: `${MARKER} part ${p} of ${s} ${"lorem ipsum dolor sit amet ".repeat(4)}`,
          time: { start: now, end: now },
        } as never);
      }
      await store.saveSessionEntry({ id: `${id}_e`, sessionID: id, type: "note", time: { created: now, updated: now }, data: { MARKER } } as never);
      await store.updateTodos({ sessionID: id as never, todos: [{ content: `${MARKER} todo`, status: "pending", priority: "low" }] as never });
    }
    await store.recordInputHistory({ projectID: "proj" as never, text: `${MARKER} prompt`, kind: "prompt" as never });
  } finally {
    store.close();
  }
  const repo = new TaskIndexRepo(paths.tasksIndexPath);
  try {
    for (let s = 0; s < sessions; s += 1) {
      await repo.syncTaskMeta({
        meta: {
          taskId: `sess_${s}`,
          traceId: `orvlet-sess_${s}`,
          title: `Plan ${MARKER} ${s}`,
          workspacePath: "/tmp/project",
          createdAt: now + s,
          updatedAt: now + s,
          mode: "build",
          provider: "orvlet",
        } as never,
        searchableText: `Discussed the ${MARKER} rollout for task ${s}`,
      });
    }
  } finally {
    repo.close();
  }
  mkdirSync(join(paths.artifactsRoot, "sess_0"), { recursive: true });
  for (let f = 0; f < 5; f += 1) {
    writeFileSync(join(paths.artifactsRoot, "sess_0", `attachment-${f}-tool-result-x${f}.txt`), `data:text/plain,${MARKER}-${f}`);
  }
}

/** Every byte on disk that holds content: both databases (with WAL) and the artifact files. */
function diskContains(root: string, needle: string): boolean {
  const paths = harnessPaths(root);
  const files = [paths.sessionDbPath, `${paths.sessionDbPath}-wal`, paths.tasksIndexPath, `${paths.tasksIndexPath}-wal`];
  for (const dir of readdirSync(join(paths.artifactsRoot, "sess_0"))) files.push(join(paths.artifactsRoot, "sess_0", dir));
  return files.some((file) => {
    try {
      return readFileSync(file).includes(Buffer.from(needle));
    } catch {
      return false;
    }
  });
}

function rowCounts(root: string): Record<string, number> {
  const db = new DatabaseSync(harnessPaths(root).sessionDbPath);
  try {
    const count = (table: string) => Number((db.prepare(`select count(1) as n from ${table}`).get() as { n: number }).n);
    return { part: count("part"), message: count("message"), session_entry: count("session_entry"), todo: count("todo"), session: count("session") };
  } finally {
    db.close();
  }
}

/** Reads every transcript through the real session store with the key from the credential store. */
async function readAllThroughStore(root: string, key: ReturnType<typeof parseStorageKey> | undefined, sessions: number): Promise<string> {
  forgetStorageKeys();
  setStorageKeyProvider(async (keyId) => (key && key.keyId === keyId ? key : undefined));
  const store = await SqliteSessionStore.openStartup({ dbPath: harnessPaths(root).sessionDbPath });
  try {
    const parts: string[] = [];
    for (let s = 0; s < sessions; s += 1) {
      const messages = await store.messages({ sessionID: `sess_${s}` as never });
      parts.push(JSON.stringify(messages), (await store.getSession(`sess_${s}` as never))?.title ?? "");
    }
    return parts.join("\n");
  } finally {
    store.close();
    setStorageKeyProvider(undefined);
  }
}

function runChild(root: string, action: "encrypt" | "decrypt" | "resume", killAfter: number) {
  // The child is the Node process itself (tsx as a loader), so its SIGKILL is observed directly.
  const result = spawnSync(process.execPath, ["--import", "tsx", CHILD, root, OS_KEY, action, String(killAfter)], {
    encoding: "utf8",
    timeout: 120_000,
  });
  return { signal: result.signal, stdout: result.stdout, stderr: result.stderr };
}

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-encrypted-storage-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("enable encrypts everything in place; disable restores plaintext and deletes the key", async () => {
  await withRoot(async (root) => {
    await seed(root, 6, 20);
    const counts = rowCounts(root);
    assert.ok(diskContains(root, MARKER));
    const { service, credentials } = createHarnessService(root, OS_KEY);
    await service.start();
    await service.enable({ encryptTitles: true });
    await service.idle();
    const status = await service.getStatus();
    assert.equal(status.mode, "encrypted");
    assert.equal(status.conversion, null, JSON.stringify(status));
    assert.equal(diskContains(root, MARKER), false, "no plaintext marker remains in the databases or files");
    assert.deepEqual(rowCounts(root), counts);
    const key = parseStorageKey((await credentials.load(STORAGE_KEY_CREDENTIAL))!);
    const transcripts = await readAllThroughStore(root, key, 6);
    assert.equal((transcripts.match(new RegExp(MARKER, "g")) ?? []).length, 6 * 20 + 6);
    // Search keeps working in encrypted mode (in memory), titles are readable, snippets decrypted.
    const repo = new TaskIndexRepo(harnessPaths(root).tasksIndexPath);
    try {
      const found = await repo.searchSessions({ workspaceKey: "/tmp/project", query: `${MARKER} rollout`, limit: 10 });
      assert.equal(found.total, 6);
      assert.ok(found.items.every((item) => item.title.includes(MARKER) && item.snippets[0]?.includes(MARKER)));
      const listing = await repo.queryTaskList({ workspaceScopes: [{ workspacePath: "/tmp/project" }], search: "rollout", limit: 3 } as never);
      assert.equal(listing.total, 6);
      assert.ok(listing.items[0]!.title.includes(MARKER));
    } finally {
      repo.close();
    }
    for (const file of readdirSync(join(harnessPaths(root).artifactsRoot, "sess_0"))) {
      assert.ok(isSealedStorageFile(readFileSync(join(harnessPaths(root).artifactsRoot, "sess_0", file))), file);
    }

    await service.disable();
    await service.idle();
    assert.equal((await service.getStatus()).mode, "plaintext");
    assert.ok(diskContains(root, MARKER), "plaintext again");
    assert.equal(await credentials.load(STORAGE_KEY_CREDENTIAL), null, "the key is deleted after decryption");
    assert.deepEqual(rowCounts(root), counts);
    assert.equal(((await readAllThroughStore(root, undefined, 6)).match(new RegExp(MARKER, "g")) ?? []).length, 6 * 20 + 6);
  });
});

test("a conversion killed at any point loses nothing and resumes (both directions)", async () => {
  for (const killAfter of [1, 5, 12, 20]) {
    await withRoot(async (root) => {
      await seed(root, 4, 20);
      const counts = rowCounts(root);
      const encrypt = runChild(root, "encrypt", killAfter);
      assert.equal(encrypt.signal, "SIGKILL", `killed after ${killAfter} units: ${encrypt.stdout} ${encrypt.stderr}`);
      assert.deepEqual(rowCounts(root), counts, "no row lost by the kill");
      const { service, credentials } = createHarnessService(root, OS_KEY);
      const key = parseStorageKey((await credentials.load(STORAGE_KEY_CREDENTIAL))!);
      // Mixed rows read correctly before the resume.
      assert.equal(((await readAllThroughStore(root, key, 4)).match(new RegExp(MARKER, "g")) ?? []).length, 4 * 20 + 4);
      forgetHostStorageKey(key.keyId);
      await service.start();
      await service.idle();
      assert.equal((await service.getStatus()).conversion, null, "resumed at startup and finished");
      assert.equal(diskContains(root, MARKER), false);

      const decrypt = runChild(root, "decrypt", killAfter);
      assert.equal(decrypt.signal, "SIGKILL", decrypt.stderr);
      assert.deepEqual(rowCounts(root), counts);
      const resumed = runChild(root, "resume", 0);
      assert.equal(resumed.signal, null, resumed.stderr);
      assert.match(resumed.stdout, /"mode":"plaintext"/);
      assert.ok(diskContains(root, MARKER));
      assert.equal(((await readAllThroughStore(root, undefined, 4)).match(new RegExp(MARKER, "g")) ?? []).length, 4 * 20 + 4);
    });
  }
});

test("a wrong or missing key gives a clear error and no plaintext fallback", async () => {
  await withRoot(async (root) => {
    await seed(root, 2, 5);
    const first = createHarnessService(root, OS_KEY);
    await first.service.start();
    await first.service.enable({ encryptTitles: true });
    await first.service.idle();
    const key = parseStorageKey((await first.credentials.load(STORAGE_KEY_CREDENTIAL))!);
    forgetHostStorageKey(key.keyId);
    // The Keychain item is gone: the credential store no longer has the key.
    await first.credentials.delete(STORAGE_KEY_CREDENTIAL);
    const second = createHarnessService(root, OS_KEY);
    await second.service.start();
    const status = await second.service.getStatus();
    assert.equal(status.keyAvailable, false);
    await assert.rejects(second.service.disable(), /encryption key is not available/);
    await assert.rejects(readAllThroughStore(root, undefined, 2), EncryptedStorageLockedError);
    const repo = new TaskIndexRepo(harnessPaths(root).tasksIndexPath);
    try {
      const metas = await repo.listTaskMetas({ workspacePath: "/tmp/project" });
      assert.equal(metas.length, 2);
      assert.ok(metas.every((meta) => meta.title === ENCRYPTED_TASK_TITLE), JSON.stringify(metas));
      const search = await repo.searchSessions({ workspaceKey: "/tmp/project", query: MARKER, limit: 5 });
      assert.equal(search.total, 0, "nothing is matched against ciphertext");
    } finally {
      repo.close();
    }
    // A wrong key (same id, other bytes) is rejected by authentication.
    const wrong = { keyId: key.keyId, key: randomBytes(32) };
    await assert.rejects(readAllThroughStore(root, wrong, 2), /could not be decrypted/);
    assert.equal(diskContains(root, MARKER), false, "the failed attempts wrote no plaintext");
  });
});

test("performance: converting a large task", { timeout: 300_000 }, async () => {
  await withRoot(async (root) => {
    const sessions = 40;
    const parts = 1_000;
    const seeded = performance.now();
    await seed(root, sessions, parts);
    const seedMs = performance.now() - seeded;
    const bytes = readFileSync(harnessPaths(root).sessionDbPath).length;
    const { service, credentials } = createHarnessService(root, OS_KEY);
    await service.start();
    const started = performance.now();
    await service.enable({ encryptTitles: false });
    await service.idle();
    const encryptMs = performance.now() - started;
    const key = parseStorageKey((await credentials.load(STORAGE_KEY_CREDENTIAL))!);
    const readStarted = performance.now();
    await readAllThroughStore(root, key, sessions);
    const readMs = performance.now() - readStarted;
    const decryptStarted = performance.now();
    await service.disable();
    await service.idle();
    const decryptMs = performance.now() - decryptStarted;
    console.log(
      `encrypted storage: ${sessions * parts} parts (${(bytes / 1024 / 1024).toFixed(1)} MiB session store, seeded in ${seedMs.toFixed(0)} ms): ` +
        `encrypt ${encryptMs.toFixed(0)} ms, read all transcripts ${readMs.toFixed(0)} ms, decrypt ${decryptMs.toFixed(0)} ms`,
    );
    assert.ok(encryptMs < 60_000);
  });
});
