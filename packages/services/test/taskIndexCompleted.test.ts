// specs/task-quick-actions.md §3: the user's done flag in the task index. Set and cleared through
// updateTaskState, kept by snapshot syncs, cleared by clearTaskCompleted when the next turn starts.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

const LOCAL = "/work/project";
const REMOTE_IDENTITY = "remote:ssh:build-host:/work/project";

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
  const dir = await mkdtemp(join(tmpdir(), "orvlet-task-completed-"));
  const repo = new TaskIndexRepo(join(dir, "tasks-index.sqlite"));
  try {
    await run(repo);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("marking completed clears unread, survives snapshot syncs and is cleared on the next turn", async () => {
  await withRepo(async (repo) => {
    await repo.syncTaskMeta({ meta: meta("a") });
    const unread = await repo.updateTaskState({ workspacePath: LOCAL, taskId: "a", patch: { unreadAt: 5_000 } });
    assert.equal(typeof unread.unreadAt, "number");
    assert.equal(unread.completedAt, 0, "the index says not completed explicitly");

    const completed = await repo.updateTaskState({
      workspacePath: LOCAL,
      taskId: "a",
      patch: { completedAt: 9_000, unreadAt: undefined },
    });
    assert.equal(completed.completedAt, 9_000);
    assert.equal(completed.unreadAt, undefined);

    // A later runtime snapshot does not know the flag and must not drop it.
    const synced = await repo.syncTaskMeta({ meta: meta("a", { updatedAt: 3_000, title: "renamed by agent" }) });
    assert.equal(synced.completedAt, 9_000);
    // Neither may a snapshot that claims a different value: only updateTaskState writes it.
    const claimed = await repo.syncTaskMeta({ meta: meta("a", { completedAt: 0 }) });
    assert.equal(claimed.completedAt, 9_000);

    const cleared = await repo.clearTaskCompleted({ workspacePath: LOCAL, taskId: "a" });
    assert.equal(cleared?.completedAt, 0);
    assert.equal(await repo.clearTaskCompleted({ workspacePath: LOCAL, taskId: "a" }), null, "no-op when not set");
    const [listed] = await repo.listTaskMetas({ workspacePath: LOCAL });
    assert.equal(listed?.completedAt, 0);
  });
});

test("the flag is keyed by workspace identity, not by path", async () => {
  await withRepo(async (repo) => {
    await repo.syncTaskMeta({ meta: meta("same") });
    await repo.syncTaskMeta({ meta: meta("same", { workspaceIdentity: REMOTE_IDENTITY }) });
    await repo.updateTaskState({
      workspacePath: LOCAL,
      workspaceIdentity: REMOTE_IDENTITY,
      taskId: "same",
      patch: { completedAt: 7_000 },
    });
    const [local] = await repo.listTaskMetas({ workspacePath: LOCAL });
    const [remote] = await repo.listTaskMetas({ workspacePath: LOCAL, workspaceIdentity: REMOTE_IDENTITY });
    assert.equal(local?.completedAt, 0);
    assert.equal(remote?.completedAt, 7_000);
    assert.equal(await repo.clearTaskCompleted({ workspacePath: LOCAL, taskId: "same" }), null);
  });
});
