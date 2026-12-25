// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-catalog-fork-privacy.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeToolArtifactStore, SqliteSessionStore } from "@orvlet/adapters/storage";
import { createMessageId, createPartId, createProjectId, createSessionId, type SessionId, type SessionTaskType } from "@orvlet/contracts";
import { forkSession } from "../src/orvlet-protocol/server-operations.ts";
import { rememberTemporarySession, resolveTemporarySessionStorageRoot } from "../src/orvlet-protocol/temporary-sessions.ts";
import { runSessionCatalogCommand, SessionCatalogError } from "../src/session-catalog.ts";

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "orvlet-catalog-privacy-"));
  const storage = join(home, ".orvlet");
  const dbPath = join(storage, "sessions.db");
  const env = { HOME: home, USERPROFILE: home, ORVLET_DATA_BASE_DIR: home, ORVLET_STORAGE_DIR: storage, ORVLET_SESSION_DB_PATH: dbPath };
  const root = resolveTemporarySessionStorageRoot(env);
  assert.equal(root, join(storage, "cli"));
  await mkdir(root, { recursive: true });
  const store = new SqliteSessionStore({ dbPath });
  const create = (id: SessionId, taskType: SessionTaskType, parentID?: SessionId) =>
    store.createSession({ id, parentID, taskType, directory: home, projectID: createProjectId("test"), slug: id, title: id, version: "test" });
  const catalog = (request: unknown) => runSessionCatalogCommand({ env, request });
  return { root, store, create, catalog, cleanup: () => rm(home, { recursive: true, force: true }) };
}

test("legacy fork checks the current revision and refuses a temporary chat before resolving the checkpoint", async () => {
  const sessionId = createSessionId("private");
  const context = { sessions: new Map([[sessionId, { temporary: true, stateRevision: 7 }]]) } as never;
  await assert.rejects(forkSession(context, { sessionId, expectedRevision: 6 }), { code: -32009 });
  await assert.rejects(forkSession(context, { sessionId, expectedRevision: 7 }), {
    code: -32010, data: { reasonCode: "guard.forkTemporaryChat" },
  });
});

test("the catalog hides a marked chat, its older fork and nested children even by direct id", async () => {
  const { root, store, create, catalog, cleanup } = await fixture();
  const chat = createSessionId("private");
  const fork = createSessionId("older_fork");
  const child = createSessionId("child");
  const ordinary = createSessionId("ordinary");
  try {
    try {
      await rememberTemporarySession(root, chat);
      await create(chat, "interactive");
      await create(fork, "fork", chat);
      await create(child, "subagent_child", fork);
      await create(ordinary, "interactive");
    } finally {
      store.close();
    }
    for (const sessionId of [chat, fork, child]) {
      for (const request of [
        { op: "get" }, { op: "subagents" }, { op: "fork" }, { op: "rename", title: "New title" },
        { op: "tag", tags: ["label"] }, { op: "delete" },
      ]) {
        await assert.rejects(catalog({ ...request, sessionId }), (error: unknown) =>
          error instanceof SessionCatalogError && error.code === "not_found");
      }
    }
    const page = await catalog({ op: "list", limit: 1 }) as { sessions: { sessionId: string }[]; nextCursor?: string };
    assert.deepEqual(page.sessions.map((row) => row.sessionId), [ordinary]);
    assert.equal(page.nextCursor, undefined);
    assert.deepEqual(await catalog({ op: "list", source: ["fork", "subagent_child"] }), { sessions: [] });
  } finally {
    await cleanup();
  }
});

test("an unreadable marker directory refuses catalog reads and forks", async () => {
  const { root, store, create, catalog, cleanup } = await fixture();
  const sessionId = createSessionId("unknown");
  try {
    try {
      await create(sessionId, "interactive");
    } finally {
      store.close();
    }
    // ENOTDIR is deterministic even for a privileged test runner.
    await writeFile(join(root, "temporary-sessions"), "invalid directory");
    for (const request of [{ op: "list" }, { op: "fork", sessionId }]) {
      await assert.rejects(catalog(request), (error: unknown) => error instanceof SessionCatalogError && error.code === "busy");
    }
  } finally {
    await cleanup();
  }
});

test("catalog deletion keeps the listed fork and only the parent artifact it links", async () => {
  const { root, store, create, catalog, cleanup } = await fixture();
  const parent = createSessionId("parent");
  const fork = createSessionId("fork");
  const artifacts = new NodeToolArtifactStore({
    rootDir: join(root, "artifacts"), imageCacheRootDir: join(root, "image-cache"), videoCacheRootDir: join(root, "video-cache"),
  });
  const write = (content: string) => artifacts.writeToolResultArtifact({
    sessionId: parent, toolCallId: "call", toolName: "Read", contentType: "text/plain", content,
  });
  try {
    const kept = await write("retained");
    const removed = await write("unlinked");
    try {
      await create(parent, "interactive");
      await create(fork, "fork", parent);
      const messageID = createMessageId();
      await store.saveMessage({ id: messageID, sessionID: fork, role: "user", agent: "orvlet", time: { created: 1 } });
      await store.savePart({ id: createPartId(), messageID, sessionID: fork, type: "text", text: kept.uri });
    } finally {
      store.close();
    }
    assert.deepEqual(await catalog({ op: "delete", sessionId: parent }), { deleted: [parent] });
    const page = await catalog({ op: "list" }) as { sessions: { sessionId: string }[] };
    assert.deepEqual(page.sessions.map((row) => row.sessionId), [fork]);
    assert.equal((await artifacts.readToolResultArtifact({ uri: kept.uri })).content, "retained");
    assert.ok(removed.path);
    await assert.rejects(stat(removed.path), { code: "ENOENT" });
  } finally {
    await cleanup();
  }
});
