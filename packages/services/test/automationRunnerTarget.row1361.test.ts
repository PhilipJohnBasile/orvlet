// Run with: pnpm exec tsx --test packages/services/test/automationRunnerTarget.row1361.test.ts
// specs/runner-scheduled-automations-row1361.md: migration 0018 stores a runner execution target that
// updates keep; invalid or combined targets are refused; a run is admitted for a runner start only
// once and only while unsettled; the runner task is recorded once; cancel is a request on a running
// runner run only; running runner runs are listed for restart reconciliation.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AutomationRepo } from "../src/session/automationRepo.js";
import { AutomationService } from "../src/session/automationService.js";
import { toAutomationCreateParams } from "../src/orvlet-agent/automationCreateParams.js";

const TARGET = { kind: "runner" as const, environment: "build", expectedIdentity: "ssh://runner:2222/~/runners/app", mode: "build" as const, maxMinutes: 10 };

async function withService(run: (service: AutomationService, repo: AutomationRepo, dir: string) => Promise<void>) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-automation-runner-")));
  const repo = new AutomationRepo(join(dir, "tasks-index.sqlite"));
  const service = new AutomationService(repo);
  try {
    await run(service, repo, dir);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("migration 0018 stores the runner target, updates keep it, and the agent-service path passes it", async () => {
  await withService(async (service, repo, dir) => {
    const created = await service.create(
      toAutomationCreateParams({ title: "Nightly check", cronExpr: "0 3 * * *", prompt: "check", workspacePath: dir, recurring: true, executionTarget: TARGET }),
    );
    assert.deepEqual(created.executionTarget, TARGET);
    await service.update(created.automationId, { prompt: "check again" });
    assert.deepEqual((await repo.get(created.automationId, created.workspaceKey))?.executionTarget, TARGET);
    const local = await service.create({ title: "Local", cronExpr: "0 4 * * *", prompt: "x", workspacePath: dir, recurring: true });
    assert.equal(local.executionTarget, undefined);
    repo.close();
    const db = new DatabaseSync(join(dir, "tasks-index.sqlite"));
    try {
      const ids = db.prepare("SELECT id FROM tasks_schema_migration ORDER BY id").all().map((row) => row.id);
      assert.ok(ids.includes("0018_automation_runner_target"));
      db.prepare("UPDATE automations SET execution_target = 'not json' WHERE automation_id = ?").run(created.automationId);
    } finally {
      db.close();
    }
    const damaged = new AutomationRepo(join(dir, "tasks-index.sqlite"));
    try {
      assert.equal((await damaged.get(created.automationId, created.workspaceKey))?.executionTarget, "unreadable", "a damaged target never runs locally instead");
    } finally {
      damaged.close();
    }
  });
});

test("invalid and combined runner targets are refused", async () => {
  await withService(async (service, _repo, dir) => {
    const base = { title: "t", cronExpr: "0 3 * * *", prompt: "x", workspacePath: dir, recurring: true };
    await assert.rejects(service.create({ ...base, executionTarget: { ...TARGET, environment: "bad name!" } }), /Invalid automation runner target/u);
    await assert.rejects(service.create({ ...base, executionTarget: { ...TARGET, maxMinutes: 999 } }), /Invalid automation runner target/u);
    await assert.rejects(service.create({ ...base, executionTarget: { ...TARGET, mode: "yolo" as never } }), /Invalid automation runner target/u, "Full access is never offered");
    await assert.rejects(service.create({ ...base, recurring: false, targetTaskId: "task-1", executionTarget: TARGET }), /bound to an existing task/u);
    await assert.rejects(service.create({ ...base, workspaceIdentity: "remote:ssh:box:22:me:/srv/app", executionTarget: TARGET }), /local project/u);
  });
});

test("a run is admitted once, owned by its runner task, cancelled only while running, and listed for reconciliation", async () => {
  await withService(async (service, repo, dir) => {
    const automation = await service.create({ title: "t", cronExpr: "0 3 * * *", prompt: "x", workspacePath: dir, recurring: true, executionTarget: TARGET });
    const runId = `${automation.automationId}:1700000000000`;
    assert.equal(await repo.admitRunnerRun(runId, TARGET.expectedIdentity), false, "no claimed run, no command");
    await repo.ensureRunClaimed({ runId, automationId: automation.automationId, workspaceKey: automation.workspaceKey, scheduledAt: 1700000000000, trigger: "schedule" });
    assert.equal(await service.cancelRun(runId, { workspacePath: dir }), false, "nothing to cancel before the runner start");
    assert.equal(await repo.admitRunnerRun(runId, TARGET.expectedIdentity), true);
    assert.equal(await repo.admitRunnerRun(runId, TARGET.expectedIdentity), false, "a duplicate dispatch is not admitted again");
    assert.deepEqual((await repo.listRunningRunnerRuns()).map((run) => [run.runId, run.runnerTaskId]), [[runId, undefined]], "interrupted before submission");
    await repo.recordRunnerTask(runId, "r-0123456789ab");
    await repo.recordRunnerTask(runId, "r-ffffffffffff");
    assert.equal((await repo.getRun(runId))?.runnerTaskId, "r-0123456789ab", "the first recorded task owns the run for good");
    assert.equal(await service.cancelRun(runId, { workspacePath: "/elsewhere" }), false, "another workspace cannot cancel it");
    assert.equal(await service.cancelRun(runId, { workspacePath: dir }), true);
    assert.equal(await service.cancelRun(runId, { workspacePath: dir }), false, "one request");
    assert.ok((await repo.getRun(runId))?.cancelRequestedAt);
    await repo.markRunOutcome(runId, "stopped", "Cancelled on this Mac.");
    assert.deepEqual(await repo.listRunningRunnerRuns(), [], "a settled run is not reconciled");
    // A settled run is never admitted again.
    const second = `${automation.automationId}:1700000060000`;
    await repo.ensureRunClaimed({ runId: second, automationId: automation.automationId, workspaceKey: automation.workspaceKey, scheduledAt: 1700000060000, trigger: "schedule" });
    await repo.markRunOutcome(second, "failed", "earlier failure");
    assert.equal(await repo.admitRunnerRun(second, TARGET.expectedIdentity), false);
  });
});
