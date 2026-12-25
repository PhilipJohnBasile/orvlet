import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

test("row 1836 session store rebinds multiple tasks across projects, keeps transcripts and folders on disk, and survives reload", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-session-bulk-1836-"));
  const projA = join(root, "proj-a");
  const projB = join(root, "proj-b");
  const dbPath = join(root, "sessions.sqlite");
  await mkdir(projA, { recursive: true });
  await mkdir(projB, { recursive: true });
  await writeFile(join(projA, "sentinel.txt"), "project A intact\n", "utf8");
  await writeFile(join(projB, "sentinel.txt"), "project B intact\n", "utf8");

  const store = await SqliteSessionStore.openStartup({ dbPath });
  try {
    for (const id of ["task-1", "task-2"]) {
      await store.createSession({
        id: id as never,
        projectID: "proj-a" as never,
        directory: projA,
        path: projA,
        slug: id,
        title: `Title ${id}`,
        version: "test",
        permission: [{ permission: "Bash", pattern: "*", action: "allow" }] as never,
      });
      await store.saveMessage({
        id: `msg-${id}` as never,
        sessionID: id as never,
        role: "user",
        time: { created: 123 },
      } as never);
    }

    for (const id of ["task-1", "task-2"]) {
      await store.moveSessionWorkspace({
        taskId: id,
        source: { workspacePath: projA },
        destination: { workspacePath: projB },
        projectId: "proj-b",
      });
    }
    store.close();

    // Reopen fresh instance from disk (simulating restart) and verify durability.
    const reopened = await SqliteSessionStore.openStartup({ dbPath });
    try {
      for (const id of ["task-1", "task-2"]) {
        const session = await reopened.getSession(id as never);
        assert.equal(session?.directory, projB);
        assert.equal(session?.path, projB);
        assert.equal(session?.title, `Title ${id}`);
        assert.deepEqual(session?.permission, [], "source allow rules are cleared on move");
        const messages = await reopened.messages({ sessionID: id as never });
        assert.equal(messages.length, 1, `transcript message preserved for ${id}`);
      }
      assert.ok((await stat(projA)).isDirectory());
      assert.ok((await stat(projB)).isDirectory());
      assert.equal(await readFile(join(projA, "sentinel.txt"), "utf8"), "project A intact\n");
      assert.equal(await readFile(join(projB, "sentinel.txt"), "utf8"), "project B intact\n");
    } finally {
      reopened.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
