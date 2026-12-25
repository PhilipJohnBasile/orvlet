// Run with: pnpm exec tsx --test packages/services/test/automationAgentProfile.test.ts
// specs/dots.md: migration 0014 stores an automation's main-agent profile; updates keep it; an
// invalid profile or a profile on a task-bound automation is refused; the agent-service create path
// passes it and the interval carrier through.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AutomationRepo } from "../src/session/automationRepo.js";
import { AutomationService } from "../src/session/automationService.js";
import { toAutomationCreateParams } from "../src/orvlet-agent/automationCreateParams.js";

async function withService(run: (service: AutomationService, repo: AutomationRepo, dir: string) => Promise<void>) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-automation-profile-")));
  const repo = new AutomationRepo(join(dir, "tasks-index.sqlite"));
  const service = new AutomationService(repo);
  try {
    await run(service, repo, dir);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("migration 0014 adds the column and a created automation keeps its profile across updates", async () => {
  await withService(async (service, repo, dir) => {
    const created = await service.create({
      title: "Juniper: proactive research",
      cronExpr: "0 * * * *",
      intervalUnit: "hourly",
      interval: 6,
      prompt: "research",
      mode: "build",
      workspacePath: dir,
      recurring: true,
      catchUpPolicy: "skip",
      agentProfile: "dot-research",
    });
    assert.equal(created.agentProfile, "dot-research");
    assert.equal(created.scheduleRule?.unit, "hourly");
    assert.equal(created.scheduleRule?.interval, 6);
    await service.update(created.automationId, { prompt: "research, updated", title: "Renamed" });
    const updated = await repo.get(created.automationId, created.workspaceKey);
    assert.equal(updated?.agentProfile, "dot-research");
    assert.equal(updated?.prompt, "research, updated");
    const plain = await service.create({ title: "Plain", cronExpr: "0 3 * * *", prompt: "x", workspacePath: dir, recurring: true });
    assert.equal(plain.agentProfile, undefined);
    repo.close();
    const db = new DatabaseSync(join(dir, "tasks-index.sqlite"));
    try {
      const ids = db.prepare("SELECT id FROM tasks_schema_migration ORDER BY id").all().map((row) => row.id);
      assert.ok(ids.includes("0014_automation_agent_profile"));
      const row = db.prepare("SELECT agent_profile FROM automations WHERE automation_id = ?").get(created.automationId);
      assert.equal(row?.agent_profile, "dot-research");
    } finally {
      db.close();
    }
  });
});

test("an unknown profile id and a profile on a task-bound automation are refused", async () => {
  await withService(async (service, _repo, dir) => {
    await assert.rejects(
      service.create({ title: "x", cronExpr: "0 3 * * *", prompt: "x", workspacePath: dir, recurring: true, agentProfile: "../evil" }),
      /Invalid automation agent profile/,
    );
    await assert.rejects(
      service.create({
        title: "x",
        cronExpr: "0 3 * * *",
        prompt: "x",
        workspacePath: dir,
        recurring: true,
        agentProfile: "dot",
        targetTaskId: "task-1",
      }),
      /cannot be bound to an existing task/,
    );
    // A bot research follow-up (specs/dots.md) is the one bound profile, and it runs only once.
    await assert.rejects(
      service.create({ title: "x", cronExpr: "0 3 * * *", prompt: "x", workspacePath: dir, recurring: true, agentProfile: "dot-research", targetTaskId: "task-1" }),
      /runs only once/,
    );
    assert.equal((await service.list()).length, 0);
    const followUp = await service.create({
      title: "x", cronExpr: "* * * * *", relativeDelayMinutes: 10, prompt: "x", workspacePath: dir, recurring: false,
      agentProfile: "dot-research", targetTaskId: "task-1",
    });
    assert.equal(followUp.targetTaskId, "task-1");
    assert.equal(followUp.agentProfile, "dot-research");
  });
});

test("the renderer-reachable create path drops a profile; only the Host-internal path sets one", async () => {
  const mapped = toAutomationCreateParams({
    workspacePath: "/w",
    title: "x",
    cronExpr: "0 3 * * *",
    prompt: "x",
    agentProfile: "dot-research",
  } as never);
  assert.equal("agentProfile" in mapped, false);
  await withService(async (service, _repo, dir) => {
    const created = await service.create(toAutomationCreateParams({ workspacePath: dir, title: "x", cronExpr: "0 3 * * *", prompt: "x", agentProfile: "reviewer" } as never));
    assert.equal(created.agentProfile, undefined);
  });
});
