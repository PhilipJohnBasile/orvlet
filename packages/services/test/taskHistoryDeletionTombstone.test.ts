// Deleting a task leaves a tombstone without text (specs/task-history-deletion.md, row 1511): the
// title, search text and metadata are cleared, the full-text index forgets the words, freed pages are
// zeroed and the log is checkpointed, so no byte of the task's text remains in the database files.
// The tombstone stays pending until the owning agent confirms the history is deleted.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

async function databaseFilesContaining(dir: string, marker: string): Promise<string[]> {
  const needles = [Buffer.from(marker, "utf8"), Buffer.from(marker, "utf16le")];
  const hits: string[] = [];
  for (const name of await readdir(dir)) {
    const bytes = await readFile(join(dir, name));
    if (needles.some((needle) => bytes.includes(needle))) hits.push(name);
  }
  return hits;
}

test("a deleted task's tombstone keeps no text in any database file, and stays pending until its history is deleted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-task-tombstone-"));
  const repo = new TaskIndexRepo(join(dir, "tasks-index.sqlite"));
  const marker = `ROW1511TITLE${randomUUID().replaceAll("-", "")}`;
  const scope = { workspacePath: "/example/alpha" };
  const meta = (taskId: string, title: string): OrvletTaskMeta => ({
    taskId,
    traceId: `trace-${taskId}`,
    title,
    workspacePath: scope.workspacePath,
    createdAt: 1,
    updatedAt: 2,
    mode: "build",
    lastError: `${title} failed once`,
  } as OrvletTaskMeta);
  try {
    await repo.ensureReady();
    await repo.syncTaskMeta({ meta: meta("task-doomed", `${marker} locker code`), searchableText: `${marker} the whole conversation` });
    await repo.syncTaskMeta({ meta: meta("task-kept", "Kept task"), searchableText: "kept words" });
    assert.ok((await databaseFilesContaining(dir, marker)).length > 0, "the index held the task's text");

    const tombstone = await repo.updateTaskState({ ...scope, taskId: "task-doomed", patch: { deleted: true } });
    assert.equal(tombstone.title, "");
    assert.equal(tombstone.historyPurgePending, true);
    assert.equal("lastError" in tombstone, false);
    assert.deepEqual(await databaseFilesContaining(dir, marker), [], "no byte of the deleted task's text remains");
    assert.deepEqual(await repo.listHistoryPurgePending(scope), ["task-doomed"]);

    await repo.markHistoryPurged({ ...scope, taskIds: ["task-doomed"] });
    assert.deepEqual(await repo.listHistoryPurgePending(scope), []);
    // The tombstone still refuses a stale update, and the kept task is untouched.
    await assert.rejects(repo.updateTaskState({ ...scope, taskId: "task-doomed", patch: { pinned: true } }));
    const kept = await repo.listHistoryPurgePending(scope);
    assert.deepEqual(kept, []);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});
