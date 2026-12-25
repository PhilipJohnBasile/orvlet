// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/services/test/automationMoveThread.test.ts

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AutomationRepo } from "../src/session/automationRepo.js";
import { AutomationService } from "../src/session/automationService.js";

async function createAutomationHarness(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-automation-move-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "tasks-index.sqlite");
  const repo = new AutomationRepo(dbPath);
  const service = new AutomationService(repo);
  t.after(() => repo.close());
  return { repo, service, workspacePath: join(dir, "workspace") };
}

test("moving a scheduled task to another thread updates targetTaskId, back-link, and contextRevision", async (t) => {
  const { service, workspacePath } = await createAutomationHarness(t);

  const created = await service.create({
    title: "Daily PR triage",
    cronExpr: "0 9 * * *",
    prompt: "Check open pull requests",
    workspacePath,
    targetTaskId: "thread-alpha",
    recurring: true,
  });

  assert.equal(created.targetTaskId, "thread-alpha");
  assert.equal(created.previousTargetTaskId, undefined);
  const initialRevision = created.contextRevision;

  const moved = await service.update(
    created.automationId,
    { targetTaskId: "thread-beta" },
    { workspacePath },
  );
  assert.ok(moved);
  assert.equal(moved.targetTaskId, "thread-beta");
  assert.equal(moved.previousTargetTaskId, "thread-alpha");
  assert.equal(typeof moved.targetTaskMovedAt, "number");
  assert.notEqual(moved.contextRevision, initialRevision);

  const reloaded = await service.get(created.automationId, { workspacePath });
  assert.ok(reloaded);
  assert.equal(reloaded.targetTaskId, "thread-beta");
  assert.equal(reloaded.previousTargetTaskId, "thread-alpha");

  // Detaching to standalone preserves the back-link to thread-beta.
  const detached = await service.update(
    created.automationId,
    { targetTaskId: null },
    { workspacePath },
  );
  assert.ok(detached);
  assert.equal(detached.targetTaskId, undefined);
  assert.equal(detached.previousTargetTaskId, "thread-beta");
});

test("moving a scheduled task rejects empty thread IDs and multi-project conflicts", async (t) => {
  const { service, workspacePath } = await createAutomationHarness(t);

  const multiProject = await service.create({
    title: "Multi-repo sweep",
    cronExpr: "0 10 * * *",
    prompt: "Check builds",
    workspacePath,
    extraProjects: [{ workspacePath: `${workspacePath}-second` }],
    recurring: true,
  });

  await assert.rejects(
    service.update(multiProject.automationId, { targetTaskId: "   " }, { workspacePath }),
    /Target thread ID cannot be empty/u,
  );
  await assert.rejects(
    service.update(multiProject.automationId, { targetTaskId: "thread-1" }, { workspacePath }),
    /Remove extra projects/u,
  );
});
