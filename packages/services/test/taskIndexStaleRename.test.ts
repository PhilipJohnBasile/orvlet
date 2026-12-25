// specs/workbench-discovery-ui.md: a title write to an archived task index row is refused, so a
// stale rename (the task was archived elsewhere while its rename dialog was open) can never
// resurrect the task in the stale window's active lists.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

const LOCAL = "/work/project";

function meta(taskId: string) {
  return {
    taskId,
    traceId: `trace-${taskId}`,
    title: taskId,
    workspacePath: LOCAL,
    createdAt: 1_000,
    updatedAt: 2_000,
    mode: "build" as const,
    provider: "orvlet" as const,
  };
}

async function withRepo(run: (repo: TaskIndexRepo) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-task-stale-rename-"));
  const repo = new TaskIndexRepo(join(dir, "tasks-index.sqlite"));
  try {
    await run(repo);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("a title patch is refused on an archived row and leaves the stored title untouched", async () => {
  await withRepo(async (repo) => {
    await repo.syncTaskMeta({ meta: meta("a") });
    await repo.updateTaskState({ workspacePath: LOCAL, taskId: "a", patch: { archived: true } });

    await assert.rejects(
      repo.updateTaskState({ workspacePath: LOCAL, taskId: "a", patch: { title: "Stale rename", titleOverridden: true } }),
      /archived/u,
    );

    const restored = await repo.updateTaskState({ workspacePath: LOCAL, taskId: "a", patch: { archived: false } });
    assert.equal(restored.title, "a", "the refused rename never reached the stored meta");
  });
});

test("unarchiving in the same patch may carry a title, and active rows rename as before", async () => {
  await withRepo(async (repo) => {
    await repo.syncTaskMeta({ meta: meta("a") });
    const renamed = await repo.updateTaskState({
      workspacePath: LOCAL,
      taskId: "a",
      patch: { title: "Renamed", titleOverridden: true },
    });
    assert.equal(renamed.title, "Renamed");

    await repo.updateTaskState({ workspacePath: LOCAL, taskId: "a", patch: { archived: true } });
    const back = await repo.updateTaskState({
      workspacePath: LOCAL,
      taskId: "a",
      patch: { archived: false, title: "Back", titleOverridden: true },
    });
    assert.equal(back.title, "Back");
  });
});
