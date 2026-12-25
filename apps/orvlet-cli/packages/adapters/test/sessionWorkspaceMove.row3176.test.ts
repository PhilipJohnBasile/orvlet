import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

const move = { taskId: "move-a", source: { workspacePath: "/work/a" }, destination: { workspacePath: "/work/b" }, projectId: "b" };
async function fixture(run: (store: SqliteSessionStore, path: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-move-3176-"));
  const path = join(dir, "sessions.sqlite");
  const store = await SqliteSessionStore.openStartup({ dbPath: path });
  try {
    await store.createSession({ id: "move-a" as never, projectID: "a" as never, directory: "/work/a", path: "/work/a", slug: "a", title: "Original", version: "test", permission: [{ permission: "Bash", pattern: "*", action: "allow" }] as never });
    await run(store, path);
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
}

test("durable move changes exact binding, keeps task facts, clears source rules, replays and refuses stale source", async () => {
  await fixture(async (store) => {
    await store.moveSessionWorkspace(move);
    const session = await store.getSession("move-a" as never);
    assert.equal(session?.directory, "/work/b"); assert.equal(session?.path, "/work/b");
    assert.equal(session?.title, "Original"); assert.equal(session?.id, "move-a"); assert.deepEqual(session?.permission, []);
    await store.moveSessionWorkspace(move);
    await assert.rejects(store.moveSessionWorkspace({ ...move, destination: { workspacePath: "/work/c" } }), /stale/u);
    assert.equal((await store.getSession("move-a" as never))?.directory, "/work/b");
  });
});

test("another live storage connection blocks the move until it closes", async () => {
  await fixture(async (store, path) => {
    const other = new SqliteSessionStore({ dbPath: path });
    try { await other.getSession("move-a" as never); await assert.rejects(store.moveSessionWorkspace(move), /another writer/u); }
    finally { other.close(); }
    await store.moveSessionWorkspace(move);
  });
});

test("remote same-path identities remain exact; parent and child sessions refuse", async () => {
  await fixture(async (store) => {
    await store.createSession({ id: "child" as never, projectID: "a" as never, directory: "/work/a", slug: "child", title: "Child", version: "test", parentID: "move-a" as never });
    await assert.rejects(store.moveSessionWorkspace(move), /child/u);
    await assert.rejects(store.moveSessionWorkspace({ ...move, taskId: "child" }), /independent/u);
    assert.equal((await store.getSession("move-a" as never))?.directory, "/work/a");
  });
  await fixture(async (store) => {
    await store.createSession({ id: "remote" as never, projectID: "a" as never, directory: "/work/a", workspaceID: "remote:docker:one:/work/a" as never, slug: "r", title: "Remote", version: "test" });
    await assert.rejects(store.moveSessionWorkspace({ ...move, taskId: "remote" }), /stale/u);
    await store.moveSessionWorkspace({ ...move, taskId: "remote", source: { workspacePath: "/work/a", workspaceIdentity: "remote:docker:one:/work/a" }, destination: { workspacePath: "/work/b", workspaceIdentity: "remote:docker:one:/work/b" } });
    assert.equal((await store.getSession("remote" as never))?.workspaceID, "remote:docker:one:/work/b");
  });
});
