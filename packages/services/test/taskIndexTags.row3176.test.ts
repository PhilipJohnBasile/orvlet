// specs/app-control-tools.md ("Task tags", row 3176): tags are Host-owned task-index metadata.
// Only updateTaskState writes them; runtime meta syncs and agent patches must never lose them.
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

async function withRepo(run: (repo: TaskIndexRepo) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-task-tags-"));
  const repo = new TaskIndexRepo(join(dir, "tasks-index.sqlite"));
  try {
    await run(repo);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("updateTaskState stores, replaces and clears tags", async () => {
  await withRepo(async (repo) => {
    await repo.syncTaskMeta({ meta: meta("a") });

    const tagged = await repo.updateTaskState({
      workspacePath: LOCAL,
      taskId: "a",
      patch: { tags: ["release", "now"] },
    });
    assert.deepEqual(tagged.tags, ["release", "now"]);

    const replaced = await repo.updateTaskState({
      workspacePath: LOCAL,
      taskId: "a",
      patch: { tags: ["later"] },
    });
    assert.deepEqual(replaced.tags, ["later"]);

    // "in" semantics: the key present with an empty value clears (the service passes undefined
    // for an emptied list); an unrelated patch must leave the stored tags untouched.
    const untouched = await repo.updateTaskState({ workspacePath: LOCAL, taskId: "a", patch: { pinned: true } });
    assert.deepEqual(untouched.tags, ["later"]);

    const cleared = await repo.updateTaskState({ workspacePath: LOCAL, taskId: "a", patch: { tags: undefined } });
    assert.equal(cleared.tags, undefined);
  });
});

test("runtime meta syncs and agent patches keep the stored tags", async () => {
  await withRepo(async (repo) => {
    await repo.syncTaskMeta({ meta: meta("a") });
    await repo.updateTaskState({ workspacePath: LOCAL, taskId: "a", patch: { tags: ["triage"] } });

    // A later runtime snapshot of the same task carries no tags; the stored ones survive.
    const synced = await repo.syncTaskMeta({ meta: meta("a", { updatedAt: 3_000, title: "Runtime title" }) });
    assert.equal(synced.title, "Runtime title");
    assert.deepEqual(synced.tags, ["triage"]);

    const patched = await repo.applyAgentPatch({
      workspacePath: LOCAL,
      taskId: "a",
      patch: { status: "running", updatedAt: 4_000 },
    });
    assert.deepEqual(patched?.tags, ["triage"]);
  });
});
