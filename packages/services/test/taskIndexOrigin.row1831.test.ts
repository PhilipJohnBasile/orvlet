// The task index keeps the session origin (specs/composer-resume-session.md): the /resume source
// filter reads it from the list. Run with:
// cd packages/services && pnpm exec tsx --test test/taskIndexOrigin.row1831.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

const LOCAL = "/work/project";

function meta(taskId: string, origin?: "app" | "cli"): OrvletTaskMeta {
  return {
    taskId,
    traceId: `trace-${taskId}`,
    title: taskId,
    workspacePath: LOCAL,
    createdAt: 1_000,
    updatedAt: 2_000,
    mode: "build",
    provider: "orvlet",
    ...(origin ? { origin } : {}),
  };
}

async function withRepo(run: (repo: TaskIndexRepo) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-task-origin-"));
  const repo = new TaskIndexRepo(join(dir, "tasks-index.sqlite"));
  try {
    await run(repo);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("a CLI origin survives the index and is returned by the active list", async () => {
  await withRepo(async (repo) => {
    await repo.syncTaskMeta({ meta: meta("sess_cli", "cli") });
    await repo.syncTaskMeta({ meta: meta("sess_app", "app") });
    const list = await repo.queryTaskList({ kind: "active", workspaceScopes: [{ workspacePath: LOCAL }], sortBy: "updated" });
    assert.deepEqual(
      list.items.map((item) => [item.taskId, item.origin]),
      [["sess_cli", "cli"], ["sess_app", "app"]],
    );
  });
});

test("a later write without an origin does not erase the stored CLI mark", async () => {
  await withRepo(async (repo) => {
    await repo.syncTaskMeta({ meta: meta("sess_cli", "cli") });
    // An older agent's live snapshot has no origin; its write must keep the stored one.
    await repo.syncTaskMeta({ meta: meta("sess_cli") });
    const list = await repo.queryTaskList({ kind: "active", workspaceScopes: [{ workspacePath: LOCAL }], sortBy: "updated" });
    assert.equal(list.items[0]?.origin, "cli");
  });
});
