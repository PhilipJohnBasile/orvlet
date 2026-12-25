// specs/nested-sessions-hierarchy.md, "Moving and ordering": the user's nesting is stored in the task index,
// survives snapshot syncs and reopening, and is read back by the list queries.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

const LOCAL = "/work/project";
const meta = (taskId: string) => ({
  taskId, traceId: `trace-${taskId}`, title: taskId, workspacePath: LOCAL, createdAt: 1_000, updatedAt: 2_000,
  mode: "build" as const, provider: "orvlet" as const,
});

test("a parent and sibling order set through updateTaskState are stored and kept by snapshot syncs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-task-tree-"));
  const path = join(dir, "tasks-index.sqlite");
  let repo = new TaskIndexRepo(path);
  try {
    await repo.syncTaskMeta({ meta: meta("a") });
    await repo.syncTaskMeta({ meta: meta("b") });
    const updated = await repo.updateTaskState({
      workspacePath: LOCAL, taskId: "b", patch: { parentTaskId: "a", siblingOrder: 3 },
    });
    assert.equal(updated.parentTaskId, "a");
    assert.equal(updated.siblingOrder, 3);
    await repo.syncTaskMeta({ meta: meta("b") });
    const kept = await repo.getTaskMeta({ workspacePath: LOCAL, taskId: "b" });
    assert.equal(kept?.parentTaskId, "a", "a snapshot sync keeps the stored parent");
    assert.equal(kept?.siblingOrder, 3);
    repo.close();
    repo = new TaskIndexRepo(path);
    assert.equal((await repo.getTaskMeta({ workspacePath: LOCAL, taskId: "b" }))?.parentTaskId, "a", "reopening keeps it");
    const cleared = await repo.updateTaskState({ workspacePath: LOCAL, taskId: "b", patch: { parentTaskId: null, siblingOrder: 0 } });
    assert.equal(cleared.parentTaskId, undefined);
    assert.equal((await repo.getTaskMeta({ workspacePath: LOCAL, taskId: "b" }))?.parentTaskId, undefined);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});
