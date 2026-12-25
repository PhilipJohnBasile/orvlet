// Run with: pnpm exec tsx --test packages/services/test/automationTaskDeletion.row3212.test.ts
// Row 3212 (specs/task-history-deletion.md): scheduled tasks bound to a deleted task are deleted with it,
// other tasks' and other workspaces' scheduled tasks stay.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AutomationRepo } from "../src/session/automationRepo.js";
import { AutomationService } from "../src/session/automationService.js";

test("deleting tasks removes the scheduled tasks bound to them and nothing else", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row3212-")));
  const other = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row3212-other-")));
  const repo = new AutomationRepo(join(dir, "tasks-index.sqlite"));
  const service = new AutomationService(repo);
  try {
    const bound = (workspacePath: string, taskId: string) =>
      service.create({
        title: `follow-up ${taskId}`, cronExpr: "* * * * *", relativeDelayMinutes: 10, prompt: "x",
        workspacePath, recurring: false, agentProfile: "dot-research", targetTaskId: taskId,
      });
    const a = await bound(dir, "task-a");
    const b = await bound(dir, "task-b");
    const elsewhere = await bound(other, "task-a");
    const unbound = await service.create({ title: "plain", cronExpr: "0 3 * * *", prompt: "x", workspacePath: dir, recurring: true });
    assert.equal(await service.deleteBoundToTasks({ workspacePath: dir }, ["task-a"]), 1);
    const left = (await service.list()).map((item) => item.automationId).sort();
    assert.deepEqual(left, [b.automationId, elsewhere.automationId, unbound.automationId].sort());
    assert.ok(!left.includes(a.automationId));
    assert.equal(await service.deleteBoundToTasks({ workspacePath: dir }, ["task-a"]), 0, "idempotent");
    assert.equal(await service.deleteBoundToTasks({ workspacePath: dir }, ["task-b", "task-b"]), 1);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});
