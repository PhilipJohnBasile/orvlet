// Run with: pnpm exec tsx --test packages/services/test/automationIdleTasks.row1625.test.ts
// specs/idle-time-tasks.md (row 1625): migration 0019 stores an idle-time task's conditions and its
// wait reason; the task is a one-shot automation due at once; a deferral records the reason without a
// run, a dispatch clears it and completes the task; combinations an unattended run must not have are
// refused at creation and on update.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { IdleTaskConditions } from "@orvlet/shared";
import { AutomationRepo } from "../src/session/automationRepo.js";
import { AutomationService } from "../src/session/automationService.js";
import { toAutomationCreateParams } from "../src/orvlet-agent/automationCreateParams.js";

const CONDITIONS: IdleTaskConditions = {
  idleMinutes: 10,
  requireAcPower: true,
  allowedHours: { startMinute: 22 * 60, endMinute: 7 * 60 },
  stopAtWindowEnd: true,
};

async function withService(run: (service: AutomationService, repo: AutomationRepo, dir: string) => Promise<void>) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-idle-tasks-")));
  const repo = new AutomationRepo(join(dir, "tasks-index.sqlite"));
  const service = new AutomationService(repo);
  try {
    await run(service, repo, dir);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const submit = (dir: string, extra: Record<string, unknown> = {}) =>
  toAutomationCreateParams({
    title: "Summarize the README",
    cronExpr: "",
    prompt: "Summarize README.md",
    workspacePath: dir,
    mode: "build",
    recurring: false,
    idleConditions: CONDITIONS,
    ...extra,
  });

test("an idle-time task is stored with its conditions, due at once, and read back after reopening", async () => {
  await withService(async (service, repo, dir) => {
    const before = Date.now();
    const created = await service.create(submit(dir));
    assert.deepEqual(created.idleConditions, CONDITIONS);
    assert.equal(created.recurring, false);
    assert.equal(created.mode, "build");
    assert.equal(created.enabled, true);
    assert.equal(created.lifecycleStatus, "active");
    assert.ok(created.nextRunAt !== undefined && created.nextRunAt >= before && created.nextRunAt <= Date.now(), "due at once");
    assert.equal(created.idleWaitReason, undefined);
    const claimed = await repo.claimDue(Date.now());
    assert.deepEqual(claimed.map((entry) => entry.automationId), [created.automationId], "the scheduler claims it at once");
    assert.deepEqual(claimed[0]!.idleConditions, CONDITIONS);

    // The Host deferred it: no run row, the reason stored, attempts unchanged, claim released.
    const runId = `${created.automationId}:${created.nextRunAt}`;
    await repo.upsertRunClaimed({ runId, automationId: created.automationId, workspaceKey: created.workspaceKey, scheduledAt: created.nextRunAt!, trigger: "schedule" });
    const retryAt = Date.now() + 60_000;
    await repo.deferClaimedRun({ automationId: created.automationId, runId, nextRunAt: retryAt, waitReason: "Waiting while another task is running." });
    const waiting = await repo.get(created.automationId);
    assert.equal(waiting?.idleWaitReason, "Waiting while another task is running.");
    assert.equal(waiting?.nextRunAt, retryAt);
    assert.equal(waiting?.dispatchAttempts, 0);
    assert.deepEqual(await repo.listRuns(created.automationId), [], "a deferral records no run");
    assert.deepEqual(await repo.claimDue(Date.now()), [], "not due again before retryAt");

    // Reopening the database keeps everything (restart).
    repo.close();
    const reopened = new AutomationRepo(join(dir, "tasks-index.sqlite"));
    try {
      const again = await reopened.get(created.automationId);
      assert.deepEqual(again?.idleConditions, CONDITIONS);
      assert.equal(again?.idleWaitReason, "Waiting while another task is running.");
      // Dispatched: the reason is cleared and the one-shot task completes.
      const [claimedAgain] = await reopened.claimDue(retryAt + 1);
      assert.equal(claimedAgain?.automationId, created.automationId);
      const dispatchRunId = `${created.automationId}:${retryAt}`;
      await reopened.upsertRunClaimed({ runId: dispatchRunId, automationId: created.automationId, workspaceKey: created.workspaceKey, scheduledAt: retryAt, trigger: "schedule" });
      await reopened.markRunDispatch({ runId: dispatchRunId, dispatchStatus: "dispatched", sessionId: "session-1" });
      await reopened.markDispatched(created.automationId, { dispatchedAt: retryAt + 1, nextRunAt: null });
      const done = await reopened.get(created.automationId);
      assert.equal(done?.idleWaitReason, undefined);
      assert.equal(done?.lifecycleStatus, "completed");
      assert.equal(done?.enabled, false);
      const runs = await reopened.listRuns(created.automationId);
      assert.equal(runs[0]?.sessionId, "session-1");
      const db = new DatabaseSync(join(dir, "tasks-index.sqlite"));
      try {
        const ids = db.prepare("SELECT id FROM tasks_schema_migration ORDER BY id").all().map((row) => row.id);
        assert.ok(ids.includes("0019_automation_idle_conditions"));
        db.prepare("UPDATE automations SET idle_conditions = 'not json' WHERE automation_id = ?").run(created.automationId);
      } finally {
        db.close();
      }
      assert.equal((await reopened.get(created.automationId))?.idleConditions, "unreadable", "a damaged value never starts");
    } finally {
      reopened.close();
    }
  });
});

test("a deferral of an ordinary automation never writes an idle wait reason", async () => {
  await withService(async (service, repo, dir) => {
    const ordinary = await service.create({ title: "Daily", cronExpr: "0 3 * * *", prompt: "x", workspacePath: dir, recurring: true });
    await repo.deferClaimedRun({ automationId: ordinary.automationId, runId: `${ordinary.automationId}:1`, nextRunAt: Date.now() + 1000, waitReason: "Research waits while a task is running." });
    assert.equal((await repo.get(ordinary.automationId))?.idleWaitReason, undefined);
    assert.equal((await repo.get(ordinary.automationId))?.idleConditions, undefined);
  });
});

test("combinations an unattended run must not have are refused", async () => {
  await withService(async (service, _repo, dir) => {
    const refusals: Array<[string, Record<string, unknown>, RegExp]> = [
      ["Full access", { mode: "yolo" }, /Plan or Ask before changes/u],
      ["an auto-approving mode", { mode: "autoEdit" }, /Plan or Ask before changes/u],
      ["no mode", { mode: undefined }, /Plan or Ask before changes/u],
      ["a recurring schedule", { recurring: true }, /only once/u],
      ["a bound task", { targetTaskId: "task-1" }, /existing task/u],
      ["a runner", { executionTarget: { kind: "runner", environment: "box", expectedIdentity: "ssh://box/~/r", mode: "build", maxMinutes: 5 } }, /this Mac/u],
      ["an event trigger", { eventTrigger: { kind: "pull-request-opened", pollSeconds: 60, includeUpdates: false, includeDrafts: false } }, /event trigger/u],
      ["a remote workspace", { workspaceIdentity: "remote:ssh:example.test:22:me:/home/me/project" }, /local project/u],
      ["invalid conditions", { idleConditions: { idleMinutes: -1, requireAcPower: true } }, /Invalid idle-time task conditions/u],
      ["a stop time without hours", { idleConditions: { idleMinutes: 0, requireAcPower: false, stopAtWindowEnd: true } }, /Invalid idle-time task conditions/u],
      ["a delay", { relativeDelayMinutes: 5 }, /no schedule/u],
    ];
    for (const [label, extra, pattern] of refusals) {
      const params = { ...submit(dir), ...extra };
      if ("relativeDelayMinutes" in extra) Object.assign(params, { relativeDelayMinutes: extra.relativeDelayMinutes });
      await assert.rejects(service.create(params as never), pattern, label);
    }
    // The agent's own profile path cannot reach the renderer path; a Plan task is accepted.
    const plan = await service.create(submit(dir, { mode: "plan" }));
    assert.equal(plan.mode, "plan");
    assert.equal((await service.list({ workspacePath: dir })).length, 1, "nothing refused was stored");
  });
});

test("an idle-time task keeps its one-shot schedule and its mode on update", async () => {
  await withService(async (service, _repo, dir) => {
    const created = await service.create(submit(dir));
    for (const params of [{ recurring: true }, { cronExpr: "*/5 * * * *" }, { maxRuns: 3 }, { mode: "yolo" as const }, { mode: null }]) {
      await assert.rejects(service.update(created.automationId, params as never), /idle-time task/u, JSON.stringify(params));
    }
    const renamed = await service.update(created.automationId, { title: "Renamed", prompt: "Summarize again", mode: "plan" });
    assert.equal(renamed?.title, "Renamed");
    assert.equal(renamed?.mode, "plan");
    assert.deepEqual(renamed?.idleConditions, CONDITIONS);
    assert.equal(renamed?.recurring, false);
  });
});
