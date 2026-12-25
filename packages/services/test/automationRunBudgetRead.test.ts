// specs/model-cost-and-budgets.md "Automation budget": a damaged stored budget is never read as unlimited.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AutomationRepo } from "../src/session/automationRepo.js";
import { AutomationService } from "../src/session/automationService.js";

test("an unreadable stored run budget fails closed and keeps the stored text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-automation-budget-"));
  const dbPath = join(dir, "tasks-index.sqlite");
  const repo = new AutomationRepo(dbPath);
  const service = new AutomationService(repo);
  try {
    const created = await service.create({
      title: "Nightly",
      cronExpr: "0 3 * * *",
      prompt: "Summarize changes.",
      workspacePath: dir,
      recurring: true,
      budget: { tokenBudget: 1000 },
    });
    assert.deepEqual((await repo.get(created.automationId))?.budget, { tokenBudget: 1000 });

    const raw = new DatabaseSync(dbPath);
    const setBudget = (value: string) =>
      raw.prepare("UPDATE automations SET run_budget = ? WHERE automation_id = ?").run(value, created.automationId);
    try {
      for (const damaged of ["{not json", "[]", '"1000"', '{"tokenBudget":-5}', '{"tokenBudget":1000,"costBudgetUsd":"x"}']) {
        setBudget(damaged);
        const read = await repo.get(created.automationId);
        assert.equal(read?.budget, undefined, damaged);
        assert.equal(read?.budgetUnreadable, true, damaged);
      }
      // An edit that does not touch the budget keeps the stored text for the user to repair.
      await service.update(created.automationId, { title: "Nightly summary" });
      const stored = raw.prepare("SELECT run_budget FROM automations WHERE automation_id = ?").get(created.automationId) as { run_budget: string };
      assert.equal(stored.run_budget, '{"tokenBudget":1000,"costBudgetUsd":"x"}');
      // Setting the budget again repairs it.
      await service.update(created.automationId, { budget: { costBudgetUsd: 2 } });
      const repaired = await repo.get(created.automationId);
      assert.deepEqual(repaired?.budget, { costBudgetUsd: 2 });
      assert.equal(repaired?.budgetUnreadable, undefined);
    } finally {
      raw.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
