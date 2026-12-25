import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  cronCreateToolEntry,
  cronDeleteToolEntry,
  cronListToolEntry,
  cronUpdateToolEntry,
} from "../../core/src/tool/handlers/cron.ts";
import { createRunnerRoutineAutomationPort } from "../src/environments/routines-automation-port.v153-row1368.ts";
import { routinePaths } from "../src/environments/routines-store.ts";

test("ACP Cron tools persist recurring schedules through the runner routine owner and scope them to one workspace", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1368-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const workspaceA = join(home, "project-a");
  const workspaceB = join(home, "project-b");
  await Promise.all([mkdir(workspaceA), mkdir(workspaceB)]);
  const env = { ...process.env, HOME: home };
  const paths = routinePaths(env);
  const portA = createRunnerRoutineAutomationPort({ cwd: workspaceA, env });
  const portB = createRunnerRoutineAutomationPort({ cwd: workspaceB, env });

  assert.equal(cronCreateToolEntry.permission?.needsApproval, true);
  assert.equal(cronListToolEntry.permission?.needsApproval, false);
  assert.equal(cronUpdateToolEntry.permission?.needsApproval, true);
  assert.equal(cronDeleteToolEntry.permission?.needsApproval, true);
  const created = await cronCreateToolEntry.handler(
    ({
      cron: "0 9 * * 1-5",
      prompt: "Review the repository and report the highest risk.",
      title: "Weekday repository review",
      recurring: true,
    }),
    {
      toolCallId: "call_create",
      model: { providerId: "fixture", modelId: "fixture-model" },
      sessionId: "session_fixture",
      turnId: "turn_fixture",
      sessionModePort: { getMode: () => "plan" },
      automationPort: portA,
    } as never,
  );
  assert.equal(created.automation.mode, "plan");
  assert.deepEqual(created.automation.modelSelection, { providerId: "fixture", modelId: "fixture-model" });
  assert.equal(created.automation.cronExpr, "0 9 * * 1-5");
  assert.equal((await portA.list()).length, 1);
  assert.deepEqual(await portB.list(), []);

  // A restarted port and concurrent replay of the same tool admission resolve to one persisted routine.
  const request = {
    cron: "0 9 * * 1-5",
    prompt: "Review the repository and report the highest risk.",
    title: "Weekday repository review",
    recurring: true,
  };
  const requestContext = {
    model: "fixture/fixture-model",
    mode: "plan" as const,
    sessionId: "session_fixture",
    turnId: "turn_fixture",
    toolCallId: "call_create",
  };
  const restartedPort = createRunnerRoutineAutomationPort({ cwd: workspaceA, env });
  const replayed = await restartedPort.create(request, requestContext);
  assert.equal(replayed.automationId, created.automation.automationId);
  const duplicateAdmissions = await Promise.all([
    portA.create({ ...request, title: "Second intentional routine" }, { ...requestContext, toolCallId: "call_create_2" }),
    portA.create({ ...request, title: "Second intentional routine" }, { ...requestContext, toolCallId: "call_create_2" }),
  ]);
  assert.equal(duplicateAdmissions[0]?.automationId, duplicateAdmissions[1]?.automationId);
  assert.equal((await portA.list()).length, 2, "distinct user requests remain distinct schedules");

  const stored = JSON.parse(await readFile(paths.file, "utf8")) as {
    version: number;
    routines: Array<{ id: string; cwd: string; selectedModel?: string; mode: string }>;
  };
  assert.equal(stored.version, 1);
  assert.equal(stored.routines[0]?.cwd, workspaceA);
  assert.equal(stored.routines[0]?.selectedModel, "fixture/fixture-model");
  assert.equal(stored.routines[0]?.mode, "plan");

  await assert.rejects(
    portA.create(
      {
        delayMinutes: 10,
        prompt: "Run later.",
        title: "Later",
      } as never,
    ),
    /support recurring five-field cron expressions only/u,
  );
  await assert.rejects(
    portA.create(
      {
        cron: "0 * * * *",
        intervalUnit: "hourly",
        interval: 50,
        prompt: "Run every fifty hours.",
        title: "Fifty-hour review",
      } as never,
    ),
    /custom interval schedules are not available/u,
  );
  await assert.rejects(
    portA.create(
      {
        cron: "0 9 * * 1-5",
        prompt: "Use unrestricted access.",
        title: "Unsafe mode",
      } as never,
      { mode: "yolo" } as never,
    ),
    /Full access is not available/u,
  );

  const id = created.automation.automationId;
  await assert.rejects(
    portB.update({ id, title: "Changed", prompt: "Cross workspace." } as never),
    /in this workspace/u,
  );
  assert.equal(await portB.delete({ id } as never), false);
  const updated = await portA.update({
    id,
    title: "Weekday repository review updated",
    prompt: "Review the repository and summarize blockers.",
    cron: "30 9 * * 1-5",
    recurring: true,
  } as never);
  assert.equal(updated.title, "Weekday repository review updated");
  assert.equal(updated.cronExpr, "30 9 * * 1-5");
  assert.equal(await portA.delete({ id } as never), true);
  const secondId = duplicateAdmissions[0]!.automationId;
  assert.equal(await portA.delete({ id: secondId } as never), true);
  assert.deepEqual(await portA.list(), []);
});

test("routine records from version 1 without a selected model remain readable", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1368-legacy-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, "project");
  await mkdir(cwd);
  const env = { ...process.env, HOME: home };
  const paths = routinePaths(env);
  await mkdir(paths.root, { recursive: true });
  await writeFile(
    paths.file,
    JSON.stringify({
      version: 1,
      routines: [
        {
          id: "rt-0123456789ab",
          name: "Existing routine",
          cron: "0 9 * * 1-5",
          prompt: "Review this repository.",
          cwd,
          mode: "build",
          timeoutMinutes: 60,
          env: {},
          enabled: true,
          createdAt: "2026-09-29T00:00:00.000Z",
        },
      ],
    }),
  );
  const port = createRunnerRoutineAutomationPort({ cwd, env });
  const [routine] = await port.list();
  assert.equal(routine?.automationId, "rt-0123456789ab");
  assert.equal(routine?.modelSelection, undefined);
});
