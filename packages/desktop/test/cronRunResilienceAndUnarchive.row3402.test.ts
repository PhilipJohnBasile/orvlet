// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row #3402 (OpenCode v2.4.2): resilient scheduled automations (permanent pause only on invalid
// workspace directory / originating session / setup) and send-to-archived task auto-unarchive.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TraceId } from "@orvlet/shared/orvlet-task-types-core";
import {
  checkCronWorkspaceDirectory,
  CronRunPermanentSetupError,
  openCronRunTask,
  readCronRunStoredBinding,
} from "../src/host/cronRunTask.js";
import { AutomationRepo } from "../../services/src/session/automationRepo.js";
import { TaskIndexRepo } from "../../services/src/session/taskIndexRepo.js";

test("row 3402 clause 3: only invalid directory, session, or setup permanently pauses a schedule while transient failures stay enabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3402-cron-"));
  try {
    await checkCronWorkspaceDirectory({ workspacePath: dir });
    // Remote workspace skips local filesystem stat.
    await checkCronWorkspaceDirectory({
      workspacePath: "/nonexistent/remote",
      workspaceIdentity: "remote:ssh:host:22:u:/nonexistent/remote",
    });

    await assert.rejects(
      () => checkCronWorkspaceDirectory({ workspacePath: join(dir, "missing") }),
      (err: unknown) => err instanceof CronRunPermanentSetupError && err.reason === "invalid_directory",
    );

    const regularFile = join(dir, "not-a-dir.txt");
    await writeFile(regularFile, "x");
    await assert.rejects(
      () => checkCronWorkspaceDirectory({ workspacePath: regularFile }),
      (err: unknown) => err instanceof CronRunPermanentSetupError && err.reason === "invalid_directory",
    );

    await assert.rejects(
      () => readCronRunStoredBinding({ get: async () => null }, "auto-deleted", dir),
      (err: unknown) => err instanceof CronRunPermanentSetupError && err.reason === "invalid_setup",
    );

    await assert.rejects(
      () =>
        openCronRunTask({
          orvletTaskService: {
            createTask: async () => { throw new Error("unused"); },
            resumeTask: async () => { throw new Error("proto.sessionNotFound: target deleted"); },
            setAutomationSessionConfig: async () => undefined,
            setConfigOption: async () => undefined,
            sendPrompt: async () => undefined,
          },
          automationId: "auto-1",
          workspacePath: dir,
          targetTaskId: "deleted-task",
          traceId: "trace-1" as TraceId,
          modelSelection: { providerId: "openai", modelId: "gpt-5" },
        }),
      (err: unknown) => err instanceof CronRunPermanentSetupError && err.reason === "invalid_session",
    );

    await assert.rejects(
      () =>
        openCronRunTask({
          orvletTaskService: {
            createTask: async () => { throw new Error("unused"); },
            resumeTask: async () => { throw new Error("ECONNRESET temporary network hiccup"); },
            setAutomationSessionConfig: async () => undefined,
            setConfigOption: async () => undefined,
            sendPrompt: async () => undefined,
          },
          automationId: "auto-1",
          workspacePath: dir,
          targetTaskId: "live-task",
          traceId: "trace-2" as TraceId,
          modelSelection: { providerId: "openai", modelId: "gpt-5" },
        }),
      (err: unknown) => !(err instanceof CronRunPermanentSetupError),
    );

    const dbPath = join(dir, "tasks.db");
    const repo = new AutomationRepo(dbPath);
    try {
      const a1 = await repo.create(
        {
          title: "Healthy sibling",
          cronExpr: "0 * * * *",
          prompt: "check status",
          workspacePath: dir,
          recurring: true,
        },
        { nextRunAt: Date.now() + 3600_000 },
      );
      const a2 = await repo.create(
        {
          title: "Broken workspace schedule",
          cronExpr: "0 * * * *",
          prompt: "check broken dir",
          workspacePath: dir,
          recurring: true,
        },
        { nextRunAt: Date.now() + 3600_000 },
      );

      const now = Date.now();
      for (let i = 0; i < 6; i += 1) {
        await repo.markDispatchFailed(a1.automationId, {
          failedAt: now + i * 1000,
          error: "transient timeout",
          kind: "transient",
          nextRunAt: now + 7200_000,
        });
      }
      assert.equal((await repo.get(a1.automationId))?.enabled, true, "recurring automation stays enabled after transient failures");

      await repo.ensureRunClaimed({
        runId: "run-a1-failed-1",
        automationId: a1.automationId,
        workspaceKey: a1.workspaceKey,
        scheduledAt: now,
        trigger: "scheduled",
      });
      await repo.markRunOutcome("run-a1-failed-1", "failed", "Command timed out in scheduled automation turn");
      assert.equal((await repo.get(a1.automationId))?.enabled, true, "recurring automation stays enabled after a failed run outcome");

      await repo.markDispatchFailed(a2.automationId, {
        failedAt: now,
        error: "Scheduled automation workspace directory does not exist",
        kind: "permanent",
        nextRunAt: null,
      });
      assert.equal((await repo.get(a2.automationId))?.enabled, false, "invalid setup pauses only the failing schedule");
      assert.equal((await repo.get(a1.automationId))?.enabled, true, "sibling schedule remains enabled");
    } finally {
      repo.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("row 3402 clause 4: TaskIndexRepo detects archived tasks accurately and leaves archived intact on read-only checks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3402-archive-"));
  const repo = new TaskIndexRepo(join(dir, "tasks.db"));
  try {
    const scope = { workspacePath: dir, taskId: "task-arch-1" };
    await repo.seedTaskMetaIfMissing({
      taskId: scope.taskId,
      traceId: "trace-arch-1" as TraceId,
      workspacePath: dir,
      title: "Archived chat",
      status: "completed",
      mode: "build",
      provider: "orvlet",
      createdAt: 1000,
      updatedAt: 1000,
    });
    await repo.updateTaskState({ ...scope, patch: { archived: true } });
    assert.equal(await repo.isTaskArchived(scope), true);
    await repo.listTaskMetas({ workspacePath: dir, archived: true });
    assert.equal(await repo.isTaskArchived(scope), true);

    await repo.noteUserMessage({ ...scope, at: 2000 });
    await repo.updateTaskState({ ...scope, patch: { archived: false, archivedWithTaskId: undefined } });
    assert.equal(await repo.isTaskArchived(scope), false);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});
