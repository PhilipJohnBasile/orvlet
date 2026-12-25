// Row 3180 (specs/settle-snooze.md): every task-index read that produces task meta must carry
// lastUserMessageAt. The sidebar's membership lists (listTaskMetas) omitted the column from their
// hand-written select, so the auto-settle clock never saw the user's own message time in the real
// app and fell back to agent activity.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

const LOCAL = "/work/project";

function meta(taskId: string, extra: Record<string, unknown> = {}) {
  return {
    taskId,
    traceId: `trace-${taskId}`,
    title: taskId,
    workspacePath: LOCAL,
    createdAt: 1_000,
    updatedAt: 2_000,
    mode: "build" as const,
    provider: "orvlet" as const,
    ...extra,
  };
}

test("row 3180: list, grouped and single reads all carry lastUserMessageAt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-task-last-user-"));
  const repo = new TaskIndexRepo(join(dir, "tasks-index.sqlite"));
  try {
    await repo.syncTaskMeta({ meta: meta("a") });
    await repo.noteUserMessage({ workspacePath: LOCAL, taskId: "a", at: 123_456 });

    const [listed] = await repo.listTaskMetas({ workspacePath: LOCAL });
    assert.equal(listed?.lastUserMessageAt, 123_456, "the sidebar membership list carries it");

    const listedAll = await repo.listTaskMetas({});
    assert.equal(listedAll[0]?.lastUserMessageAt, 123_456, "the unscoped list carries it");

    const single = await repo.getTaskMeta({ workspacePath: LOCAL, taskId: "a" });
    assert.equal(single?.lastUserMessageAt, 123_456, "the single-task read carries it");

    const queried = await repo.queryTaskList({
      workspaceScopes: [{ workspacePath: LOCAL }],
      kind: "active",
      sortBy: "updated",
    } as never);
    assert.equal(queried.items[0]?.lastUserMessageAt, 123_456, "the task-list query carries it");

    // A later agent snapshot must not move or erase the user's clock.
    const synced = await repo.syncTaskMeta({ meta: meta("a", { updatedAt: 999_999 }) });
    assert.equal(synced.lastUserMessageAt, 123_456);
    const [afterSync] = await repo.listTaskMetas({ workspacePath: LOCAL });
    assert.equal(afterSync?.lastUserMessageAt, 123_456);
    assert.equal(afterSync?.updatedAt, 999_999);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});
