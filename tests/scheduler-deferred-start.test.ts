// Run with: pnpm exec tsx --test tests/scheduler-deferred-start.test.ts
// specs/scheduled-tasks.md, "When the scheduler process starts": the Host reports automations-present
// when the tasks index holds an automation of any kind or state and after every creation; Main forks
// the scheduler once both that report and storage readiness arrived, at most once, never while quitting.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hostResponseMessageSchema, HostResponseTypes } from "../packages/shared/src/index.ts";
import { AutomationRepo } from "../packages/services/src/session/automationRepo.js";
import { AutomationService } from "../packages/services/src/session/automationService.js";
import { NotifyingAutomationService } from "../packages/services/src/session/notifyingAutomationService.js";
import { toAutomationCreateParams } from "../packages/services/src/orvlet-agent/automationCreateParams.js";
import { createCronSchedulerStartGate } from "../packages/desktop/src/main/cronSchedulerStartGate.js";

async function withService(run: (service: AutomationService, repo: AutomationRepo, created: () => number, dir: string) => Promise<void>) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-automation-presence-")));
  const repo = new AutomationRepo(join(dir, "tasks-index.sqlite"));
  let count = 0;
  const service = new NotifyingAutomationService(repo, () => count++);
  try {
    await run(service, repo, () => count, dir);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("hasAny is false on an empty tasks index and true for scheduled, disabled, and idle-time automations", async () => {
  await withService(async (service, repo, created, dir) => {
    assert.equal(await repo.hasAny(), false);
    const scheduled = await service.create({
      title: "Nightly", cronExpr: "0 3 * * *", prompt: "check", mode: "build", workspacePath: dir, recurring: true,
    });
    assert.equal(created(), 1, "each creation reports once");
    assert.equal(await repo.hasAny(), true);
    await service.setEnabled(scheduled.automationId, false, { workspacePath: dir });
    assert.equal(await repo.hasAny(), true, "a disabled automation still counts");
    assert.equal(created(), 1, "enable/disable is not a creation");
    await service.delete(scheduled.automationId, { workspacePath: dir });
    assert.equal(await repo.hasAny(), false);
    await service.create(
      toAutomationCreateParams({
        title: "When idle", cronExpr: "", prompt: "tidy", mode: "plan", workspacePath: dir, recurring: false,
        idleConditions: { idleMinutes: 10, requireAcPower: true, allowedHours: { startMinute: 22 * 60, endMinute: 7 * 60 } },
      }),
    );
    assert.equal(created(), 2);
    assert.equal(await repo.hasAny(), true);
  });
});

test("automations-present is a runtime-validated Host message without payload", () => {
  assert.equal(HostResponseTypes.AutomationsPresent, "automations-present");
  assert.equal(hostResponseMessageSchema.safeParse({ type: "automations-present" }).success, true);
});

test("the start gate forks once, after storage is ready and automations exist, in either order", () => {
  let starts = 0;
  const first = createCronSchedulerStartGate(() => starts++);
  first.automationsPresent();
  assert.equal(starts, 0, "no fork before storage is ready");
  first.storageReady();
  assert.equal(starts, 1);
  first.automationsPresent();
  first.storageReady();
  assert.equal(starts, 1, "repeats never fork a second scheduler");
  assert.equal(first.started, true);

  const second = createCronSchedulerStartGate(() => starts++);
  second.storageReady();
  assert.equal(starts, 1, "no fork without automations");
  second.automationsPresent();
  assert.equal(starts, 2);

  const quitting = createCronSchedulerStartGate(() => starts++);
  quitting.storageReady();
  quitting.close();
  quitting.automationsPresent();
  assert.equal(starts, 2, "no fork once the app began quitting");
  assert.equal(quitting.started, false);
});
